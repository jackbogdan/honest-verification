# 03 — Content-Based Test Census

## Why Filename-Based Test Policies Always Fail

Suppose you write a clear rule in `CONTRIBUTING.md` or `AGENTS.md`:

> *"Do not write mocked unit tests for product behavior. Put unit tests only under `*.protocol.test.ts` or `*.pure.test.ts`, and write E2E tests for everything else."*

Within two weeks—especially with AI coding agents working autonomously across dozens of PRs—the policy collapses in predictable ways:

1. **Suffix gaming:** An agent writes a 300-line mocked HTTP handler test, notices the linter rejects `jobs-handler.test.ts`, and renames it to `jobs-handler.protocol.test.ts`, `jobs-handler.contract.test.ts`, or `jobs-handler.sim.test.ts`. A filename rule waves it straight through.
2. **Helper hiding:** The test file itself looks clean, while importing `tests/helpers/fake-server.ts` which mocks six modules and spins up temp directories.
3. **Transitive impurity:** The test calls `transitionAndPersist()` which silently imports `node:fs` or `node:http` two hops deeper in `src/`.
4. **Baseline creep:** Someone adds a "temporary" escape hatch to a JSON allowlist, and new PRs keep copying entries into it.

The lesson is simple: **tests must be judged by what they actually do, never by what they are named.**

---

## How the Content-Based Census Works

[`scripts/test-census.mjs`](../scripts/test-census.mjs) statically inspects every Tier 3 unit test (`tests/unit/**/*.test.ts`) and every Tier 1.5 simulation test (`tests/sim/**/*.sim.test.ts`), applying distinct content rules for each tier.

### Tier 3 Pure Unit & PBT Rules (`auditUnitTestFile`)

#### 1. Zero Impure Runtime Effects (Direct *and* Transitive)
After stripping comments and type-only imports (`import type ...`), the census inspects both the test file and every local module it imports transitively (`src/...`, local helpers):

- **Filesystem:** `node:fs`, `fs/promises`, `mkdtemp`, `tmpdir`, `writeFile`, `rm`, `unlink`, etc.
- **Processes:** `node:child_process`, `worker_threads`, `spawn`, `execFile`, `fork`
- **Network / Sockets:** `node:http`, `node:https`, `node:net`, `createServer`, `.listen(`, `fetch(`, `WebSocket`
- **Host / Process State:** `node:os`, `process.env`, `process.exit`, `process.chdir`
- **Databases & Browsers:** `node:sqlite`, `better-sqlite3`, `playwright`, `jsdom`, `happy-dom`, `@testing-library/*`

Pure standard modules like `node:crypto`, `node:path`, `node:url`, `node:test`, and `node:assert/strict` remain allowed, as does our pure zero-I/O property testing module [`tests/sim/lib/pbt.ts`](../tests/sim/lib/pbt.ts) (which imports only pure [`tests/sim/lib/tape.ts`](../tests/sim/lib/tape.ts)). Both [`tests/unit/lease-token.test.ts`](../tests/unit/lease-token.test.ts) and [`tests/unit/lease-token.pbt.test.ts`](../tests/unit/lease-token.pbt.test.ts) pass with `mocks=0, doubles=0` and zero exceptions.

#### 2. Strict Mock & Test-Double Budgets
- **Module mocks (`vi.mock`, `jest.mock`, `mock.module`):** at most **1**.
- **Test doubles (`vi.fn`, `vi.spyOn`, `mock.fn`, `jest.fn`, `sinon.stub`):** at most **11** (fewer than 12).

Why allow 1 mock / <12 doubles instead of 0? Because occasionally a pure unit test legitimately injects a deterministic clock or a single fake transport for a pure retry algorithm. Allowing at most 1 module mock and <12 doubles kills mock-heavy integration theater while avoiding petty friction on genuine pure code.

#### 3. Zero Exemption for Filenames
Suffixes like `.protocol.test.ts`, `.contract.test.ts`, or `.faults.test.ts` grant **zero** exemption. The census explicitly warns when it sees one so contributors know naming tricks do not work.

---

### Tier 1.5 Simulation Anti-Mock Rules (`classifySimulationTest`)

