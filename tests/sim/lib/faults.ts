/**
 * Real-I/O crash/restart environment and client-boundary HTTP fault helpers
 * for Tier 1.5 deterministic simulations.
 *
 * Zero mocks: persistence lives in a real temp directory on disk, restarts
 * tear down and reboot real instances against those on-disk files, and stale
 * callbacks model real late post-restart completions.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type StopMode = 'graceful' | 'crash';

export interface StaleCallbackEntry {
  label: string;
  fromGeneration: number;
  run: () => Promise<void> | void;
}

export interface CrashableContext {
  readonly dataDir: string;
  readonly generation: number;
  scheduleStaleCallback(label: string, fn: () => Promise<void> | void): void;
}

export interface CrashableEnvOptions<TInstance> {
  prefix?: string;
  start: (ctx: CrashableContext) => Promise<TInstance>;
  stop: (instance: TInstance, mode: StopMode) => Promise<void>;
}

export interface CrashableEnv<TInstance> {
  readonly dataDir: string;
  generation(): number;
  start(): Promise<TInstance>;
  current(): TInstance;
  crashAndRestart(): Promise<TInstance>;
  scheduleStaleCallback(label: string, fn: () => Promise<void> | void): void;
  deliverStaleCallback(index?: number, onlyEarlierGenerations?: boolean): Promise<{ label: string; fromGeneration: number } | null>;
  pendingStaleCount(onlyEarlierGenerations?: boolean): number;
  readDiskJson<T = unknown>(relativePath: string): T | null;
  writeDiskJsonAtomic(relativePath: string, value: unknown): void;
  listDiskFiles(): string[];
  dispose(): Promise<void>;
}

export function createCrashableEnv<TInstance>(
  options: CrashableEnvOptions<TInstance>,
): CrashableEnv<TInstance> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix ?? 'honest-sim-'));
  let active: TInstance | null = null;
  let generation = 0;
  let disposed = false;
  const staleCallbacks: StaleCallbackEntry[] = [];

  const scheduleStaleCallback = (label: string, fn: () => Promise<void> | void): void => {
    staleCallbacks.push({ label, fromGeneration: generation, run: fn });
  };

  const makeContext = (): CrashableContext => ({
    dataDir,
    generation,
    scheduleStaleCallback,
  });

  return {
    dataDir,

    generation(): number {
      return generation;
    },

    async start(): Promise<TInstance> {
      if (disposed) {
        throw new Error('CrashableEnv has already been disposed');
      }
      if (active !== null) return active;
      generation += 1;
      active = await options.start(makeContext());
      return active;
    },

    current(): TInstance {
      if (active === null) {
        throw new Error('CrashableEnv is not running; call start() first');
      }
      return active;
    },

    async crashAndRestart(): Promise<TInstance> {
      if (disposed) {
        throw new Error('CrashableEnv has already been disposed');
      }
      if (active !== null) {
        const prev = active;
        active = null;
        await options.stop(prev, 'crash');
      }
      generation += 1;
      active = await options.start(makeContext());
      return active;
    },

    scheduleStaleCallback,

    async deliverStaleCallback(
      index = 0,
      onlyEarlierGenerations = true,
    ): Promise<{ label: string; fromGeneration: number } | null> {
      const eligibleIndices: number[] = [];
      for (let i = 0; i < staleCallbacks.length; i += 1) {
        if (!onlyEarlierGenerations || staleCallbacks[i]!.fromGeneration < generation) {
          eligibleIndices.push(i);
        }
      }
      if (eligibleIndices.length === 0) return null;
      const pickPos = Math.max(0, Math.min(eligibleIndices.length - 1, Math.trunc(index)));
      const targetIdx = eligibleIndices[pickPos]!;
      const [entry] = staleCallbacks.splice(targetIdx, 1);
      if (!entry) return null;
      await entry.run();
      return { label: entry.label, fromGeneration: entry.fromGeneration };
    },

    pendingStaleCount(onlyEarlierGenerations = true): number {
      if (!onlyEarlierGenerations) return staleCallbacks.length;
      let count = 0;
      for (const entry of staleCallbacks) {
        if (entry.fromGeneration < generation) count += 1;
      }
      return count;
    },

    readDiskJson<T = unknown>(relativePath: string): T | null {
      const fullPath = path.join(dataDir, relativePath);
      if (!fs.existsSync(fullPath)) return null;
      const raw = fs.readFileSync(fullPath, 'utf8');
      return JSON.parse(raw) as T;
    },

    writeDiskJsonAtomic(relativePath: string, value: unknown): void {
      const fullPath = path.join(dataDir, relativePath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      const tmpPath = `${fullPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf8');
      fs.renameSync(tmpPath, fullPath);
    },

    listDiskFiles(): string[] {
      if (!fs.existsSync(dataDir)) return [];
      return fs.readdirSync(dataDir).sort();
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      staleCallbacks.length = 0;
      if (active !== null) {
        const prev = active;
        active = null;
        try {
          await options.stop(prev, 'graceful');
        } catch {
          // Best-effort cleanup during teardown
        }
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal client-boundary HTTP fault helper (wraps real `fetch`, zero server mocks)
// ---------------------------------------------------------------------------

export type HttpBoundaryFault = 'none' | 'drop_before_send' | 'reset_after_commit';

export class BoundaryTransportError extends Error {
  readonly fault: Exclude<HttpBoundaryFault, 'none'>;
  readonly committedOnServer: boolean;

  constructor(fault: Exclude<HttpBoundaryFault, 'none'>, url: string) {
    super(
      fault === 'reset_after_commit'
        ? `Simulated TCP reset after server commit for ${url}`
        : `Simulated transport drop before send for ${url}`,
    );
    this.name = 'BoundaryTransportError';
    this.fault = fault;
    this.committedOnServer = fault === 'reset_after_commit';
  }
}

export function createBoundaryFaultFetcher(
  chooseFault: (url: string, init?: RequestInit) => HttpBoundaryFault,
): (url: string, init?: RequestInit) => Promise<Response> {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const fault = chooseFault(url, init);
    if (fault === 'drop_before_send') {
      throw new BoundaryTransportError('drop_before_send', url);
    }
    const response = await fetch(url, init);
    if (fault === 'reset_after_commit') {
      // Drain body so the underlying socket stays clean, then throw an ambiguous transport error.
      await response.arrayBuffer().catch(() => undefined);
      throw new BoundaryTransportError('reset_after_commit', url);
    }
    return response;
  };
}
