/**
 * INTENTIONALLY BAD EXAMPLE (kept in examples/, outside tests/sim/).
 *
 * Run `npm run census:demo` to watch `scripts/test-census.mjs` reject a mocked
 * test trying to disguise itself as a Tier 1.5 deterministic simulation:
 *   1. Mocks the real HTTP server / state machine instead of driving real code.
 *   2. Creates test doubles (zero mocks/doubles are permitted in `tests/sim/`).
 *   3. Never drives `defineSim` / `runSim` or validates a planted bug via `verifyCatchesBug`.
 */
declare const vi: {
  mock(moduleName: string, factory?: () => unknown): void;
  fn(): (...args: unknown[]) => unknown;
};

// Sin 1: Mocking the production server inside a `.sim.test.ts` file defeats Tier 1.5.
vi.mock('../src/server.ts', () => ({ createJobServer: () => ({ listen: () => undefined }) }));

// Sin 2: Using spy/stub test doubles instead of real persistence and real HTTP.
const fakePersist = vi.fn();

// Sin 3: No `defineSim`, `runSim`, or `verifyCatchesBug` — just a disguised mocked unit test.
export function demonstrateBadMockedSimTest() {
  fakePersist('fake-write');
  return { ok: true };
}
