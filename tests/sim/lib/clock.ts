/**
 * Deterministic virtual clock and seeded async interleaving scheduler.
 * Zero external dependencies and zero Node built-ins.
 */
import type { SplitMix64 } from './tape.ts';

interface ScheduledTimer {
  id: number;
  fireAt: number;
  seq: number;
  callback: () => void;
}

export const DEFAULT_VIRTUAL_EPOCH_MS = 1_700_000_000_000; // 2023-11-14T22:13:20.000Z

export class VirtualClock {
  #nowMs: number;
  #nextTimerId = 1;
  #nextSeq = 1;
  readonly #timers = new Map<number, ScheduledTimer>();

  constructor(initialMs = DEFAULT_VIRTUAL_EPOCH_MS) {
    this.#nowMs = Math.trunc(initialMs);
  }

  now(): number {
    return this.#nowMs;
  }

  isoNow(): string {
    return new Date(this.#nowMs).toISOString();
  }

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.#nextTimerId;
    this.#nextTimerId += 1;
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    const clampedDelay = Math.max(0, Math.trunc(delayMs));
    this.#timers.set(id, {
      id,
      fireAt: this.#nowMs + clampedDelay,
      seq,
      callback,
    });
    return id;
  }

  clearTimeout(id: number): void {
    this.#timers.delete(id);
  }

  pendingTimers(): number {
    return this.#timers.size;
  }

  /**
   * Advances virtual time monotonically by `deltaMs` and executes all due timers
   * in deterministic `(fireAt, registrationSeq)` order.
   */
  advance(deltaMs: number): number {
    const step = Math.trunc(deltaMs);
    if (step < 0) {
      throw new RangeError(`VirtualClock.advance requires non-negative delta, got ${deltaMs}`);
    }
    const targetMs = this.#nowMs + step;
    let fired = 0;

    while (true) {
      let next: ScheduledTimer | null = null;
      for (const timer of this.#timers.values()) {
        if (timer.fireAt > targetMs) continue;
        if (
          next === null ||
          timer.fireAt < next.fireAt ||
          (timer.fireAt === next.fireAt && timer.seq < next.seq)
        ) {
          next = timer;
        }
      }
      if (!next) break;
      this.#timers.delete(next.id);
      this.#nowMs = next.fireAt;
      fired += 1;
      next.callback();
    }

    this.#nowMs = targetMs;
    return fired;
  }

  flushAll(maxSteps = 1000): number {
    let fired = 0;
    while (this.#timers.size > 0 && fired < maxSteps) {
      let earliest: ScheduledTimer | null = null;
      for (const timer of this.#timers.values()) {
        if (
          earliest === null ||
          timer.fireAt < earliest.fireAt ||
          (timer.fireAt === earliest.fireAt && timer.seq < earliest.seq)
        ) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      const delta = Math.max(0, earliest.fireAt - this.#nowMs);
      fired += this.advance(delta);
    }
    return fired;
  }
}

export interface ScheduledTask {
  label: string;
  run: () => Promise<void> | void;
}

/**
 * Seeded async interleaving scheduler.
 *
 * Schedules deferred async work in deterministic PRNG-shuffled order and
 * dispatches concurrent task batches via `Promise.allSettled` with seeded
 * microtask jitter so concurrent races remain reproducible from a single seed.
 */
export class AsyncScheduler {
  readonly #rng: SplitMix64;
  readonly #queue: ScheduledTask[] = [];

  constructor(rng: SplitMix64) {
    this.#rng = rng;
  }

  schedule(label: string, run: () => Promise<void> | void): void {
    this.#queue.push({ label, run });
  }

  pending(): number {
    return this.#queue.length;
  }

  async step(): Promise<string | null> {
    if (this.#queue.length === 0) return null;
    const idx = this.#rng.int(0, this.#queue.length - 1);
    const [task] = this.#queue.splice(idx, 1);
    if (!task) return null;
    await task.run();
    return task.label;
  }

  async drain(): Promise<string[]> {
    const executed: string[] = [];
    while (this.#queue.length > 0) {
      const label = await this.step();
      if (label !== null) executed.push(label);
    }
    return executed;
  }

  async runConcurrent<T>(tasks: ReadonlyArray<() => Promise<T>>): Promise<PromiseSettledResult<T>[]> {
    if (tasks.length <= 1) {
      return Promise.allSettled(tasks.map((fn) => fn()));
    }
    const order = this.#rng.shuffle(tasks.map((_, i) => i));
    const jitterTicks = order.map(() => this.#rng.int(0, 2));
    const promises = new Array<Promise<T>>(tasks.length);

    for (let pos = 0; pos < order.length; pos += 1) {
      const idx = order[pos]!;
      const ticks = jitterTicks[pos]!;
      promises[idx] = (async () => {
        for (let t = 0; t < ticks; t += 1) {
          await Promise.resolve();
        }
        return tasks[idx]!();
      })();
    }

    return Promise.allSettled(promises);
  }
}
