/**
 * Pure, zero-dependency deterministic PRNG, step-framed choice tape,
 * compact `sim1_...` replay tokens, failure-identity locking, and
 * ddmin + concurrent-round + parameter delta-shrinking.
 *
 * Intentionally free of Node built-ins and I/O so both Tier 1.5 simulation
 * suites and Tier 3 pure property tests can share the exact same core.
 */

const MASK64 = (1n << 64n) - 1n;
const GOLDEN_GAMMA = 0x9e3779b97f4a7c15n;
const MIX_MUL_1 = 0xbf58476d1ce4e5b9n;
const MIX_MUL_2 = 0x94d049bb133111ebn;
const FLOAT_DIVISOR = 9007199254740992; // 2^53

export const DEFAULT_ALPHABET =
  'abcdefghijklmnopqrstuvwxyz0123456789-_ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export interface ChoiceRecord {
  value: number;
  min: number;
  max: number;
  label?: string;
}

export interface StepFrame {
  /** Action index in the simulation action table (or -1 for property generation). */
  action: number;
  /** Recorded bounded integer choices consumed during this step. */
  choices: ChoiceRecord[];
  /** Optional concurrent batch identifier; frames sharing a contiguous round run concurrently. */
  round?: number;
}

export interface ReplayEnvelope {
  v: 1;
  suite: string;
  seed: number;
  frames: StepFrame[];
  failureId?: string;
}

export class SplitMix64 {
  #state: bigint;

  constructor(seed: number | bigint) {
    const raw = typeof seed === 'bigint' ? seed : BigInt(Math.trunc(seed));
    this.#state = raw & MASK64;
  }

  nextUint64(): bigint {
    this.#state = (this.#state + GOLDEN_GAMMA) & MASK64;
    let z = this.#state;
    z = ((z ^ (z >> 30n)) * MIX_MUL_1) & MASK64;
    z = ((z ^ (z >> 27n)) * MIX_MUL_2) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  }

  nextUint32(): number {
    return Number(this.nextUint64() >> 32n);
  }

  nextFloat(): number {
    return Number(this.nextUint64() >> 11n) / FLOAT_DIVISOR;
  }

  int(min: number, max: number): number {
    const lo = Math.trunc(min);
    const hi = Math.trunc(max);
    if (hi < lo) {
      throw new RangeError(`SplitMix64.int invalid range [${lo}, ${hi}]`);
    }
    if (lo === hi) return lo;
    const span = BigInt(hi - lo) + 1n;
    const offset = Number(this.nextUint64() % span);
    return lo + offset;
  }

  bool(probability = 0.5): boolean {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return this.nextFloat() < probability;
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new RangeError('SplitMix64.pick called on empty array');
    }
    return items[this.int(0, items.length - 1)]!;
  }

  shuffle<T>(items: readonly T[]): T[] {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = this.int(0, i);
      const tmp = out[i]!;
      out[i] = out[j]!;
      out[j] = tmp;
    }
    return out;
  }

  derive(salt: number | bigint): SplitMix64 {
    const saltBig = typeof salt === 'bigint' ? salt : BigInt(Math.trunc(salt));
    const derived = (this.nextUint64() ^ ((saltBig * GOLDEN_GAMMA) & MASK64)) & MASK64;
    return new SplitMix64(derived);
  }
}

export function createRng(seed: number | bigint): SplitMix64 {
  return new SplitMix64(seed);
}

/**
 * Deterministic choice recorder and replayer.
 *
 * Every decision (integer, boolean, list element, string length/characters,
 * byte payload, permutation) reduces to bounded integer choices stored in
 * `ChoiceRecord[]`, enabling exact replay and generic parameter shrinking.
 */
export class TapeChooser {
  readonly #rng: SplitMix64;
  readonly #replaySource: readonly ChoiceRecord[] | null;
  readonly #recorded: ChoiceRecord[] = [];
  #cursor = 0;

  private constructor(rng: SplitMix64, replaySource: readonly ChoiceRecord[] | null) {
    this.#rng = rng;
    this.#replaySource = replaySource;
  }

  static generate(rng: SplitMix64): TapeChooser {
    return new TapeChooser(rng, null);
  }

