# 01 — The 3-Tier Verification Pyramid

The classic "testing pyramid" (70% mocked unit tests, 20% integration, 10% E2E) was designed for an era when booting a local server took minutes, browsers were brittle, and humans wrote tests slowly by hand.

In modern TypeScript/Node stacks—and especially in AI-assisted codebases where coding agents can generate 500 lines of mocked unit tests in ten seconds—that pyramid inverts its own incentives:

- **Mocked unit tests optimize for green checkmarks, not correctness.** When a test mocks the database, the HTTP layer, and the policy guard, a green run only proves the mocks match the author's assumptions on the day the test was written.
- **Refactors break mocked tests while letting real regressions pass.** Tight coupling to internal call sequences creates maintenance drag without catching wiring bugs, serialization mismatches, or protocol races.

Honest Verification replaces the mock-heavy middle with three sharp, non-overlapping tiers.

---

## Tier 1 — Real End-to-End (~99% of Product Behavior)

**Rule:** Anything a person or API client can reach is tested end-to-end against the real process—real HTTP routes, real serialization, real storage, real UI—with **zero mocks**.

- **API scenarios** boot the actual HTTP server on an ephemeral port (`0`), make real requests (`fetch`), and assert externally observable state transitions and error codes. See [`tests/e2e/job-api.e2e.test.ts`](../tests/e2e/job-api.e2e.test.ts).
- **UI flows** drive a real browser against a running app instance and locate elements strictly by accessible role, label, text, or explicit surface attributes (`data-surface`)—never brittle CSS classes or `page.evaluate` internals.
- **Why ~99%?** Because almost all product defects live at boundaries: route parsing, auth middleware ordering, JSON schema coercion, database constraints, stale UI state, and cross-component wiring. Real E2E tests exercise the whole stack at once and survive internal refactors untouched.

---

## Tier 2 — Mechanically-Bound Pure Lean 4 (High-Consequence Invariants)

**Rule:** When a bug depends on **all possible interleavings** (not just one scripted happy path), E2E alone is necessary but insufficient. You cannot write enough E2E tests to cover every ordering of retries, crashes, lease reclaims, concurrent cancellations, and role combinations.

Instead, model the small, critical state machine or protocol in **pure Lean 4 (stdlib only, zero Mathlib)**:

1. **Universal safety invariants** (`theorem ... : ∀ s a s', ...`): Proven once by the Lean kernel for *every* possible state and action sequence—not 50 random samples.
2. **Dual-model counterexamples & bounded BFS (`AuditGaps.lean`)**: Model suspected or historical bugs alongside the fixed transition function and run bounded breadth-first search to confirm 0 violations on the safe model and constructive counterexamples on every buggy variant.
3. **Mechanical binding**: Export deterministic JSON conformance vectors directly from Lean and replay them against the real production TypeScript code with zero mocks. See [02 — The 5 Anti-Lie Lean Rules](02-anti-lie-lean.md).

In this repository, [`formal/JobLeaseFormal/`](../formal/JobLeaseFormal/) proves 24 theorems across lease fencing, terminal isolation, four-eyes approval separation, and reachability—building in **~200 ms** on warm cache with zero external Lean packages.

---

## Tier 3 — Minimal Census-Enforced Pure Unit Residual (~1%)

**Rule:** Unit tests remain strictly for **pure, effect-free logic** where exhaustive input/edge-case testing is valuable and no external system is involved:

- **Cryptography & signing** (e.g., [`tests/unit/lease-token.test.ts`](../tests/unit/lease-token.test.ts) testing HMAC-SHA256 minting, constant-time comparison, and tampering rejection)
- **Parsing, lexing, and encoding** (frontmatter, JSONL, URL/path normalization, redaction)
- **Wire formats & protocol framing** (SSE frames, JSON-RPC parsers, binary codecs)
- **Data integrity algorithms** (three-way merge, CAS revisions, checksums, schema migrations)
- **Pure algorithms** (semver, cron/rrule expansion, backoff/rate-limit math, ranking)

Everything else is rejected by the **content-based test census** ([`scripts/test-census.mjs`](../scripts/test-census.mjs)), which forbids filesystem writes, sockets, spawned processes, browser globals, and mock-heavy setups in unit tests.

---

## Change-Type Decision Matrix

Use this matrix on every PR to decide where verification belongs:

| What Changed | Tier 1 (E2E / API Scenario) | Tier 2 (Lean 4 + Vectors) | Tier 3 (Pure Unit Test) |
| --- | --- | --- | --- |
| New HTTP endpoint or UI workflow | **Required** | Only if stateful concurrency/auth invariant | No |
| State machine lifecycle / lease / lock / retry protocol | **Required** (happy + race repro) | **Required** (inductive proof + conformance vectors) | No (conformance vectors cover it) |
| Authorization / tenant isolation / approval guard | **Required** (403/401 E2E assertions) | **Required** (non-interference / role proof) | No |
| Crypto, HMAC, token parsing, codec, pure parser | Covered transitively by E2E | Optional (protocol properties only) | **Required** (zero mocks, passes census) |
| Refactoring internal helper classes (same external behavior) | Existing E2E passes unchanged | Existing conformance passes unchanged | Keep/update only if pure residual |
| Copy, styling, layout tweak | Visual / browser flow if interactive | **Never** | **Never** |
| Third-party API connector | Contract fixture with injected `fetch` (explicit exception) | **Never** | Only pure request/response mapping |

---

## When NOT to Use Lean 4

Formal verification is a scalpel, not a hammer. **Do not** write Lean 4 models for:

1. **CRUD endpoints and straightforward validation.** A 15-line E2E scenario tests the real router, validation, and database better than a formal model ever could.
2. **UI layout, styling, animations, or visual polish.** Use real browser flows and visual checks. (Exception: complex async UI state machines like single-owner scroll/anchor arbitration can genuinely benefit from Lean!)
3. **External SaaS API behavior.** Lean cannot prove what Stripe, GitHub, or an LLM provider will return next Tuesday. Keep external integration boundaries thin and verified via contract fixtures.
4. **Floating-point heuristics, ML ranking, or fuzzy scoring.** Pure Lean stdlib shines on discrete state machines, finite lattices, authorization matrices, and inductive protocols—not numerical optimization.
5. **Exploratory prototypes that will be thrown away tomorrow.** Stabilize the core state transitions first; formalize once the state machine carries real blast radius (data loss, privilege escalation, deadlocks, split-brain writes).