Once you introduce `tests/sim/*.sim.test.ts`—which intentionally exercises real HTTP servers, real temp-dir persistence, and process restarts—a new loophole would open if `tests/sim/` were unguarded: contributors or agents could move mocked integration tests out of `tests/unit/` into `tests/sim/` just to escape the pure-unit I/O check!

`classifySimulationTest` closes that loophole completely. A file under `tests/sim/` (or named `*.sim.test.*`) is admitted **only** when all three rules hold:

1. **Zero module mocks (`mocks === 0`), direct and transitive:** Simulation tests must run the real production code, never `vi.mock`, `jest.mock`, or `mock.module`—even hidden inside local helper files.
2. **Zero test doubles (`doubles === 0`), direct and transitive:** No `vi.fn`, `vi.spyOn`, `mock.fn`, `jest.fn`, or `sinon.stub` pretending to be real collaborators.
3. **Real simulation harness + planted-bug proof:** The file must drive `defineSim`/`runSim` **and** include mandatory planted-bug validation (`verifyCatchesBug`) so plain unit tests cannot masquerade as simulations.

---

## Seeing It in Action

Run the bundled demonstration against both [`examples/bad-mocked-unit.test.ts`](../examples/bad-mocked-unit.test.ts) and [`examples/bad-mocked.sim.test.ts`](../examples/bad-mocked.sim.test.ts):

```bash
npm run census:demo
```

Output:

```text
Test census: checked 2 file(s) (1 unit, 1 simulation).
  [REJECT] [unit] examples/bad-mocked-unit.test.ts (mocks=2, doubles=12)
         - mocks 2 modules (max allowed: 1)
         - creates 12 test doubles (max allowed: 11)
         - writes files or temp directories
         - touches filesystem (imports 'node:fs')
         - reads host machine (imports 'node:os')
         - writes files or temp directories (transitively via src/server.ts)
         - opens servers or sockets (transitively via src/server.ts)
         - reads or mutates process environment (transitively via src/server.ts)
         - touches filesystem (imports 'node:fs' via src/server.ts)
         - uses network or sockets (imports 'node:http' via src/server.ts)
  [REJECT] [sim] examples/bad-mocked.sim.test.ts (mocks=1, doubles=1)
         - mocks 1 module(s) (simulation max allowed: 0)
         - creates 1 test double(s) (simulation max allowed: 0)
         - does not drive the simulation harness (missing defineSim/runSim call)
         - missing mandatory planted-bug check (expected verifyCatchesBug call)
```

Notice two things:
- On the unit test, the census followed `import { createJobServer } from '../src/server.ts'` and flagged the transitive filesystem, HTTP server, and `process.env` effects automatically.
- On the disguised simulation test, even a single mock or missing `verifyCatchesBug` call gets rejected outright.

---

## Scaling the Census to a Legacy Codebase (The Shrinking Ratchet)

In a greenfield repo, every unit and simulation test starts clean. In a real 500-test legacy repo, you cannot delete 300 mocked unit tests on Day 1. Use a **two-file ratchet**:

1. **`test-census-frozen.json` (Shrink-Only Grandfathered Baseline):** Snapshot existing legacy unit tests on adoption day. CI enforces that this list **can only shrink**—if a legacy test is deleted or migrated to E2E/simulation, `--update` removes it permanently. Any **new** or **renamed** test file is judged strictly by content with zero grandfathering.
2. **`test-census-exceptions.json` (Human-Approved Escape Hatch):** Rarely, a test genuinely cannot be reached by E2E or simulation (e.g., simulating a kernel `ENOSPC` disk-full error or a third-party OAuth wire contract). Allow an explicit exception entry **only** when it includes:
   - `route`: why it needs an exception (`unreachable` | `real I/O` | `contract`)
   - `why`: >= 40-character explanation of the exact path no E2E or simulation test can reach
   - `approved_by`: GitHub username of a human maintainer (regex-rejecting bot/agent accounts)
   - `approved_in`: link to the specific PR review comment where that human approved it (verified by the merge-queue script via the GitHub API)

This makes the policy **both strict and humane**: agents cannot silently invent exceptions, while engineers always have a documented, auditable escape hatch for genuinely unreachable fault paths.
