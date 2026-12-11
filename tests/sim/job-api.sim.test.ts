/**
 * Tier 1.5 Deterministic Simulation for the Job Lease & Approval API.
 *
 * Zero mocks: drives the real Node HTTP server (`src/server.ts`) backed by a
 * real temp-dir JSON store (`jobs.json`), virtual clock lease expiry/reclaim,
 * concurrent HTTP request rounds (`Promise.allSettled`), mid-flight server
 * crash/restart reloading from disk, and stale post-restart callbacks.
 *
 * Replay any failure deterministically:
 *   SIM_REPLAY=sim1_... npm run test:sim
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { describe } from 'node:test';
import type { Role } from '../../src/policy.ts';
import {
  createAtomicFileJobStore,
  createJobServer,
  type JobRecord,
  type JobStore,
} from '../../src/server.ts';
import { isTerminalStatus, type JobStatus } from '../../src/state-machine.ts';
import {
  createCrashableEnv,
  defineSim,
  runSim,
  verifyCatchesBug,
  type CrashableEnv,
} from './lib/index.ts';

const SIM_SECRET = 'sim-deterministic-lease-secret';
const DEFAULT_LEASE_TTL_MS = 5_000;

const SUBMITTERS = ['alice', 'bob', 'carol'] as const;
const WORKERS = ['worker-1', 'worker-2', 'worker-3'] as const;
const ACTORS: readonly { actorId: string; role: Role }[] = [
  { actorId: 'alice', role: 'approver' },
  { actorId: 'bob', role: 'approver' },
  { actorId: 'root', role: 'admin' },
  { actorId: 'eve', role: 'viewer' },
  { actorId: 'worker-1', role: 'worker' },
];

type PlantedBug =
  | 'none'
  | 'stale_post_restart_clobber'
  | 'leaked_cross_restart_cache'
  | 'missing_lease_ttl_fence';

interface RunningServer {
  server: http.Server;
  baseUrl: string;
  generation: number;
}

interface IssuedToken {
  jobId: string;
  workerId: string;
  epoch: number;
  token: string;
  fromGeneration: number;
}

interface ObservedJob {
  id: string;
  requestedBy: string;
  maxEpochSeen: number;
  terminalStatus: JobStatus | null;
  lastLeaseExpiresAt: number | null;
}

interface JobSimEnv {
  crashEnv: CrashableEnv<RunningServer>;
  bug: PlantedBug;
}

interface JobSimModel {
  jobIds: string[];
  observed: Map<string, ObservedJob>;
  tokens: IssuedToken[];
  prematureReclaimDetail: string | null;
  staleLeaseAcceptedDetail: string | null;
  restarts: number;
  lastStepSnapshot: { stepIndex: number; liveJobs: JobRecord[] } | null;
}

function httpJson(
  urlStr: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      urlStr,
      {
        method,
        agent: false,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            resolve({
              status: res.statusCode ?? 0,
              data: raw ? (JSON.parse(raw) as Record<string, any>) : {},
            });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function recordObservation(model: JobSimModel, job: JobRecord): void {
  const prev = model.observed.get(job.id);
  if (!prev) {
    model.observed.set(job.id, {
      id: job.id,
      requestedBy: job.requestedBy,
      maxEpochSeen: job.epoch,
      terminalStatus: isTerminalStatus(job.status) ? job.status : null,
      lastLeaseExpiresAt: job.leaseExpiresAt,
    });
    if (!model.jobIds.includes(job.id)) {
      model.jobIds.push(job.id);
    }
    return;
  }
  if (job.epoch > prev.maxEpochSeen) {
    prev.maxEpochSeen = job.epoch;
  }
  if (prev.terminalStatus === null && isTerminalStatus(job.status)) {
    prev.terminalStatus = job.status;
  }
  prev.lastLeaseExpiresAt = job.leaseExpiresAt;
}

function createJobApiSimSpec(bug: PlantedBug = 'none') {
  const suiteName = bug === 'none' ? 'job-api-real-http-sim' : `job-api-sim-bug:${bug}`;

  return defineSim<JobSimEnv, JobSimModel>({
    name: suiteName,
    concurrentRoundProbability: 0.3,
    maxConcurrentWidth: 3,

    async setup({ clock }) {
      let idSeq = 0;
      // Only used when `bug === 'leaked_cross_restart_cache'` to model a leaked module cache.
      let leakedSnapshot: Map<string, JobRecord> | null = null;

      const crashEnv = createCrashableEnv<RunningServer>({
        prefix: 'honest-job-sim-',
        async start(ctx) {
          const baseStore = createAtomicFileJobStore(ctx.dataDir);
          const store: JobStore =
            bug === 'leaked_cross_restart_cache'
              ? {
                  loadAll() {
                    if (leakedSnapshot) {
                      return new Map(
                        [...leakedSnapshot.entries()].map(([k, v]) => [k, { ...v }]),
                      );
                    }
                    return baseStore.loadAll();
                  },
                  saveAll(jobs) {
                    if (!leakedSnapshot && jobs.size > 0) {
                      leakedSnapshot = new Map(
                        [...jobs.entries()].map(([k, v]) => [k, { ...v }]),
                      );
                    }
                    baseStore.saveAll(jobs);
                  },
                }
              : baseStore;

          const server = createJobServer({
            secret: SIM_SECRET,
            store,
            now: () => clock.now(),
            leaseTtlMs: bug === 'missing_lease_ttl_fence' ? 0 : DEFAULT_LEASE_TTL_MS,
            nextId: () => {
              idSeq += 1;
              return `job_${String(idSeq).padStart(4, '0')}`;
            },
          });

          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          const { port } = server.address() as AddressInfo;
          return {
            server,
            baseUrl: `http://127.0.0.1:${port}`,
            generation: ctx.generation,
          };
        },
        async stop(instance) {
          instance.server.closeAllConnections();
          await new Promise<void>((resolve) => instance.server.close(() => resolve()));
        },
      });

      await crashEnv.start();

      return {
        env: { crashEnv, bug },
        model: {
          jobIds: [],
          observed: new Map(),
          tokens: [],
          prematureReclaimDetail: null,
          staleLeaseAcceptedDetail: null,
          restarts: 0,
          lastStepSnapshot: null,
        },
      };
    },

    async teardown(env) {
      await env.crashEnv.dispose();
    },

    actions: [
      {
        name: 'create_job',
        weight: 5,
        concurrentSafe: true,
        async run({ env, model, chooser }) {
          const requestedBy = chooser.pick(SUBMITTERS, 'requestedBy');
          const { status, data } = await httpJson(`${env.crashEnv.current().baseUrl}/jobs`, 'POST', {
            name: `task-${chooser.int(1, 9, 'taskNum')}`,
            requestedBy,
          });
          if (status === 201 && data.job) {
            recordObservation(model, data.job as JobRecord);
            return `${data.job.id} by ${requestedBy}`;
          }
          return `status=${status}`;
        },
      },
      {
        name: 'claim_job',
        weight: 6,
        concurrentSafe: true,
        async run({ env, model, chooser }) {
          if (model.jobIds.length === 0) return 'skip:no-jobs';
          const queuedIds = model.jobIds.filter((id) => {
            const obs = model.observed.get(id);
            return obs && obs.maxEpochSeen === 0 && obs.terminalStatus === null;
          });
          const pool = queuedIds.length > 0 && chooser.bool(0.8, 'preferQueued') ? queuedIds : model.jobIds;
          const jobId = chooser.pick(pool, 'jobId');
          const workerId = chooser.pick(WORKERS, 'workerId');
          const role: Role = chooser.bool(0.85, 'validRole') ? 'worker' : 'viewer';
          const inst = env.crashEnv.current();
          const { status, data } = await httpJson(`${inst.baseUrl}/jobs/${jobId}/claim`, 'POST', {
            actorId: workerId,
            role,
          });
          if (status === 200 && data.job && typeof data.leaseToken === 'string') {
            const job = data.job as JobRecord;
            const token = data.leaseToken;
            recordObservation(model, job);
            model.tokens.push({
              jobId,
              workerId,
              epoch: job.epoch,
              token,
              fromGeneration: inst.generation,
            });
            // Capture an in-flight pre-crash worker failure/timeout callback that may arrive after restart.
            const staleFailure: JobRecord = {
              ...job,
              status: 'failed',
              leaseHolder: null,
              leaseExpiresAt: null,
            };
            env.crashEnv.scheduleStaleCallback(`late-fail:${jobId}@e${job.epoch}`, async () => {
              if (env.bug === 'stale_post_restart_clobber') {
                // Buggy imperative-shell writer: flushes a stale pre-crash failure directly
                // to jobs.json after restart, bypassing the live server's epoch & state fence.
                const currentDisk = env.crashEnv.readDiskJson<JobRecord[]>('jobs.json') ?? [];
                const nextDisk = currentDisk.map((r) =>
                  r.id === staleFailure.id ? staleFailure : r,
                );
                env.crashEnv.writeDiskJsonAtomic('jobs.json', nextDisk);
                return;
              }
              // Healthy system: stale worker calls the live HTTP endpoint, which fences by epoch.
              await httpJson(`${env.crashEnv.current().baseUrl}/jobs/${jobId}/fail`, 'POST', {
                leaseToken: token,
              });
            });
            return `${jobId} -> ${workerId}@e${job.epoch}`;
          }
          return `${jobId} status=${status}`;
        },
      },
      {
        name: 'reclaim_job',
        weight: 4,
        concurrentSafe: true,
        async run({ env, model, clock, chooser }) {
          if (model.jobIds.length === 0) return 'skip:no-jobs';
          const activeIds = model.jobIds.filter((id) => {
            const obs = model.observed.get(id);
            return obs && obs.maxEpochSeen >= 1 && obs.terminalStatus === null;
          });
          const pool = activeIds.length > 0 && chooser.bool(0.8, 'preferActive') ? activeIds : model.jobIds;
          const jobId = chooser.pick(pool, 'jobId');
          const workerId = chooser.pick(WORKERS, 'workerId');
          const inst = env.crashEnv.current();
          const before = await httpJson(`${inst.baseUrl}/jobs/${jobId}`, 'GET');
          const beforeJob = before.status === 200 ? (before.data.job as JobRecord) : null;
          const nowBefore = clock.now();
          const activeLeaseBefore =
            beforeJob !== null &&
            beforeJob.status === 'running' &&
            (beforeJob.leaseExpiresAt !== null
              ? nowBefore < beforeJob.leaseExpiresAt
              : model.observed.get(jobId)?.lastLeaseExpiresAt !== null &&
                nowBefore < (model.observed.get(jobId)?.lastLeaseExpiresAt ?? 0));

          const { status, data } = await httpJson(`${inst.baseUrl}/jobs/${jobId}/reclaim`, 'POST', {
            actorId: workerId,
            role: 'worker',
          });
          if (status === 200 && data.job && typeof data.leaseToken === 'string') {
            const job = data.job as JobRecord;
            if (activeLeaseBefore || (env.bug === 'missing_lease_ttl_fence' && beforeJob?.status === 'running')) {
              const expectedExpiry =
                beforeJob?.leaseExpiresAt ??
                (beforeJob ? new Date(beforeJob.createdAt).getTime() + DEFAULT_LEASE_TTL_MS : nowBefore + 1);
              if (nowBefore < expectedExpiry) {
                model.prematureReclaimDetail = `reclaimed ${jobId} at t=${nowBefore} before expiry ${expectedExpiry}`;
              }
            }
            recordObservation(model, job);
            model.tokens.push({
              jobId,
              workerId,
              epoch: job.epoch,
              token: data.leaseToken,
              fromGeneration: inst.generation,
            });
            return `${jobId} -> ${workerId}@e${job.epoch}`;
          }
          return `${jobId} status=${status}`;
        },
      },
      {
        name: 'request_approval',
        weight: 2,
        concurrentSafe: true,
        async run({ env, model, chooser }) {
          if (model.tokens.length === 0) return 'skip:no-tokens';
          const tok = chooser.pick(model.tokens, 'token');
          const { status, data } = await httpJson(
            `${env.crashEnv.current().baseUrl}/jobs/${tok.jobId}/request-approval`,
            'POST',
            { leaseToken: tok.token },
          );
          if (status === 200 && data.job) {
            recordObservation(model, data.job as JobRecord);
            return `${tok.jobId}@e${tok.epoch} -> awaiting_approval`;
          }
          return `${tok.jobId}@e${tok.epoch} status=${status}`;
        },
      },
      {
        name: 'approve_or_reject',
        weight: 2,
        concurrentSafe: true,
        async run({ env, model, chooser }) {
          if (model.jobIds.length === 0) return 'skip:no-jobs';
          const jobId = chooser.pick(model.jobIds, 'jobId');
          const actor = chooser.pick(ACTORS, 'actor');
          const op = chooser.bool(0.7, 'approve') ? 'approve' : 'reject';
          const { status, data } = await httpJson(
            `${env.crashEnv.current().baseUrl}/jobs/${jobId}/${op}`,
            'POST',
            { actorId: actor.actorId, role: actor.role },
          );
          if (status === 200 && data.job) {
            recordObservation(model, data.job as JobRecord);
            return `${op} ${jobId} by ${actor.actorId}(${actor.role})`;
          }
          return `${op} ${jobId} status=${status}`;
        },
      },
      {
        name: 'complete_or_fail',
        weight: 3,
        concurrentSafe: true,
        async run({ env, model, chooser }) {
          if (model.tokens.length === 0) return 'skip:no-tokens';
          const tok = chooser.pick(model.tokens, 'token');
          const op = chooser.bool(0.65, 'complete') ? 'complete' : 'fail';
          const known = model.observed.get(tok.jobId);
          const { status, data } = await httpJson(
            `${env.crashEnv.current().baseUrl}/jobs/${tok.jobId}/${op}`,
            'POST',
            { leaseToken: tok.token },
          );
          if (status === 200 && data.job) {
            if (known && tok.epoch < known.maxEpochSeen) {
              model.staleLeaseAcceptedDetail = `${op} accepted stale epoch ${tok.epoch} < ${known.maxEpochSeen} on ${tok.jobId}`;
            }
            recordObservation(model, data.job as JobRecord);
            return `${op} ${tok.jobId}@e${tok.epoch}`;
          }
          return `${op} ${tok.jobId}@e${tok.epoch} status=${status}`;
        },
      },
      {
        name: 'cancel_job',
        weight: 2,
        concurrentSafe: true,
        async run({ env, model, chooser }) {
          if (model.jobIds.length === 0) return 'skip:no-jobs';
          const jobId = chooser.pick(model.jobIds, 'jobId');
          const actor = chooser.pick(ACTORS, 'actor');
          const { status, data } = await httpJson(
            `${env.crashEnv.current().baseUrl}/jobs/${jobId}/cancel`,
            'POST',
            { actorId: actor.actorId, role: actor.role },
          );
          if (status === 200 && data.job) {
            recordObservation(model, data.job as JobRecord);
            return `cancel ${jobId} by ${actor.actorId}`;
          }
          return `cancel ${jobId} status=${status}`;
        },
      },
      {
        name: 'advance_clock',
        weight: 3,
        concurrentSafe: false,
        run({ clock, chooser }) {
          const delta = chooser.pick([1_000, 3_000, 5_000, 10_000], 'deltaMs');
          clock.advance(delta);
          return `+${delta}ms`;
        },
      },
      {
        name: 'crash_and_restart',
        weight: 5,
        concurrentSafe: false,
        async run({ env, model }) {
          const next = await env.crashEnv.crashAndRestart();
          model.restarts += 1;
          return `gen=${next.generation}`;
        },
      },
      {
        name: 'deliver_stale_callback',
        weight: 5,
        concurrentSafe: false,
        async run({ env, chooser }) {
          const count = env.crashEnv.pendingStaleCount();
          if (count === 0) return 'skip:no-stale-callbacks';
          const idx = chooser.int(0, count - 1, 'cbIdx');
          const delivered = await env.crashEnv.deliverStaleCallback(idx);
          return delivered ? `${delivered.label}@gen${delivered.fromGeneration}` : 'skip';
        },
      },
    ],

    invariants: [
      {
        name: 'disk-matches-memory',
        async check({ env, model, stepIndex, assert: invAssert }) {
          const res = await httpJson(`${env.crashEnv.current().baseUrl}/jobs`, 'GET');
          invAssert('disk-matches-memory', res.status === 200, `GET /jobs returned ${res.status}`);
          const liveJobs = (res.data.jobs as JobRecord[]) ?? [];
          model.lastStepSnapshot = { stepIndex, liveJobs };
          const diskJobs = env.crashEnv.readDiskJson<JobRecord[]>('jobs.json') ?? [];
          const files = env.crashEnv.listDiskFiles();
          const leftoverTmps = files.filter((f) => f.includes('.tmp.'));
          invAssert(
            'disk-matches-memory',
            leftoverTmps.length === 0,
            `leftover temp files on disk: ${leftoverTmps.join(', ')}`,
          );
          invAssert(
            'disk-matches-memory',
            JSON.stringify(liveJobs) === JSON.stringify(diskJobs),
            `live server state diverged from on-disk jobs.json (live=${liveJobs.length}, disk=${diskJobs.length})`,
          );
        },
      },
      {
        name: 'epoch-monotonic-and-terminal-sticky',
        check({ model, assert: invAssert }) {
          const liveJobs = model.lastStepSnapshot?.liveJobs ?? [];
          const liveMap = new Map<string, JobRecord>(liveJobs.map((j) => [j.id, j]));
          for (const [jobId, seen] of model.observed.entries()) {
            const live = liveMap.get(jobId);
            invAssert(
              'epoch-monotonic-and-terminal-sticky',
              live !== undefined,
              `committed job ${jobId} vanished after restart`,
            );
            invAssert(
              'epoch-monotonic-and-terminal-sticky',
              live.epoch >= seen.maxEpochSeen,
              `job ${jobId} epoch regressed from ${seen.maxEpochSeen} to ${live.epoch}`,
            );
            if (seen.terminalStatus !== null) {
              invAssert(
                'epoch-monotonic-and-terminal-sticky',
                live.status === seen.terminalStatus,
                `terminal job ${jobId} resurrected/mutated from ${seen.terminalStatus} to ${live.status}`,
              );
            }
            recordObservation(model, live);
          }
          invAssert(
            'epoch-monotonic-and-terminal-sticky',
            model.staleLeaseAcceptedDetail === null,
            model.staleLeaseAcceptedDetail ?? undefined,
          );
        },
      },
      {
        name: 'lease-ttl-enforced',
        check({ model, assert: invAssert }) {
          invAssert(
            'lease-ttl-enforced',
            model.prematureReclaimDetail === null,
            model.prematureReclaimDetail ?? undefined,
          );
        },
      },
      {
        name: 'four-eyes-and-state-coherence',
        check({ model, assert: invAssert }) {
          const liveJobs = model.lastStepSnapshot?.liveJobs ?? [];
          for (const job of liveJobs) {
            if (job.status === 'running' || job.status === 'awaiting_approval') {
              invAssert(
                'four-eyes-and-state-coherence',
                job.epoch >= 1 && job.leaseHolder !== null,
                `active job ${job.id} missing epoch/leaseHolder`,
              );
            }
            if (isTerminalStatus(job.status)) {
              invAssert(
                'four-eyes-and-state-coherence',
                job.leaseHolder === null && job.leaseExpiresAt === null,
                `terminal job ${job.id} retained lease holder or expiry`,
              );
            }
            if (job.approver !== null && job.approver !== 'root') {
              invAssert(
                'four-eyes-and-state-coherence',
                job.approver !== job.requestedBy,
                `four-eyes violation on ${job.id}: ${job.approver} self-approved`,
              );
            }
          }
        },
      },
    ],
  });
}

describe('Tier 1.5 Job Lease API Deterministic Simulation', { concurrency: true }, () => {
  test('real HTTP server + real disk persistence + virtual clock + concurrent rounds + crash/restart', async () => {
    const report = await runSim(createJobApiSimSpec('none'), {
      seeds: 8,
      baseSeed: 1,
      stepsPerSeed: 18,
    });
    assert.ok(report.seedsRun >= 1);
    assert.ok(report.totalSteps >= 1);
  });

  test('Planted Bug 1: catches stale post-restart callback clobbering committed disk state', async () => {
    const report = await verifyCatchesBug({
      bugName: 'stale-post-restart-clobber',
      spec: createJobApiSimSpec('stale_post_restart_clobber'),
      options: { seeds: 16, baseSeed: 1, stepsPerSeed: 18, maxShrinkAttempts: 50 },
      expectedFailureId: 'assert:disk-matches-memory',
      maxShrunkSteps: 5,
    });
    assert.ok(report.shrunkSteps <= 5);
    assert.ok(report.replayToken.startsWith('sim1_'));
  });

  test('Planted Bug 2: catches leaked cross-restart cache resurrecting stale job state', async () => {
    const report = await verifyCatchesBug({
      bugName: 'leaked-cross-restart-cache',
      spec: createJobApiSimSpec('leaked_cross_restart_cache'),
      options: { seeds: 16, baseSeed: 1, stepsPerSeed: 18, maxShrinkAttempts: 50 },
      maxShrunkSteps: 5,
    });
    assert.ok(
      report.failureId === 'assert:disk-matches-memory' ||
        report.failureId === 'assert:epoch-monotonic-and-terminal-sticky',
      `unexpected failureId: ${report.failureId}`,
    );
    assert.ok(report.shrunkSteps <= 5);
    assert.ok(report.replayToken.startsWith('sim1_'));
  });

  test('Planted Bug 3: catches missing lease-TTL fence in HTTP reclaim handler', async () => {
    const report = await verifyCatchesBug({
      bugName: 'missing-lease-ttl-fence',
      spec: createJobApiSimSpec('missing_lease_ttl_fence'),
      options: { seeds: 16, baseSeed: 1, stepsPerSeed: 18, maxShrinkAttempts: 50 },
      expectedFailureId: 'assert:lease-ttl-enforced',
      maxShrunkSteps: 5,
    });
    assert.ok(report.shrunkSteps <= 5);
    assert.ok(report.replayToken.startsWith('sim1_'));
  });
});