  static replay(choices: readonly ChoiceRecord[], fallbackSeed: number | bigint = 1): TapeChooser {
    return new TapeChooser(new SplitMix64(fallbackSeed), choices);
  }

  int(min: number, max: number, label?: string): number {
    const lo = Math.trunc(min);
    const hi = Math.trunc(max);
    if (hi < lo) {
      throw new RangeError(`TapeChooser.int invalid range [${lo}, ${hi}]`);
    }
    let value: number;
    if (this.#replaySource && this.#cursor < this.#replaySource.length) {
      const raw = this.#replaySource[this.#cursor]!.value;
      this.#cursor += 1;
      value = Math.max(lo, Math.min(hi, Math.trunc(raw)));
    } else {
      value = this.#rng.int(lo, hi);
    }
    const rec: ChoiceRecord = label ? { value, min: lo, max: hi, label } : { value, min: lo, max: hi };
    this.#recorded.push(rec);
    return value;
  }

  bool(probability = 0.5, label?: string): boolean {
    if (this.#replaySource && this.#cursor < this.#replaySource.length) {
      return this.int(0, 1, label) === 1;
    }
    const drawn = this.#rng.bool(probability) ? 1 : 0;
    const rec: ChoiceRecord = label
      ? { value: drawn, min: 0, max: 1, label }
      : { value: drawn, min: 0, max: 1 };
    this.#recorded.push(rec);
    return drawn === 1;
  }

  pick<T>(items: readonly T[], label?: string): T {
    if (items.length === 0) {
      throw new RangeError('TapeChooser.pick called on empty array');
    }
    const idx = this.int(0, items.length - 1, label);
    return items[idx]!;
  }

  string(
    minLen: number,
    maxLen: number,
    alphabet = DEFAULT_ALPHABET,
    label?: string,
  ): string {
    if (alphabet.length === 0) {
      throw new RangeError('TapeChooser.string requires non-empty alphabet');
    }
    const len = this.int(minLen, maxLen, label ? `${label}.len` : undefined);
    let out = '';
    for (let i = 0; i < len; i += 1) {
      const chIdx = this.int(0, alphabet.length - 1);
      out += alphabet[chIdx]!;
    }
    return out;
  }

  bytes(minLen: number, maxLen: number, label?: string): Uint8Array {
    const len = this.int(minLen, maxLen, label ? `${label}.len` : undefined);
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = this.int(0, 255);
    }
    return out;
  }

  shuffle<T>(items: readonly T[], label?: string): T[] {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = this.int(0, i, label ? `${label}[${i}]` : undefined);
      const tmp = out[i]!;
      out[i] = out[j]!;
      out[j] = tmp;
    }
    return out;
  }

  getChoices(): ChoiceRecord[] {
    return this.#recorded.map((c) => ({ ...c }));
  }
}

/**
 * Tagged invariant error that locks shrinking onto a specific failure identity
 * (`assert:<name>`), preventing shrinkers from drifting to unrelated errors.
 */
export class SimInvariantError extends Error {
  readonly failureId: string;

  constructor(name: string, message?: string) {
    const normalized = name.startsWith('assert:') ? name : `assert:${name}`;
    super(message ? `[${normalized}] ${message}` : `[${normalized}] invariant violated`);
    this.name = 'SimInvariantError';
    this.failureId = normalized;
  }
}

export function simAssert(name: string, condition: unknown, message?: string): asserts condition {
  if (!condition) {
    throw new SimInvariantError(name, message);
  }
}

export function extractFailureIdentity(error: unknown): string {
  if (error instanceof SimInvariantError) {
    return error.failureId;
  }
  if (error instanceof Error) {
    const firstLine = (error.message || '').split('\n')[0] ?? '';
    const stable = firstLine
      .replace(/\bjob_[a-zA-Z0-9_-]+\b/g, 'job_<id>')
      .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>')
      .replace(/\b\d+\b/g, '<n>')
      .slice(0, 96);
    return `err:${error.name}:${stable}`;
  }
  return `err:unknown:${String(error).slice(0, 64)}`;
}

// ---------------------------------------------------------------------------
// Compact `sim1_...` base64url replay token encoder / decoder (pure JS)
// ---------------------------------------------------------------------------

