# 05 — Known Edges & Tradeoffs

No verification architecture is free. Every choice in this stack solves one class of pain while introducing specific operational edges you must plan for upfront. Here is the unvarnished list of sharp edges encountered in real production deployments.

---

## 1. E2E Sharding, Timeouts, and Flakiness

**The edge:** Moving primary behavior verification to real E2E tests means real HTTP sockets, real persistence, and real browsers. At scale (50–300+ flows), E2E suites become vulnerable to:
- **Resource contention / OOM kills** when too many browser workers share an 8–16 GB runner.
- **Timing flakes** from async animations, slow cold boots, or port reuse.
- **Long tail shards** where one heavy flow takes 4 minutes while other shards finish in 20 seconds.

**Mitigations that work:**
- Shard flows explicitly (`FLOWS_PER_SHARD`, e.g. 6 flows per shard) and isolate heavy multi-node tests on their own shard with explicit memory floors.
- Distinguish **flake** (fails once, passes on single automatic retry -> record for quarantine, do not eject PR) from **deterministic failure** (fails twice -> eject) and **infra kill / OOM** (escalate to larger runner with `PARALLEL=1`).
- Never locate UI elements by CSS classes or inject test state via `page.evaluate`; use accessible roles, labels, text, and explicit `data-surface` hooks so UI refactors don't cause cascade flakes.

---

## 2. `AuditGaps` Model Drift & the Imperative-Shell Abstraction Gap

**The edge:** Conformance vectors ([`formal/vectors/job-lease.json`](../formal/vectors/job-lease.json)) bind the *production* transition function (`JobLeaseFormal.step`) to TypeScript, which eliminates silent drift on covered vectors. **However**, two subtler gaps remain:

1. **Vector coverage blind spots:** If you add a new `Action` variant or edge case in TypeScript that has *no* vector in `Conformance.lean`, the conformance runner won't fail until a vector exercises it (unless you also generate the `Action` union type from a single source).
2. **Abstraction gap in the HTTP/persistence wrapper (imperative shell):** `src/state-machine.ts` is pure, so Lean proves properties of `transition(state, action)`. Lean does **not** automatically verify that `src/server.ts` reads state *after* awaiting the HTTP body (preventing async TOCTOU snapshot races), persists atomically via temp+rename, enforces lease TTLs, drops in-memory caches cleanly across crashes, or fences late post-restart callbacks.

**How Tier 1.5 closes the imperative-shell gap:**
- **Deterministic Simulation ([`tests/sim/job-api.sim.test.ts`](../tests/sim/job-api.sim.test.ts))** drives the real HTTP server and real on-disk persistence through seeded concurrent rounds, virtual-clock advances, and mid-flight crash/restart cycles—catching wrapper bugs (stale post-restart writes, leaked caches, missing TTL checks, async TOCTOU races) that Lean proofs cannot observe.
- Keep the imperative shell (`src/server.ts`) razor-thin and pair Tier 1.5 simulation with Tier 1 E2E coverage on every HTTP route and status code.
- Generate finite enums (`JobStatus`, `Role`, `TransitionError`) from a single source (or exhaustively assert every enum member in conformance tests) so adding a new state in TS forces a Lean update immediately.
- Treat `AuditGaps.lean` strictly as a regression/counterexample museum—never rely on `AuditGaps` alone without proving theorems over the *same* `step` function that `Conformance.lean` exports.

---

## 3. Content-Based Test Census False Positives & Escapes

**The edge:** Static analysis without full whole-program type-guided abstract interpretation has two predictable edges:

