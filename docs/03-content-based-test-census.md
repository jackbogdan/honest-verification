# 03 — Content-Based Test Census

## Why Filename-Based Test Policies Always Fail

Suppose you write a clear rule in `CONTRIBUTING.md` or `AGENTS.md`:

> *"Do not write mocked unit tests for product behavior. Put unit tests only under `*.protocol.test.ts` or `*.pure.test.ts`, and write E2E tests for everything else."*

Within two weeks—especially with AI coding agents working autonomously across dozens of PRs—the policy collapses in predictable ways:

1. **Suffix gaming:** An agent writes a 300-line mocked HTTP handler test, notices the linter rejects `jobs-handler.test.ts`, and renames it to `jobs-handler.protocol.test.ts` or `jobs-handler.contract.test.ts`. The filename rule waves it straight through.
2. **Helper hiding:** The test file itself looks clean, while importing `tests/helpers/fake-server.ts` which mocks six modules and spins up temp directories.
3. **Transitive impurity:** The test calls `transitionAndPersist()` which silently imports `node:fs` or `node:http` two hops deeper in `src/`.
4. **Baseline creep:** Someone adds a "temporary" escape hatch to a JSON allowlist, and new PRs keep copying entries into it.

The lesson is simple: **tests must be judged by what they actually do, never by what they are named.**

---

## How the Content-Based Census Works

[`scripts/test-census.mjs`](../scripts/test-census.mjs) statically inspects every unit test file (default: `tests/unit/**/*.test.ts`) and enforces three hard invariants:

### 1. Zero Impure Runtime Effects (Direct *and* Transitive)
After stripping comments and type-only imports (`import type ...`), the census inspects both the test file and every local module it imports transitively (`src/...`, local helpers):

- **Filesystem:** `node:fs`, `fs/promises`, `mkdtemp`, `tmpdir`, `writeFile`, `rm`, `unlink`, etc.
- **Processes:** `node:child_process`, `worker_threads`, `spawn`, `execFile`, `fork`
- **Network / Sockets:** `node:http`, `node:https`, `node:net`, `createServer`, `.listen(`, `fetch(`, `WebSocket`
- **Host / Process State:** `node:os`, `process.env`, `process.exit`, `process.chdir`
- **Databases & Browsers:** `node:sqlite`, `better-sqlite3`, `playwright`, `jsdom`, `happy-dom`, `@testing-library/*`

Pure standard modules like `node:crypto`, `node:path`, `node:url`, `node:test`, and `node:assert/strict` remain allowed, so [`tests/unit/lease-token.test.ts`](../tests/unit/lease-token.test.ts) passes cleanly while testing real HMAC-SHA256 signing.

### 2. Strict Mock & Test-Double Budgets
- **Module mocks (`vi.mock`, `jest.mock`, `mock.module`):** at most **1**.
- **Test doubles (`vi.fn`, `vi.spyOn`, `mock.fn`, `jest.fn`, `sinon.stub`):** at most **11** (fewer than 12).

Why allow 1 mock / <12 doubles instead of 0? Because occasionally a pure unit test legitimately injects a deterministic clock or a single fake transport for a pure retry algorithm. Allowing at most 1 module mock and <12 doubles kills mock-heavy integration theater while avoiding petty friction on genuine pure code.

### 3. Zero Exemption for Filenames
Suffixes like `.protocol.test.ts`, `.contract.test.ts`, or `.faults.test.ts` grant **zero** exemption. The census even warns explicitly when it sees one so contributors know naming tricks do not work.

---

## Seeing It in Action

Run the bundled demonstration against [`examples/bad-mocked-unit.test.ts`](../examples/bad-mocked-unit.test.ts):

```bash
npm run census:demo
```

Output:

```text
Test census: checked 1 unit test file(s).
  [REJECT] examples/bad-mocked-unit.test.ts (mocks=2, doubles=12)
         - mocks 2 modules (max allowed: 1)
         - creates 12 test doubles (max allowed: 11)
         - writes files or temp directories
         - touches filesystem (imports 'node:fs')
         - reads host machine (imports 'node:os')
         - opens servers or sockets (transitively via src/server.ts)
         - reads or mutates process environment (transitively via src/server.ts)
         - uses network or sockets (imports 'node:http' via src/server.ts)
```

Notice how it didn't stop at the test file—it followed `import { createJobServer } from '../src/server.ts'` and flagged the transitive HTTP server and `process.env` reads automatically.

---

## Scaling the Census to a Legacy Codebase (The Shrinking Ratchet)

In a greenfield repo, every unit test starts clean. In a real 500-test legacy repo, you cannot delete 300 mocked unit tests on Day 1. Use a **two-file ratchet**:

1. **`test-census-frozen.json` (Shrink-Only Grandfathered Baseline):** Snapshot existing legacy unit tests on adoption day. CI enforces that this list **can only shrink**—if a legacy test is deleted or migrated to E2E, `--update` removes it permanently. Any **new** or **renamed** test file is judged strictly by content with zero grandfathering.
2. **`test-census-exceptions.json` (Human-Approved Escape Hatch):** Rarely, a test genuinely cannot be reached by E2E (e.g., simulating a kernel `ENOSPC` disk-full error or a third-party OAuth wire contract). Allow an explicit exception entry **only** when it includes:
   - `route`: why it needs an exception (`unreachable` | `real I/O` | `contract`)
   - `why`: >= 40-character explanation of the exact path no E2E test can reach
   - `approved_by`: GitHub username of a human maintainer (regex-rejecting bot/agent accounts)
   - `approved_in`: link to the specific PR review comment where that human approved it (verified by the merge-queue script via the GitHub API)

This makes the policy **both strict and humane**: agents cannot silently invent exceptions, while engineers always have a documented, auditable escape hatch for genuinely unreachable fault paths.
