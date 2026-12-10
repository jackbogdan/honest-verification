/**
 * INTENTIONALLY BAD EXAMPLE (kept in examples/, outside tests/unit/).
 *
 * Run `npm run census:demo` to watch `scripts/test-census.mjs` catch and reject
 * this file regardless of its name. It commits three classic "test theater" sins:
 *   1. Mocks multiple modules instead of running the real system.
 *   2. Spins up a fake HTTP server / touches temp files inside a "unit" test.
 *   3. Imports an impure server module transitively.
 */
import fs from 'node:fs';
import os from 'node:os';
import { createJobServer } from '../src/server.ts';

declare const vi: {
  mock(moduleName: string, factory?: () => unknown): void;
  fn(): (...args: unknown[]) => unknown;
};

// Sin 1: Over-mocking modules so the test only proves its own mocks agree with each other.
vi.mock('../src/policy.ts', () => ({ canApprove: () => true }));
vi.mock('../src/lease-token.ts', () => ({ verifyLeaseToken: () => ({ jobId: 'x', workerId: 'w', epoch: 1 }) }));

// Sin 2: Excessive test doubles pretending to simulate real collaborators.
const doubles = [
  vi.fn(), vi.fn(), vi.fn(), vi.fn(),
  vi.fn(), vi.fn(), vi.fn(), vi.fn(),
  vi.fn(), vi.fn(), vi.fn(), vi.fn(),
];

// Sin 3: Reaching out to filesystem, host OS, and HTTP server inside a "unit" test.
export function demonstrateBadUnitTest() {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/fake-unit-`);
  const server = createJobServer();
  return { dir, server, doubles };
}