1. **False positives (over-rejecting pure tests):**
   - Regex-based scanners can misclassify harmless method names (for example, `regex.exec(str)` looks like `child_process.exec()`, and a PRNG method named `fork()` looks like `child_process.fork()` if you don't guard against declarations or property access!).
   - A test importing a pure helper from a barrel file (`src/index.ts`) that also re-exports an impure module (`src/server.ts`) can get flagged transitively unless the census tracks *referenced* exports per AST node (e.g., using the TypeScript Compiler API as an upgrade over regexes). That is why [`tests/unit/lease-token.pbt.test.ts`](../tests/unit/lease-token.pbt.test.ts) imports directly from `../sim/lib/pbt.ts` rather than the `../sim/lib/index.ts` barrel.
2. **False negatives (sneaky escapes):**
   - Dynamic string-constructed `import(pkgName)` or `globalThis['fetch']` can evade naive regexes (so flag *any* non-literal dynamic `import(...)` and `eval` as impure!).
   - Helper files placed outside `tests/` can hide I/O or mocks if transitive walking stops too early.

**Mitigations:**
- Start with the zero-dependency script in [`scripts/test-census.mjs`](../scripts/test-census.mjs), and upgrade transitive effect tracking to the TypeScript Compiler API (`ts.createSourceFile`) once your monorepo grows past ~50 packages.
- Always pair the census with a human-reviewed `test-census-exceptions.json` (validating PR review URL + non-bot approver) so genuine false positives or OS-fault tests have a clean escape hatch without weakening the rule.

---

## 4. Unreached-File Whole-Directory Shard Stalls

**The edge:** In dependency-graph `verify` planners, when a PR edits a source file that no unit test imports directly (e.g., a CLI entry point inside a large package), naive fallback logic falls back to running the **entire package test directory** (`packages/core-runner`, 100+ files) as a single unsharded argument. On an 8 GB / 2-worker runner, that single unsharded directory can stall for 15–30 minutes while parallel shards sit idle.

**Mitigations:**
- Always expand directory targets into explicit sorted file lists *before* sharding, so shard splitting works uniformly regardless of whether targets came from direct import matching or package fallback.
- Cap maximum files per shard (`UNIT_FILES_PER_SHARD = 6`, `ARCH_FILES_PER_SHARD = 12`) and enforce per-gate timeouts that distinguish slow tests from OOM kills.

---

## 5. Cold Lean Install Latency & Image Size

**The edge:** Even without Mathlib, installing `elan` + `leanprover/lean4:v4.36.0` downloads ~1 GB compressed (~3 GiB unpacked on disk). Doing a cold install on every ephemeral CI runner or agent sandbox wastes 60–120 seconds and gigabytes of bandwidth.

**Mitigations:**
- **Cache `~/.elan` and `formal/.lake`** in GitHub Actions keyed on `formal/lean-toolchain` and `formal/**/*.lean` (see [`.github/workflows/formal-verify.yml`](../.github/workflows/formal-verify.yml)).
- **Pre-bake Lean 4 into sandbox/runner base images** (~3 GiB stdlib-only fits comfortably in standard container images; compare that to 15–20 GiB with Mathlib!).
- **Never require Lean locally for day-to-day TS edits:** Because `formal/vectors/job-lease.json` is checked in, 95% of developers and agents get instant drift detection via Node-only `npm run test:conformance` in ~200 ms, while only PRs editing `formal/` or bound TS files invoke the cached Lean CI job.

---

## 6. Migrating a Legacy Mock-Heavy Codebase

**The edge:** Turning on a strict content-based test census on a 3-year-old repo with 600 mocked unit tests will immediately fail CI on all 600 files, tempting the team to revert the census the same afternoon.

**Mitigations:**
- **Freeze, don't rewrite on Day 1:** Snapshot existing tests into a shrink-only `test-census-frozen.json` baseline. Enforce strict content rules on every **new** and **renamed** test starting immediately.
- **Burn down opportunistically:** Whenever a legacy mocked unit test breaks during a refactor, replace it with a real Tier 1 E2E scenario or Tier 1.5 simulation and delete the mocked test (`test-census --update` permanently shrinks the baseline).
- **Never grandfather new exceptions silently:** Any new exception must pass human maintainer review with a verified PR comment link.

---

## 7. Deterministic Simulation Tradeoffs (Tier 1.5)

**The edge:** Lightweight deterministic simulation closes the imperative-shell gap at near-zero dependency cost, but it is **not** a silver bullet:

1. **Sampling vs. universal proof:** Running 8–20 seeded traces finds realistic bugs quickly, especially with good action weights and concurrent rounds, but a green simulation run never proves the absence of a rare 12-step corner case across all possible states. Keep **Tier 2 Lean 4** for universal protocol invariants and use **Tier 1.5** for real-I/O wrapper, persistence, concurrency, and restart properties.
2. **Boundary discipline is required:** Real HTTP sockets and OS schedulers are not bit-exact under a pure-JS harness—only your seeded choice tape, virtual clock, and concurrent round dispatch are deterministic. If production code secretly reads `Date.now()`, `Math.random()`, or shares module-level mutable singletons across server instances, replay fidelity degrades. Inject `now`, `nextId`, and isolated `dataDir` instances cleanly at the server constructor boundary.
3. **Keeping simulations fast in PR CI:** Booting real HTTP servers and writing real temp files on every shrink candidate adds up quickly if you run hundreds of shrink attempts or multiple redundant HTTP reads per step. Share one state snapshot per invariant sweep, close keep-alive sockets explicitly (`server.closeAllConnections()`) on crash teardown, bound `maxShrinkAttempts`, and keep each PR simulation file around **1–3 seconds** (pushing wider 500-seed sweeps to nightly CI).
4. **Action-weight blind spots:** If your action weights spend the first 10 steps on no-ops (e.g., claiming when no jobs exist) or rarely trigger restarts before callbacks, a simulation can pass 100 seeds without ever exercising deep failure paths. **Mandatory planted-bug checks (`verifyCatchesBug`)** catch weak action weights immediately—if the suite cannot catch a planted bug and shrink it to <= 5 steps, fix the action distribution before trusting green runs.
