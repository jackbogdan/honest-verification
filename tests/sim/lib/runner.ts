/**
 * Tier 1.5 Deterministic Simulation Runner (`defineSim`, `runSim`, `verifyCatchesBug`).
 *
 * Drives real code (real HTTP servers, real temp-dir persistence, virtual clock,
 * concurrent rounds via `Promise.allSettled`, crash/restart cycles) with seeded
 * choice tapes, automatic ddmin + parameter shrinking, exact `SIM_REPLAY` tokens,
 * and mandatory planted-bug validation.
 */
import { AsyncScheduler, VirtualClock } from './clock.ts';
import {
  SimInvariantError,
  TapeChooser,
  createRng,
  decodeReplayToken,
  encodeReplayToken,
  extractFailureIdentity,
  shrinkFrames,
  simAssert,
  type StepFrame,
} from './tape.ts';

export interface SimSetupContext {
  seed: number;
  clock: VirtualClock;
  scheduler: AsyncScheduler;
  chooser: TapeChooser;
}

export interface SimActionContext<TEnv, TModel> {
  env: TEnv;
  model: TModel;
  clock: VirtualClock;
  scheduler: AsyncScheduler;
  chooser: TapeChooser;
  assert: typeof simAssert;
  stepIndex: number;
  inConcurrentRound: boolean;
}

export interface SimInvariantContext<TEnv, TModel> {
  env: TEnv;
  model: TModel;
  clock: VirtualClock;
  assert: typeof simAssert;
  phase: 'boot' | 'step';
  stepIndex: number;
}

export interface SimAction<TEnv, TModel> {
  name: string;
  weight?: number;
  /** Whether this action may be grouped into a concurrent round (default: true). */
  concurrentSafe?: boolean;
  run: (ctx: SimActionContext<TEnv, TModel>) => Promise<string | void> | string | void;
}

export interface SimInvariant<TEnv, TModel> {
  name: string;
  check: (ctx: SimInvariantContext<TEnv, TModel>) => Promise<void> | void;
}

export interface SimSpec<TEnv, TModel> {
  name: string;
  setup: (ctx: SimSetupContext) => Promise<{ env: TEnv; model: TModel }>;
  teardown?: (env: TEnv, model: TModel) => Promise<void> | void;
  actions: readonly SimAction<TEnv, TModel>[];
  invariants: readonly SimInvariant<TEnv, TModel>[];
  concurrentRoundProbability?: number;
  maxConcurrentWidth?: number;
}

export interface RunSimOptions {
  seeds?: number;
  baseSeed?: number;
  stepsPerSeed?: number;
  replay?: string;
  shrink?: boolean;
  maxShrinkAttempts?: number;
}

export interface SimSuccessReport {
  name: string;
  seedsRun: number;
  totalSteps: number;
  totalConcurrentRounds: number;
  durationMs: number;
}

export class SimFailureError extends Error {
  readonly suite: string;
  readonly seed: number;
  readonly failureId: string;
  readonly originalSteps: number;
  readonly shrunkSteps: number;
  readonly shrinkAttempts: number;
  readonly replayToken: string;
  readonly traceSummary: readonly string[];

  constructor(details: {
    suite: string;
    seed: number;
    failureId: string;
    originalSteps: number;
    shrunkSteps: number;
    shrinkAttempts: number;
    replayToken: string;
    traceSummary: readonly string[];
    cause: unknown;
  }) {
    const causeMsg = details.cause instanceof Error ? details.cause.message : String(details.cause);
    super(
      [
        `Simulation '${details.suite}' failed (seed=${details.seed}, id=${details.failureId})`,
        `  cause: ${causeMsg}`,
        `  steps: ${details.originalSteps} -> ${details.shrunkSteps} (shrink attempts=${details.shrinkAttempts})`,
        `  trace:`,
        ...details.traceSummary.map((line, i) => `    ${i + 1}. ${line}`),
        `  replay: SIM_REPLAY=${details.replayToken} npm run test:sim`,
      ].join('\n'),
    );
    this.name = 'SimFailureError';
    this.suite = details.suite;
    this.seed = details.seed;
    this.failureId = details.failureId;
    this.originalSteps = details.originalSteps;
    this.shrunkSteps = details.shrunkSteps;
    this.shrinkAttempts = details.shrinkAttempts;
    this.replayToken = details.replayToken;
    this.traceSummary = details.traceSummary;
  }
}

