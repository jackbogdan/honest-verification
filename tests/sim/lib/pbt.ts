/**
 * Tier 3 pure shrinking Property-Based Testing (PBT) primitive.
 *
 * Strictly pure, zero I/O, zero Node built-ins, zero `process.env` reads:
 * shares SplitMix64, TapeChooser, parameter delta-shrinking, failure-identity
 * locking, and `sim1_...` replay tokens with Tier 1.5 simulation while passing
 * `scripts/test-census.mjs` cleanly as pure logic.
 */
import {
  TapeChooser,
  createRng,
  decodeReplayToken,
  encodeReplayToken,
  extractFailureIdentity,
  shrinkFramesSync,
  simAssert,
  type StepFrame,
} from './tape.ts';

export interface ForAllOptions<T> {
  name: string;
  generate: (chooser: TapeChooser) => T;
  property: (value: T, ctx: { assert: typeof simAssert; seed: number }) => void;
  iterations?: number;
  baseSeed?: number;
  replay?: string;
  shrink?: boolean;
  maxShrinkAttempts?: number;
}

export interface PbtSuccessReport {
  name: string;
  iterationsRun: number;
  baseSeed: number;
}

export class PbtFailureError<T = unknown> extends Error {
  readonly suite: string;
  readonly seed: number;
  readonly failureId: string;
  readonly shrunkValue: T;
  readonly shrinkAttempts: number;
  readonly replayToken: string;

  constructor(details: {
    suite: string;
    seed: number;
    failureId: string;
    shrunkValue: T;
    shrinkAttempts: number;
    replayToken: string;
    cause: unknown;
  }) {
    const causeMsg = details.cause instanceof Error ? details.cause.message : String(details.cause);
    super(
      [
        `Property '${details.suite}' failed (seed=${details.seed}, id=${details.failureId})`,
        `  cause: ${causeMsg}`,
        `  shrunk value: ${safeFormatValue(details.shrunkValue)}`,
        `  replay token: ${details.replayToken}`,
      ].join('\n'),
    );
    this.name = 'PbtFailureError';
    this.suite = details.suite;
    this.seed = details.seed;
    this.failureId = details.failureId;
    this.shrunkValue = details.shrunkValue;
    this.shrinkAttempts = details.shrinkAttempts;
    this.replayToken = details.replayToken;
  }
}

function safeFormatValue(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
  } catch {
    return String(value);
  }
}

function executeFromFrame<T>(
  options: ForAllOptions<T>,
  seed: number,
  frame: StepFrame,
): { ok: true; value: T; frame: StepFrame } | { ok: false; value: T; frame: StepFrame; error: unknown } {
  const chooser = TapeChooser.replay(frame.choices, seed);
  const value = options.generate(chooser);
  const recordedFrame: StepFrame = { action: -1, choices: chooser.getChoices() };
  try {
    options.property(value, { assert: simAssert, seed });
    return { ok: true, value, frame: recordedFrame };
  } catch (error) {
    return { ok: false, value, frame: recordedFrame, error };
  }
}