interface WireEnvelope {
  v: 1;
  s: string;
  d: number;
  f: Array<[number, number | null, Array<[number, number, number]>]>;
  i?: string;
}

function utf8ToBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToUtf8(tokenBody: string): string {
  const padded = tokenBody.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (tokenBody.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export const REPLAY_TOKEN_PREFIX = 'sim1_';

export function encodeReplayToken(envelope: ReplayEnvelope): string {
  const wire: WireEnvelope = {
    v: 1,
    s: envelope.suite,
    d: envelope.seed,
    f: envelope.frames.map((frame) => [
      frame.action,
      frame.round ?? null,
      frame.choices.map((c) => [c.value, c.min, c.max]),
    ]),
    ...(envelope.failureId ? { i: envelope.failureId } : {}),
  };
  return `${REPLAY_TOKEN_PREFIX}${utf8ToBase64Url(JSON.stringify(wire))}`;
}

export function decodeReplayToken(token: string): ReplayEnvelope {
  const trimmed = token.trim();
  if (!trimmed.startsWith(REPLAY_TOKEN_PREFIX)) {
    throw new Error(`Invalid replay token: expected '${REPLAY_TOKEN_PREFIX}' prefix`);
  }
  const rawJson = base64UrlToUtf8(trimmed.slice(REPLAY_TOKEN_PREFIX.length));
  const parsed = JSON.parse(rawJson) as Partial<WireEnvelope>;
  if (
    parsed.v !== 1 ||
    typeof parsed.s !== 'string' ||
    typeof parsed.d !== 'number' ||
    !Array.isArray(parsed.f)
  ) {
    throw new Error('Invalid replay token: malformed envelope');
  }
  const frames: StepFrame[] = parsed.f.map((entry) => {
    if (!Array.isArray(entry) || entry.length < 3) {
      throw new Error('Invalid replay token: malformed step frame');
    }
    const [action, round, rawChoices] = entry;
    const choices: ChoiceRecord[] = rawChoices.map(([value, min, max]) => ({ value, min, max }));
    return round === null ? { action, choices } : { action, round, choices };
  });
  return {
    v: 1,
    suite: parsed.s,
    seed: parsed.d,
    frames,
    ...(typeof parsed.i === 'string' ? { failureId: parsed.i } : {}),
  };
}

// ---------------------------------------------------------------------------
// Step-frame cloning + ddmin + concurrent-round + parameter delta-shrinking
// ---------------------------------------------------------------------------

export function cloneFrames(frames: readonly StepFrame[]): StepFrame[] {
  return frames.map((frame) => ({
    action: frame.action,
    ...(frame.round !== undefined ? { round: frame.round } : {}),
    choices: frame.choices.map((c) => ({ ...c })),
  }));
}

function candidateParameterValues(choice: ChoiceRecord): number[] {
  if (choice.value <= choice.min) return [];
  const candidates: number[] = [];
  const pushUnique = (v: number) => {
    if (v >= choice.min && v < choice.value && !candidates.includes(v)) {
      candidates.push(v);
    }
  };
  pushUnique(choice.min);
  let hi = choice.value;
  let lo = choice.min;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    pushUnique(mid);
    hi = mid;
  }
  pushUnique(choice.value - 1);
  return candidates;
}

export interface ShrinkResult {
  frames: StepFrame[];
  attempts: number;
}

/**
 * Async shrinker for Tier 1.5 simulation traces:
 *   1. ddmin chunk deletion over step frames
 *   2. concurrent-round simplification (collapse concurrent rounds when sequential suffices)
 *   3. parameter delta-shrinking on recorded choices in surviving frames
 */
export async function shrinkFrames(
  initialFrames: readonly StepFrame[],
  reproducesSameFailure: (candidate: StepFrame[]) => Promise<boolean>,
  maxAttempts = 200,
): Promise<ShrinkResult> {
  let best = cloneFrames(initialFrames);
  let attempts = 0;

  const tryCandidate = async (candidate: StepFrame[]): Promise<boolean> => {
    if (attempts >= maxAttempts) return false;
    attempts += 1;
    const matched = await reproducesSameFailure(candidate);
    if (matched) {
      best = cloneFrames(candidate);
      return true;
    }
    return false;
  };

  // Phase 1: ddmin chunk deletion over step frames
  let granularity = 2;
  while (best.length > 1 && attempts < maxAttempts) {
    const chunkSize = Math.max(1, Math.ceil(best.length / granularity));
    let reduced = false;

    // Try half-splits only at granularity 2; complement deletion converges much
    // faster on stateful traces that depend on an initial setup prefix.
    if (granularity === 2 && best.length >= 4) {
      for (let start = 0; start < best.length && attempts < maxAttempts; start += chunkSize) {
        const subset = best.slice(start, start + chunkSize);
        if (subset.length > 0 && subset.length < best.length) {
          if (await tryCandidate(subset)) {
            granularity = 2;
            reduced = true;
            break;
          }
        }
      }
      if (reduced) continue;
    }

    // Try removing each chunk (complements)
    for (let start = 0; start < best.length && attempts < maxAttempts; start += chunkSize) {
      const complement = [...best.slice(0, start), ...best.slice(start + chunkSize)];
      if (complement.length > 0 && complement.length < best.length) {
        if (await tryCandidate(complement)) {
          granularity = Math.max(2, granularity - 1);
          reduced = true;
          break;
        }
      }
    }

    if (!reduced) {
      if (granularity >= best.length) break;
      granularity = Math.min(best.length, granularity * 2);
    }
  }

  // Phase 2: collapse concurrent rounds where sequential execution still reproduces
  const roundIds = [...new Set(best.map((f) => f.round).filter((r): r is number => r !== undefined))];
  for (const roundId of roundIds) {
    if (attempts >= maxAttempts) break;
    const sequentialized = cloneFrames(best).map((f) => {
      if (f.round !== roundId) return f;
      const copy: StepFrame = { action: f.action, choices: f.choices };
      return copy;
    });
    await tryCandidate(sequentialized);
  }

  // Phase 3: parameter delta-shrinking on surviving choices (bounded per choice for fast I/O sims)
  for (let frameIdx = 0; frameIdx < best.length && attempts < maxAttempts; frameIdx += 1) {
    for (let choiceIdx = 0; choiceIdx < best[frameIdx]!.choices.length && attempts < maxAttempts; choiceIdx += 1) {
      const current = best[frameIdx]!.choices[choiceIdx]!;
      if (current.value <= current.min) continue;
      const probes = candidateParameterValues(current).slice(0, 3);
      for (const candidateVal of probes) {
        if (attempts >= maxAttempts) break;
        const next = cloneFrames(best);
        next[frameIdx]!.choices[choiceIdx]!.value = candidateVal;
        if (await tryCandidate(next)) {
          break;
        }
      }
    }
  }

  return { frames: best, attempts };
}

/**
 * Synchronous shrinker for Tier 3 pure property tests (`forAll`).
 */
export function shrinkFramesSync(
  initialFrames: readonly StepFrame[],
  reproducesSameFailure: (candidate: StepFrame[]) => boolean,
  maxAttempts = 150,
): ShrinkResult {
  let best = cloneFrames(initialFrames);
  let attempts = 0;

  const tryCandidate = (candidate: StepFrame[]): boolean => {
    if (attempts >= maxAttempts) return false;
    attempts += 1;
    if (reproducesSameFailure(candidate)) {
      best = cloneFrames(candidate);
      return true;
    }
    return false;
  };

  for (let frameIdx = 0; frameIdx < best.length && attempts < maxAttempts; frameIdx += 1) {
    for (let choiceIdx = 0; choiceIdx < best[frameIdx]!.choices.length && attempts < maxAttempts; choiceIdx += 1) {
      let improved = true;
      while (improved && attempts < maxAttempts) {
        improved = false;
        const current = best[frameIdx]!.choices[choiceIdx]!;
        for (const candidateVal of candidateParameterValues(current)) {
          if (attempts >= maxAttempts) break;
          const next = cloneFrames(best);
          next[frameIdx]!.choices[choiceIdx]!.value = candidateVal;
          if (tryCandidate(next)) {
            improved = true;
            break;
          }
        }
      }
    }
  }

  return { frames: best, attempts };
}
