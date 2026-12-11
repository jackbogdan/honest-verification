# 01 — The 4-Layer Verification Model

The classic "testing pyramid" (70% mocked unit tests, 20% integration, 10% E2E) was designed for an era when booting a local server took minutes, browsers were brittle, and humans wrote tests slowly by hand.

In modern TypeScript/Node stacks—and especially in AI-assisted codebases where coding agents can generate 500 lines of mocked unit tests in ten seconds—that pyramid inverts its own incentives:

- **Mocked unit tests optimize for green checkmarks, not correctness.** When a test mocks the database, the HTTP layer, and the policy guard, a green run only proves the mocks match the author's assumptions on the day the test was written.
- **Refactors break mocked tests while letting real regressions pass.** Tight coupling to internal call sequences creates maintenance drag without catching wiring bugs, serialization mismatches, or protocol races.

Honest Verification replaces the mock-heavy middle with four sharp, non-overlapping layers.

---

## Tier 1 — Real End-to-End (Primary Product Behavior)

**Rule:** Anything a person or API client can reach is tested end-to-end against the real process—real HTTP routes, real serialization, real storage, real UI—with **zero mocks**.

- **API scenarios** boot the actual HTTP server on an ephemeral port (`0`), make real requests (`fetch`), and assert externally observable state transitions and error codes. See [`tests/e2e/job-api.e2e.test.ts`](../tests/e2e/job-api.e2e.test.ts).
- **UI flows** drive a real browser against a running app instance and locate elements strictly by accessible role, label, text, or explicit surface attributes (`data-surface`)—never brittle CSS classes or `page.evaluate` internals.
- **Why E2E-first?** Because most product defects live at boundaries: route parsing, auth middleware ordering, JSON schema coercion, database constraints, stale UI state, and cross-component wiring. Real E2E tests exercise the whole stack at once and survive internal refactors untouched.

---

## Tier 1.5 — Deterministic Simulation (The Imperative Shell)

**Rule:** Real E2E tests cover scripted user journeys, and Lean 4 proves properties of pure transition functions—but **between them sits the imperative shell**: HTTP handlers, async `await` boundaries, atomic file/DB persistence, timers/TTLs, process crashes, and late post-restart callbacks.

Tier 1.5 drives the **real server and real persistence** (zero mocks!) under a lightweight, zero-dependency deterministic harness ([`tests/sim/lib/`](../tests/sim/lib/)):

- **Seeded action sequences & concurrent rounds:** `SplitMix64` + `TapeChooser` fire randomized valid and invalid HTTP operations, concurrent batches (`Promise.allSettled`), virtual-clock advances, and mid-flight server crash/restart cycles against a real temp directory on disk.
- **Automatic shrinking & exact replay:** When an invariant fails, ddmin + concurrent-round + parameter delta-shrinking minimizes the trace to <= 5 steps and prints a compact `SIM_REPLAY=sim1_...` token that reproduces the failure on any machine.
- **Mandatory planted-bug validation (`verifyCatchesBug`):** Every simulation suite proves its own teeth by catching realistic planted imperative-shell bugs (stale post-restart writes, leaked cross-restart caches, missing TTL fences), shrinking each to <= 5 steps, and replaying identically.

See [`tests/sim/job-api.sim.test.ts`](../tests/sim/job-api.sim.test.ts) and [07 — Deterministic Simulation & Shrinking PBT](07-deterministic-simulation.md).

---

## Tier 2 — Mechanically-Bound Pure Lean 4 (High-Consequence Invariants)

**Rule:** When a bug depends on **all possible interleavings** (not just sampled runs or scripted paths), sampling and E2E are necessary but insufficient. You cannot enumerate every ordering of retries, crashes, lease reclaims, concurrent cancellations, and role combinations by hand.

Instead, model the small, critical state machine or protocol in **pure Lean 4 (stdlib only, zero Mathlib)**:

1. **Universal safety invariants** (`theorem ... : ∀ s a s', ...`): Proven once by the Lean kernel for *every* possible state and action sequence—not 50 random samples.
2. **Dual-model counterexamples & bounded BFS (`AuditGaps.lean`)**: Model suspected or historical bugs alongside the fixed transition function and run bounded breadth-first search to confirm 0 violations on the safe model and constructive counterexamples on every buggy variant.
3. **Mechanical binding**: Export deterministic JSON conformance vectors directly from Lean and replay them against the real production TypeScript code with zero mocks. See [02 — The 5 Anti-Lie Lean Rules](02-anti-lie-lean.md).

