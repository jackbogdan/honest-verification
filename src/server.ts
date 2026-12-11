import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mintLeaseToken, verifyLeaseToken } from './lease-token.ts';
import { isValidRole, type Role } from './policy.ts';
import {
  createInitialJobState,
  isTerminalStatus,
  transition,
  type JobAction,
  type JobState,
  type TransitionError,
} from './state-machine.ts';

export interface JobRecord extends JobState {
  id: string;
  name: string;
  createdAt: string;
  leaseExpiresAt: number | null;
}

export interface JobStore {
  loadAll(): Map<string, JobRecord>;
  saveAll(jobs: ReadonlyMap<string, JobRecord>): void;
}

export interface JobServerOptions {
  secret?: string;
  /** Optional directory for atomic temp-file + rename JSON persistence (`jobs.json`). */
  dataDir?: string;
  /** Optional custom persistence adapter (overrides `dataDir` when provided). */
  store?: JobStore;
  /** Optional injectable clock in epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
  /** Optional lease TTL in ms. When > 0, `reclaim` is fenced until `now() >= leaseExpiresAt`. */
  leaseTtlMs?: number;
  /** Optional job ID generator (defaults to random `job_<uuid8>`). */
  nextId?: () => string;
}

export function createAtomicFileJobStore(dataDir: string, filename = 'jobs.json'): JobStore {
  const storePath = path.join(dataDir, filename);
  let writeSeq = 0;

  return {
    loadAll(): Map<string, JobRecord> {
      const loaded = new Map<string, JobRecord>();
      if (!fs.existsSync(storePath)) return loaded;
      const raw = fs.readFileSync(storePath, 'utf8').trim();
      if (!raw) return loaded;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error(`Corrupt job store at ${storePath}: expected JSON array`);
      }
      for (const item of parsed) {
        const record = item as JobRecord;
        loaded.set(record.id, {
          ...record,
          leaseExpiresAt: typeof record.leaseExpiresAt === 'number' ? record.leaseExpiresAt : null,
        });
      }
      return loaded;
    },

    saveAll(jobs: ReadonlyMap<string, JobRecord>): void {
      fs.mkdirSync(dataDir, { recursive: true });
      writeSeq += 1;
      const sorted = [...jobs.values()].sort((a, b) => a.id.localeCompare(b.id));
      const tmpPath = `${storePath}.tmp.${process.pid}.${writeSeq}`;
      fs.writeFileSync(tmpPath, JSON.stringify(sorted, null, 2), 'utf8');
      fs.renameSync(tmpPath, storePath);
    },
  };
}