export function forAll<T>(options: ForAllOptions<T>): PbtSuccessReport {
  const iterations = options.iterations ?? 200;
  const baseSeed = options.baseSeed ?? 1;
  const shouldShrink = options.shrink ?? true;
  const maxShrinkAttempts = options.maxShrinkAttempts ?? 150;

  if (options.replay) {
    const envelope = decodeReplayToken(options.replay);
    const frame = envelope.frames[0] ?? { action: -1, choices: [] };
    const outcome = executeFromFrame(options, envelope.seed, frame);
    if (!outcome.ok) {
      const failureId = extractFailureIdentity(outcome.error);
      throw new PbtFailureError<T>({
        suite: options.name,
        seed: envelope.seed,
        failureId,
        shrunkValue: outcome.value,
        shrinkAttempts: 0,
        replayToken: options.replay,
        cause: outcome.error,
      });
    }
    return { name: options.name, iterationsRun: 1, baseSeed: envelope.seed };
  }

  for (let i = 0; i < iterations; i += 1) {
    const seed = baseSeed + i;
    const chooser = TapeChooser.generate(createRng(seed));
    const value = options.generate(chooser);
    const initialFrame: StepFrame = { action: -1, choices: chooser.getChoices() };

    try {
      options.property(value, { assert: simAssert, seed });
    } catch (error) {
      const failureId = extractFailureIdentity(error);
      let finalFrame = initialFrame;
      let finalValue = value;
      let finalError: unknown = error;
      let shrinkAttempts = 0;

      if (shouldShrink && initialFrame.choices.length > 0) {
        const shrunk = shrinkFramesSync(
          [initialFrame],
          (candidateFrames) => {
            const candidate = candidateFrames[0];
            if (!candidate) return false;
            const res = executeFromFrame(options, seed, candidate);
            if (!res.ok && extractFailureIdentity(res.error) === failureId) {
              finalValue = res.value;
              finalError = res.error;
              return true;
            }
            return false;
          },
          maxShrinkAttempts,
        );
        finalFrame = shrunk.frames[0] ?? initialFrame;
        shrinkAttempts = shrunk.attempts;
        // Recompute exact canonical value & choices for finalFrame
        const verified = executeFromFrame(options, seed, finalFrame);
        finalValue = verified.value;
        finalFrame = verified.frame;
        if (!verified.ok) {
          finalError = verified.error;
        }
      }

      const replayToken = encodeReplayToken({
        v: 1,
        suite: options.name,
        seed,
        frames: [finalFrame],
        failureId,
      });

      throw new PbtFailureError<T>({
        suite: options.name,
        seed,
        failureId,
        shrunkValue: finalValue,
        shrinkAttempts,
        replayToken,
        cause: finalError,
      });
    }
  }

  return { name: options.name, iterationsRun: iterations, baseSeed };
}

export interface VerifyPropertyCatchesBugOptions<T> extends ForAllOptions<T> {
  bugName: string;
  expectedFailureId?: string;
}

export interface PlantedPropertyBugReport<T> {
  bugName: string;
  failureId: string;
  seed: number;
  shrunkValue: T;
  replayToken: string;
}

/**
 * Mandatory planted-bug validator for Tier 3 property tests:
 * proves the property genuinely catches the planted bug, shrinks the failing
 * input, and reproduces the exact same failure identity from `replayToken`.
 */
export function verifyPropertyCatchesBug<T>(
  options: VerifyPropertyCatchesBugOptions<T>,
): PlantedPropertyBugReport<T> {
  let caught: PbtFailureError<T> | null = null;
  try {
    forAll(options);
  } catch (error) {
    if (error instanceof PbtFailureError) {
      caught = error as PbtFailureError<T>;
    } else {
      throw error;
    }
  }

  if (!caught) {
    throw new Error(
      `verifyPropertyCatchesBug(${options.bugName}): property '${options.name}' passed without catching the planted bug`,
    );
  }

  if (options.expectedFailureId && caught.failureId !== options.expectedFailureId) {
    throw new Error(
      `verifyPropertyCatchesBug(${options.bugName}): expected failureId '${options.expectedFailureId}', got '${caught.failureId}'`,
    );
  }

  // Confirm deterministic replay reproduces the exact same failure identity
  let replayed: PbtFailureError<T> | null = null;
  try {
    forAll({ ...options, replay: caught.replayToken, shrink: false });
  } catch (error) {
    if (error instanceof PbtFailureError) {
      replayed = error as PbtFailureError<T>;
    } else {
      throw error;
    }
  }

  if (!replayed || replayed.failureId !== caught.failureId) {
    throw new Error(
      `verifyPropertyCatchesBug(${options.bugName}): replay token failed to reproduce '${caught.failureId}'`,
    );
  }

  return {
    bugName: options.bugName,
    failureId: caught.failureId,
    seed: caught.seed,
    shrunkValue: caught.shrunkValue,
    replayToken: caught.replayToken,
  };
}
