# 06 — Incremental Adoption Playbook (Week 1 to Month 3)

You do **not** need to rewrite your test suite, learn Mathlib, or build a custom merge queue on Day 1. This architecture was designed to be adopted **in vertical slices** where each week delivers immediate bug-catching value.

---

## Week 1 — Stop the Bleeding (Content-Based Test Census + First Real E2E + Pure `forAll` PBT)

**Goal:** Prevent new mock-heavy unit tests from entering the repo, establish a fast zero-mock Tier 1 E2E harness, and upgrade pure residual unit tests with shrinking PBT.

1. **Stand up a zero-mock E2E harness** that boots your real HTTP API server on an ephemeral port (`0`) against a real local database or temp data directory (cleaned up in `finally`). Write 3–5 end-to-end scenarios covering your highest-traffic user journeys.
2. **Add a content-based test census** (start by copying [`scripts/test-census.mjs`](../scripts/test-census.mjs)).
   - If you have an existing unit test suite, freeze current files into a shrink-only `test-census-frozen.json` list so existing tests keep passing while **every new test** is judged strictly by content.
3. **Copy `tests/sim/lib/tape.ts` + `pbt.ts` for pure Tier 3 algorithms:** Add shrinking `forAll` property tests (plus one `verifyPropertyCatchesBug` per suite) for your highest-risk pure parsers, codecs, and signing/crypto helpers—passing the census with zero exceptions.
4. **Wire the census as its own blocking CI job** (`pr-verify.yml`) so an unrelated lint failure never skips it.
5. **Update team & AI agent instructions (`CONTRIBUTING.md` / `AGENTS.md`):** State explicitly that product behavior belongs in E2E/simulation scenarios, unit tests are restricted to pure residual domains, and filename suffixes confer zero exemption.

**Success signal at end of Week 1:** Zero new mocked unit tests merge; every new endpoint ships with a real zero-mock API scenario; core crypto/parsing functions have shrinking property coverage.

---

## Weeks 2–4 — First Mechanically-Bound Lean 4 Suite + Tier 1.5 Imperative-Shell Simulation

**Goal:** Formalize your single highest-blast-radius state machine or authorization guard, prove the end-to-end Lean binding loop, and close its imperative-shell gap with deterministic simulation.

1. **Pick ONE high-value target:** Good first candidates are job/worker leases, billing/credit ledgers, auth/RBAC/tenant isolation, or deployment/queue state machines. Avoid CRUD or UI styling.
2. **Initialize `formal/` with pure Lean 4 stdlib (zero Mathlib):**
   - Pin `formal/lean-toolchain` (e.g., `leanprover/lean4:v4.36.0`).
   - Write `Model.lean` mirroring the exact production TypeScript/Go state and transition function.
   - Prove 5–10 core invariants in `Theorems.lean` (terminal isolation, monotonicity, auth bounds) **plus** at least 2–3 constructive reachability witnesses (Rule 4: non-vacuity).
   - Add `AuditGaps.lean` capturing 1–3 real historical bugs (or suspected races) with constructive counterexamples + a small bounded BFS sweep.
3. **Wire the Anti-Lie binding loop:**
   - Add `Conformance.lean` exporting deterministic JSON vectors to `formal/vectors/<name>.json`.
   - Add `formal/bindings.json` mapping the Lean library to the exact production source files.
   - Write the zero-mock conformance test (`tests/conformance/*.test.ts`) replaying every vector against the real production functions.
   - Copy [`scripts/lean-check.mjs`](../scripts/lean-check.mjs) and [`.github/workflows/formal-verify.yml`](../.github/workflows/formal-verify.yml) with `elan` + `.lake` caching and path filters including `boundSources`.
4. **Add your first Tier 1.5 deterministic simulation (`tests/sim/<subsystem>.sim.test.ts`):**
   - Copy [`tests/sim/lib/`](../tests/sim/lib/) (`clock.ts`, `faults.ts`, `runner.ts`) alongside `tape.ts`/`pbt.ts`.
   - Drive the **real server + real disk/SQLite store** around that exact subsystem through concurrent rounds, virtual-clock TTL expiries, mid-flight crash/restarts, and stale post-restart callbacks—zero mocks.
   - Add `verifyCatchesBug` checks for >= 2 realistic imperative-shell bugs (e.g., leaked cache across restart, missing TTL fence, stale callback clobber) shrinking to <= 5 steps with `SIM_REPLAY`.
5. **Run the mutation smoke test:** Deliberately break a guard in production code and confirm `npm run test:conformance` fails locally without Lean installed, and break persistence/TTL wiring in the server and confirm `npm run test:sim` catches and shrinks it in ~1–2 seconds. Revert both mutations.

**Success signal at end of Month 1:** You have a ~200 ms Lean build, 0 `sorry`, 100% kernel-clean `#print axioms`, mechanical drift protection, and a ~2-second real-I/O deterministic simulation closing the imperative-shell gap on your most critical subsystem.

---

## Month 2 — Targeted `verify` & Footprint-Scoped E2E

**Goal:** Keep PR feedback under 3–5 minutes even as your Tier 1 E2E and Tier 1.5 simulation suites grow.

1. **Introduce `scripts/verify.mjs`** as the single entry point for both local development and PR CI:
   - Reads `formal/bindings.json` to trigger conformance + simulation + Lean gates automatically on bound source edits.
   - Routes server/persistence edits to `sim` + `e2e`, and `tests/sim/**` edits to `census` + `sim`.
   - Fails closed if an executable file matches zero checks.
2. **Add E2E flow sharding & coverage footprints:**
   - During nightly runs, collect V8/Istanbul file-level execution footprints per E2E flow (`footprints.json`).
   - On PRs, intersect changed files with `footprints.json` to run only impacted E2E flows (plus a 1–2 flow fast smoke set), sharded across parallel workers.
3. **Add `.github/workflows/nightly-sweep.yml`:**
   - Runs every gate (`--all`), clean Lean build (`--clean`), wider simulation seed sweeps, full E2E matrix, and refreshes `footprints.json`.

**Success signal at end of Month 2:** PR CI runs in minutes while nightly catches cross-cutting regressions and deep multi-seed simulation bugs; no PR can silently bypass checks via `paths:` skips.

---

## Month 3 — Speculative Merge Queue & Legacy Burn-Down

**Goal:** Scale merge throughput cleanly for multi-engineer / multi-agent teams while shrinking legacy technical debt.

1. **Route merges through a merge queue** (GitHub Merge Queue, Mergify, or a lightweight self-hosted adaptive batch driver):
   - Always re-plan `verify` on the freshly merged candidate tree (`origin/main + PR heads`).
   - Enforce `--match-head-commit` and treat any skipped/missing gate as failure.
   - Enable adaptive batching (e.g., batch size 4–8) with prefix-preserving bisection and a single-retry flake filter.
   - Carve out an **incident fast lane** that preempts ordinary batches for broken-`main` / production fixes.
2. **Expand Tier 1.5 + Tier 2 coverage to 3–5 core subsystems** (e.g., durable crash ledgers, distributed failover/sync fences, plugin capability chains, auth/pairing protocols) inside the same multi-target `formal/lakefile.toml` workspace and `tests/sim/` suite.
3. **Burn down `test-census-frozen.json`:** Whenever a legacy mocked test breaks, delete it, replace it with a real Tier 1 E2E flow or Tier 1.5 simulation, and ratchet the baseline down.

**Success signal at end of Month 3:** High merge velocity, near-zero broken-`main` incidents, zero mock theater in new code, formal guarantees locked to production reality, and real-I/O imperative shells continuously stress-tested across restarts and races.