function httpStatusForError(error: TransitionError): number {
  switch (error) {
    case 'forbidden_role':
      return 403;
    case 'invalid_actor':
      return 400;
    case 'stale_lease':
    case 'terminal_state':
    case 'invalid_state':
      return 409;
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function extractActor(req: IncomingMessage, body: Record<string, unknown>): { actorId: string; role: Role } | null {
  const actorId = String(body.actorId ?? req.headers['x-actor-id'] ?? '');
  const roleRaw = body.role ?? req.headers['x-actor-role'];
  if (!actorId || !isValidRole(roleRaw)) return null;
  return { actorId, role: roleRaw };
}

export function createJobServer(options: JobServerOptions = {}) {
  const secret = options.secret ?? 'dev-lease-signing-secret';
  const now = options.now ?? Date.now;
  const leaseTtlMs = options.leaseTtlMs ?? 0;
  const nextId = options.nextId ?? (() => `job_${randomUUID().slice(0, 8)}`);
  const store = options.store ?? (options.dataDir ? createAtomicFileJobStore(options.dataDir) : null);
  const jobs = store ? store.loadAll() : new Map<string, JobRecord>();

  const persist = () => {
    if (store) {
      store.saveAll(jobs);
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, jobs: jobs.size });
      }

      if (method === 'GET' && url.pathname === '/jobs') {
        const list = [...jobs.values()].sort((a, b) => a.id.localeCompare(b.id));
        return sendJson(res, 200, { jobs: list });
      }

      if (method === 'POST' && url.pathname === '/jobs') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const requestedBy = typeof body.requestedBy === 'string' ? body.requestedBy.trim() : '';
        if (!name || !requestedBy) {
          return sendJson(res, 400, { error: 'name and requestedBy are required' });
        }
        const id = nextId();
        const record: JobRecord = {
          id,
          name,
          createdAt: new Date(now()).toISOString(),
          leaseExpiresAt: null,
          ...createInitialJobState(requestedBy),
        };
        jobs.set(id, record);
        persist();
        return sendJson(res, 201, { job: record });
      }

      const jobMatch = /^\/jobs\/([^/]+)(?:\/([a-z-]+))?$/.exec(url.pathname);
      if (!jobMatch) {
        return sendJson(res, 404, { error: 'not_found' });
      }

      const [, jobId, op] = jobMatch;

      if (method === 'GET' && !op) {
        const existing = jobs.get(jobId);
        if (!existing) {
          return sendJson(res, 404, { error: 'job_not_found' });
        }
        return sendJson(res, 200, { job: existing });
      }

      if (method !== 'POST' || !op) {
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }

      // Read the entire request body BEFORE loading job state so the
      // read -> transition -> persist critical section has no async yield
      // and cannot suffer TOCTOU snapshot clobbering under concurrent requests.
      const body = await readJsonBody(req);
      const existing = jobs.get(jobId);
      if (!existing) {
        return sendJson(res, 404, { error: 'job_not_found' });
      }

      let action: JobAction | null = null;

      if (op === 'claim' || op === 'reclaim') {
        const actor = extractActor(req, body);
        if (!actor) return sendJson(res, 400, { error: 'actorId and valid role required' });
        action = { kind: op, workerId: actor.actorId, role: actor.role };
      } else if (op === 'approve' || op === 'reject' || op === 'cancel') {
        const actor = extractActor(req, body);
        if (!actor) return sendJson(res, 400, { error: 'actorId and valid role required' });
        action = { kind: op, actorId: actor.actorId, role: actor.role };
      } else if (op === 'request-approval' || op === 'complete' || op === 'fail') {
        const token = typeof body.leaseToken === 'string' ? body.leaseToken : '';
        const verified = verifyLeaseToken(token, secret);
        if (!verified || verified.jobId !== jobId) {
          return sendJson(res, 401, { error: 'invalid_lease_token' });
        }
        const kind = op === 'request-approval' ? 'request_approval' : op;
        action = { kind, workerId: verified.workerId, leaseEpoch: verified.epoch };
      } else {
        return sendJson(res, 404, { error: 'unknown_operation' });
      }

      if (
        op === 'reclaim' &&
        leaseTtlMs > 0 &&
        existing.status === 'running' &&
        existing.leaseExpiresAt !== null &&
        now() < existing.leaseExpiresAt
      ) {
        return sendJson(res, 409, { error: 'lease_active', job: existing });
      }

      const result = transition(existing, action);
      if (!result.ok) {
        return sendJson(res, httpStatusForError(result.error), { error: result.error, job: existing });
      }

      let nextLeaseExpiresAt: number | null = existing.leaseExpiresAt;
      if (op === 'claim' || op === 'reclaim' || op === 'approve') {
        nextLeaseExpiresAt = leaseTtlMs > 0 ? now() + leaseTtlMs : null;
      } else if (isTerminalStatus(result.state.status)) {
        nextLeaseExpiresAt = null;
      }

      const updated: JobRecord = {
        ...existing,
        ...result.state,
        leaseExpiresAt: nextLeaseExpiresAt,
      };
      jobs.set(jobId, updated);
      persist();

      if (op === 'claim' || op === 'reclaim') {
        const leaseToken = mintLeaseToken(
          { jobId, workerId: updated.leaseHolder!, epoch: updated.epoch },
          secret,
        );
        return sendJson(res, 200, { job: updated, leaseToken });
      }

      return sendJson(res, 200, { job: updated });
    } catch (error) {
      return sendJson(res, 400, {
        error: 'bad_request',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  return server;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT ?? 3000);
  const leaseTtlMs = process.env.LEASE_TTL_MS ? Number(process.env.LEASE_TTL_MS) : undefined;
  const server = createJobServer({
    secret: process.env.LEASE_SECRET,
    dataDir: process.env.DATA_DIR,
    leaseTtlMs,
  });
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`Job lease API listening on http://127.0.0.1:${boundPort}`);
  });
}