In this repository, [`formal/JobLeaseFormal/`](../formal/JobLeaseFormal/) proves 24 theorems across lease fencing, terminal isolation, four-eyes approval separation, and reachability—building in **~200 ms** on warm cache with zero external Lean packages.

---

## Tier 3 — Minimal Census-Enforced Pure Unit + Shrinking PBT (~1% Residual)

**Rule:** Unit tests remain strictly for **pure, effect-free logic** where exhaustive input/edge-case and randomized property testing is valuable and no external system is involved:

- **Cryptography & signing** (e.g., [`tests/unit/lease-token.test.ts`](../tests/unit/lease-token.test.ts) and [`tests/unit/lease-token.pbt.test.ts`](../tests/unit/lease-token.pbt.test.ts) testing HMAC-SHA256 round-trips, constant-time comparison, tamper rejection, and epoch monotonicity with pure `forAll` shrinking PBT)
- **Parsing, lexing, and encoding** (frontmatter, JSONL, URL/path normalization, redaction)
- **Wire formats & protocol framing** (SSE frames, JSON-RPC parsers, binary codecs)
- **Data integrity algorithms** (three-way merge, CAS revisions, checksums, schema migrations)
- **Pure algorithms** (semver, cron/rrule expansion, backoff/rate-limit math, ranking)

Everything else is rejected by the **content-based test census** ([`scripts/test-census.mjs`](../scripts/test-census.mjs)), which forbids filesystem writes, sockets, spawned processes, browser globals, and mock-heavy setups in `tests/unit/`, and forbids **all** mocks/test doubles in `tests/sim/`.

---

## Change-Type Decision Matrix

Use this matrix on every PR to decide where verification belongs:

| What Changed | Tier 1 (Real E2E) | Tier 1.5 (Deterministic Sim) | Tier 2 (Lean 4 + Vectors) | Tier 3 (Pure Unit / `forAll` PBT) |
| --- | --- | --- | --- | --- |
| New HTTP endpoint or UI workflow | **Required** | Only if stateful/persistent/concurrent | Only if critical state/auth invariant | No |
| Stateful server handler, persistence, crash/restart, TTLs, async races | **Required** (happy + repro) | **Required** (real I/O + crash/restart + `verifyCatchesBug`) | Only for pure core protocol | No |
| Core state machine lifecycle / lease / lock / retry protocol | **Required** (happy + race repro) | **Required** (validates real wrapper around core) | **Required** (inductive proof + conformance vectors) | No (conformance vectors cover it) |
| Authorization / tenant isolation / approval guard | **Required** (403/401 E2E assertions) | Recommended (checks across races & restarts) | **Required** (non-interference / role proof) | No |
| Crypto, HMAC, token parsing, codec, pure parser | Covered transitively by E2E | Covered transitively if wired to server | Optional (protocol properties only) | **Required** (zero mocks, `forAll` PBT, passes census) |
| Refactoring internal helper classes (same external behavior) | Existing E2E passes unchanged | Existing sim passes unchanged | Existing conformance passes unchanged | Keep/update only if pure residual |
| Copy, styling, layout tweak | Visual / browser flow if interactive | **Never** | **Never** | **Never** |
| Third-party API connector | Contract fixture with injected `fetch` (explicit exception) | Boundary transport faults only (no mocked core) | **Never** | Only pure request/response mapping |

---

## When NOT to Use Lean 4

Formal verification is a scalpel, not a hammer. **Do not** write Lean 4 models for:

1. **CRUD endpoints and straightforward validation.** A 15-line E2E scenario tests the real router, validation, and database better than a formal model ever could.
2. **UI layout, styling, animations, or visual polish.** Use real browser flows and visual checks. (Exception: complex async UI state machines like single-owner scroll/anchor arbitration can genuinely benefit from Lean!)
3. **Imperative wiring, filesystem atomicity, and restart durability.** Lean models pure transition math; use **Tier 1.5 Deterministic Simulation** against the real HTTP server and real disk store to verify persistence, TTLs, and async races.
4. **External SaaS API behavior.** Lean cannot prove what Stripe, GitHub, or an LLM provider will return next Tuesday. Keep external integration boundaries thin and verified via contract fixtures.
5. **Floating-point heuristics, ML ranking, or fuzzy scoring.** Pure Lean stdlib shines on discrete state machines, finite lattices, authorization matrices, and inductive protocols—not numerical optimization.
6. **Exploratory prototypes that will be thrown away tomorrow.** Stabilize the core state transitions first; formalize once the state machine carries real blast radius (data loss, privilege escalation, deadlocks, split-brain writes).