export function defineSim<TEnv, TModel>(spec: SimSpec<TEnv, TModel>): SimSpec<TEnv, TModel> {
  if (spec.actions.length === 0) {
    throw new Error(`defineSim(${spec.name}): must define at least one action`);
  }
  return spec;
}

function pickWeightedActionIndex<TEnv, TModel>(
  actions: readonly SimAction<TEnv, TModel>[],
  rng: ReturnType<typeof createRng>,
  concurrentOnly: boolean,
): number {
  const candidates: Array<{ idx: number; weight: number }> = [];
  let totalWeight = 0;
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i]!;
    if (concurrentOnly && action.concurrentSafe === false) continue;
    const weight = Math.max(1, Math.trunc(action.weight ?? 1));
    candidates.push({ idx: i, weight });
    totalWeight += weight;
  }
  if (candidates.length === 0) {
    return rng.int(0, actions.length - 1);
  }
  let target = rng.int(1, totalWeight);
  for (const c of candidates) {
    target -= c.weight;
    if (target <= 0) return c.idx;
  }
  return candidates[candidates.length - 1]!.idx;
}

async function runInvariants<TEnv, TModel>(
  spec: SimSpec<TEnv, TModel>,
  env: TEnv,
  model: TModel,
  clock: VirtualClock,
  phase: 'boot' | 'step',
  stepIndex: number,
): Promise<void> {
  for (const inv of spec.invariants) {
    try {
      await inv.check({ env, model, clock, assert: simAssert, phase, stepIndex });
    } catch (error) {
      if (error instanceof SimInvariantError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new SimInvariantError(inv.name, msg);
    }
  }
}

interface ExecutionOutcome {
  ok: boolean;
  error?: unknown;
  frames: StepFrame[];
  trace: string[];
  concurrentRounds: number;
}

async function executeFrames<TEnv, TModel>(
  spec: SimSpec<TEnv, TModel>,
  seed: number,
  frames: readonly StepFrame[],
): Promise<ExecutionOutcome> {
  const rootRng = createRng(seed);
  const clock = new VirtualClock();
  const scheduler = new AsyncScheduler(rootRng.derive(1));
  const setupChooser = TapeChooser.generate(rootRng.derive(2));
  const { env, model } = await spec.setup({ seed, clock, scheduler, chooser: setupChooser });

  const recorded: StepFrame[] = [];
  const trace: string[] = [];
  let concurrentRounds = 0;

  try {
    await runInvariants(spec, env, model, clock, 'boot', -1);

    let i = 0;
    while (i < frames.length) {
      const frame = frames[i]!;

      if (frame.round !== undefined) {
        // Collect contiguous frames sharing the same concurrent round id
        const batch: StepFrame[] = [frame];
        let j = i + 1;
        while (j < frames.length && frames[j]!.round === frame.round) {
          batch.push(frames[j]!);
          j += 1;
        }
        concurrentRounds += 1;

        const batchSummaries = new Array<string>(batch.length);
        const batchChoosers = batch.map((f, offset) =>
          TapeChooser.replay(f.choices, seed * 1009 + i + offset + 1),
        );

        const tasks = batch.map((f, offset) => async () => {
          const action = spec.actions[f.action];
          if (!action) {
            throw new Error(`Invalid action index ${f.action} in replay frame`);
          }
          const detail = await action.run({
            env,
            model,
            clock,
            scheduler,
            chooser: batchChoosers[offset]!,
            assert: simAssert,
            stepIndex: i + offset,
            inConcurrentRound: true,
          });
          batchSummaries[offset] = detail ? `${action.name}(${detail})` : action.name;
        });

        const settled = await scheduler.runConcurrent(tasks);
        for (let offset = 0; offset < batch.length; offset += 1) {
          recorded.push({
            action: batch[offset]!.action,
            round: batch[offset]!.round,
            choices: batchChoosers[offset]!.getChoices(),
          });
        }
        trace.push(`[concurrent] ${batchSummaries.filter(Boolean).join(' || ')}`);

        const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (rejected) {
          return { ok: false, error: rejected.reason, frames: recorded, trace, concurrentRounds };
        }

        await runInvariants(spec, env, model, clock, 'step', j - 1);
        i = j;
      } else {
        const action = spec.actions[frame.action];
        if (!action) {
          throw new Error(`Invalid action index ${frame.action} in replay frame`);
        }
        const chooser = TapeChooser.replay(frame.choices, seed * 1009 + i + 1);
        const detail = await action.run({
          env,
          model,
          clock,
          scheduler,
          chooser,
          assert: simAssert,
          stepIndex: i,
          inConcurrentRound: false,
        });
        recorded.push({ action: frame.action, choices: chooser.getChoices() });
        trace.push(detail ? `${action.name}(${detail})` : action.name);
        await runInvariants(spec, env, model, clock, 'step', i);
        i += 1;
      }
    }

    return { ok: true, frames: recorded, trace, concurrentRounds };
  } catch (error) {
    return { ok: false, error, frames: recorded, trace, concurrentRounds };
  } finally {
    if (spec.teardown) {
      await spec.teardown(env, model);
    }
  }
}

async function executeGeneratedSeed<TEnv, TModel>(
  spec: SimSpec<TEnv, TModel>,
  seed: number,
  stepsPerSeed: number,
): Promise<ExecutionOutcome> {
  const rootRng = createRng(seed);
  const clock = new VirtualClock();
  const scheduler = new AsyncScheduler(rootRng.derive(1));
  const setupChooser = TapeChooser.generate(rootRng.derive(2));
  const stepRng = rootRng.derive(3);
  const { env, model } = await spec.setup({ seed, clock, scheduler, chooser: setupChooser });

  const recorded: StepFrame[] = [];
  const trace: string[] = [];
  const concurrentProb = spec.concurrentRoundProbability ?? 0.25;
  const maxWidth = Math.max(2, spec.maxConcurrentWidth ?? 3);
  const hasConcurrentSafe = spec.actions.some((a) => a.concurrentSafe !== false);

  let concurrentRounds = 0;
  let nextRoundId = 1;

  try {
    await runInvariants(spec, env, model, clock, 'boot', -1);

    let step = 0;
    while (step < stepsPerSeed) {
      const remaining = stepsPerSeed - step;
      const runConcurrent =
        hasConcurrentSafe && remaining >= 2 && stepRng.bool(concurrentProb);

      if (runConcurrent) {
        const width = Math.min(remaining, stepRng.int(2, maxWidth));
        const roundId = nextRoundId;
        nextRoundId += 1;
        concurrentRounds += 1;

        const actionIndices: number[] = [];
        const choosers: TapeChooser[] = [];
        const summaries = new Array<string>(width);

        for (let k = 0; k < width; k += 1) {
          actionIndices.push(pickWeightedActionIndex(spec.actions, stepRng, true));
          choosers.push(TapeChooser.generate(stepRng.derive(k + 1)));
        }

        const tasks = actionIndices.map((actionIdx, k) => async () => {
          const action = spec.actions[actionIdx]!;
          const detail = await action.run({
            env,
            model,
            clock,
            scheduler,
            chooser: choosers[k]!,
            assert: simAssert,
            stepIndex: step + k,
            inConcurrentRound: true,
          });
          summaries[k] = detail ? `${action.name}(${detail})` : action.name;
        });

        const settled = await scheduler.runConcurrent(tasks);
        for (let k = 0; k < width; k += 1) {
          recorded.push({
            action: actionIndices[k]!,
            round: roundId,
            choices: choosers[k]!.getChoices(),
          });
        }
        trace.push(`[concurrent] ${summaries.filter(Boolean).join(' || ')}`);

        const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (rejected) {
          return { ok: false, error: rejected.reason, frames: recorded, trace, concurrentRounds };
        }

        await runInvariants(spec, env, model, clock, 'step', step + width - 1);
        step += width;
      } else {
        const actionIdx = pickWeightedActionIndex(spec.actions, stepRng, false);
        const action = spec.actions[actionIdx]!;
        const chooser = TapeChooser.generate(stepRng.derive(1));
        const detail = await action.run({
          env,
          model,
          clock,
          scheduler,
          chooser,
          assert: simAssert,
          stepIndex: step,
          inConcurrentRound: false,
        });
        recorded.push({ action: actionIdx, choices: chooser.getChoices() });
        trace.push(detail ? `${action.name}(${detail})` : action.name);
        await runInvariants(spec, env, model, clock, 'step', step);
        step += 1;
      }
    }

    return { ok: true, frames: recorded, trace, concurrentRounds };
  } catch (error) {
    return { ok: false, error, frames: recorded, trace, concurrentRounds };
  } finally {
    if (spec.teardown) {
      await spec.teardown(env, model);
    }
  }
}

export async function runSim<TEnv, TModel>(
  spec: SimSpec<TEnv, TModel>,
  options: RunSimOptions = {},
): Promise<SimSuccessReport> {
  const startedAt = Date.now();
  const envReplay = process.env.SIM_REPLAY?.trim() || undefined;
  const requestedReplay = options.replay ?? envReplay;

  if (requestedReplay) {
    const envelope = decodeReplayToken(requestedReplay);
    if (options.replay || envelope.suite === spec.name) {
      const outcome = await executeFrames(spec, envelope.seed, envelope.frames);
      if (!outcome.ok) {
        const failureId = extractFailureIdentity(outcome.error);
        throw new SimFailureError({
          suite: spec.name,
          seed: envelope.seed,
          failureId,
          originalSteps: envelope.frames.length,
          shrunkSteps: envelope.frames.length,
          shrinkAttempts: 0,
          replayToken: requestedReplay,
          traceSummary: outcome.trace,
          cause: outcome.error,
        });
      }
      return {
        name: spec.name,
        seedsRun: 1,
        totalSteps: outcome.frames.length,
        totalConcurrentRounds: outcome.concurrentRounds,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  const seeds = options.seeds ?? 16;
  const baseSeed = options.baseSeed ?? 1;
  const stepsPerSeed = options.stepsPerSeed ?? 24;
  const shouldShrink = options.shrink ?? true;
  const maxShrinkAttempts = options.maxShrinkAttempts ?? 120;

  let totalSteps = 0;
  let totalConcurrentRounds = 0;

  for (let i = 0; i < seeds; i += 1) {
    const seed = baseSeed + i;
    const outcome = await executeGeneratedSeed(spec, seed, stepsPerSeed);
    totalSteps += outcome.frames.length;
    totalConcurrentRounds += outcome.concurrentRounds;

    if (!outcome.ok) {
      const failureId = extractFailureIdentity(outcome.error);
      let finalFrames = outcome.frames;
      let finalTrace = outcome.trace;
      let finalError = outcome.error;
      let shrinkAttempts = 0;

      if (shouldShrink && outcome.frames.length > 0) {
        const shrunk = await shrinkFrames(
          outcome.frames,
          async (candidate) => {
            const check = await executeFrames(spec, seed, candidate);
            return !check.ok && extractFailureIdentity(check.error) === failureId;
          },
          maxShrinkAttempts,
        );
        finalFrames = shrunk.frames;
        shrinkAttempts = shrunk.attempts;

        const canonical = await executeFrames(spec, seed, finalFrames);
        finalTrace = canonical.trace;
        if (!canonical.ok) {
          finalError = canonical.error;
          finalFrames = canonical.frames;
        }
      }

      const replayToken = encodeReplayToken({
        v: 1,
        suite: spec.name,
        seed,
        frames: finalFrames,
        failureId,
      });

      throw new SimFailureError({
        suite: spec.name,
        seed,
        failureId,
        originalSteps: outcome.frames.length,
        shrunkSteps: finalFrames.length,
        shrinkAttempts,
        replayToken,
        traceSummary: finalTrace,
        cause: finalError,
      });
    }
  }

  return {
    name: spec.name,
    seedsRun: seeds,
    totalSteps,
    totalConcurrentRounds,
    durationMs: Date.now() - startedAt,
  };
}

export interface VerifyCatchesBugOptions<TEnv, TModel> {
  bugName: string;
  spec: SimSpec<TEnv, TModel>;
  options?: RunSimOptions;
  expectedFailureId?: string;
  maxShrunkSteps?: number;
}

export interface PlantedBugReport {
  bugName: string;
  failureId: string;
  seed: number;
  originalSteps: number;
  shrunkSteps: number;
  replayToken: string;
  traceSummary: readonly string[];
}

/**
 * Mandatory planted-bug validator ("every check must be seen to fail"):
 *   1. Confirms the simulation catches the planted bug.
 *   2. Verifies failure identity and shrunk trace length (`<= maxShrunkSteps`).
 *   3. Replays the emitted `sim1_...` token and verifies exact reproduction.
 */
export async function verifyCatchesBug<TEnv, TModel>(
  config: VerifyCatchesBugOptions<TEnv, TModel>,
): Promise<PlantedBugReport> {
  const maxShrunkSteps = config.maxShrunkSteps ?? 5;
  let caught: SimFailureError | null = null;

  try {
    await runSim(config.spec, config.options);
  } catch (error) {
    if (error instanceof SimFailureError) {
      caught = error;
    } else {
      throw error;
    }
  }

  if (!caught) {
    throw new Error(
      `verifyCatchesBug(${config.bugName}): simulation '${config.spec.name}' passed without catching the planted bug`,
    );
  }

  if (config.expectedFailureId && caught.failureId !== config.expectedFailureId) {
    throw new Error(
      `verifyCatchesBug(${config.bugName}): expected failureId '${config.expectedFailureId}', got '${caught.failureId}'`,
    );
  }

  if (caught.shrunkSteps > maxShrunkSteps) {
    throw new Error(
      `verifyCatchesBug(${config.bugName}): shrunk trace has ${caught.shrunkSteps} steps (max allowed: ${maxShrunkSteps})\n` +
        caught.traceSummary.map((line, i) => `  ${i + 1}. ${line}`).join('\n'),
    );
  }

  // Exact SIM_REPLAY reproduction check
  let replayed: SimFailureError | null = null;
  try {
    await runSim(config.spec, { replay: caught.replayToken, shrink: false });
  } catch (error) {
    if (error instanceof SimFailureError) {
      replayed = error;
    } else {
      throw error;
    }
  }

  if (!replayed || replayed.failureId !== caught.failureId) {
    throw new Error(
      `verifyCatchesBug(${config.bugName}): SIM_REPLAY token failed to reproduce '${caught.failureId}'`,
    );
  }

  return {
    bugName: config.bugName,
    failureId: caught.failureId,
    seed: caught.seed,
    originalSteps: caught.originalSteps,
    shrunkSteps: caught.shrunkSteps,
    replayToken: caught.replayToken,
    traceSummary: caught.traceSummary,
  };
}
