# Honest Verification

> **Unit tests with mocks can lie; unbound formal models can lie too.**
> This repository is a standalone, runnable reference architecture for building a verification stack where neither tests nor proofs can silently diverge from production code.

Modern engineering teams—especially AI-native teams shipping high-velocity changes with coding agents—often drown in **test theater**: hundreds of heavily mocked unit tests that prove mocks agree with other mocks while real concurrency races, state-machine resurrections, restart corruption, and authorization bypasses slip straight into production. Worse, teams that try formal methods frequently create a second form of theater: a standalone specification that drifts away from the TypeScript or Go codebase the week after it is written.

**Honest Verification** replaces the traditional mock-heavy testing pyramid with four mutually reinforcing layers plus a targeted CI/CD & merge-queue pipeline:

1. **Tier 1 — Real End-to-End:** Test everything a person or API can reach against the real server, real HTTP/UI, and real persistence with zero mocks.
2. **Tier 1.5 — Deterministic Simulation:** Close the imperative-shell gap between pure proofs and real I/O by driving the real server, real temp-dir persistence, virtual clock, concurrent request rounds, and mid-flight crash/restart cycles on seeded choice tapes—with automatic ddmin/parameter shrinking, exact `SIM_REPLAY=sim1_...` tokens, and mandatory planted-bug validation.
3. **Tier 2 — Mechanically-Bound Pure Lean 4:** Prove state-machine safety, concurrency/lease fencing, security boundaries, and crash-recovery invariants in pure Lean 4 (stdlib only, zero Mathlib, ~200 ms warm builds) and **mechanically bind** the proofs to production code via deterministic conformance vectors and `formal/bindings.json`.
4. **Tier 3 — Minimal Census-Enforced Pure Unit + Shrinking PBT:** Keep unit tests strictly for pure, effect-free algorithms (crypto, parsing/encoding, wire formats, data integrity, pure math), combining focused examples with pure zero-I/O `forAll` shrinking property tests. Enforce purity and anti-mock rules with a **content-based static test census** that inspects imports, transitive I/O effects, and mock budgets—never filenames.

---

## Architecture Overview

```mermaid
flowchart TD
    DEV["Change in PR (Code, UI, or Formal Spec)"] --> ROUTER["Targeted Verifier (scripts/verify.mjs)"]

    ROUTER -->|"API / Server / UI changes"| T1["Tier 1: Real E2E\nZero mocks, real HTTP/Browser\nFootprint-selected flows"]
    ROUTER -->|"Server / State / Sim changes"| T15["Tier 1.5: Deterministic Simulation\nReal HTTP + disk + virtual clock + crash/restart\nSeeded tapes · ddmin shrink · SIM_REPLAY · verifyCatchesBug"]
    ROUTER -->|"Bound TS files (formal/bindings.json)"| T2A["Tier 2A: Conformance Replay (Node, ~200ms)\nReplays Lean JSON vectors against real TS\nZero Lean install required locally"]
    ROUTER -->|"formal/** or bound TS in CI"| T2B["Tier 2B: Pure Lean 4.36 Gate\n0 sorry · Kernel #print axioms · BFS audit\nByte-for-byte --check-vectors"]
    ROUTER -->|"Unit / PBT / Pure modules"| T3["Tier 3: Pure Unit + Shrinking PBT\nCrypto · Parsing · Wire formats · pure forAll\nGuarded by Content-Based Test Census"]

    T1 --> MQ["Merge Queue (Adaptive Batching + Bisection)"]
    T15 --> MQ
    T2A --> MQ
    T2B --> MQ
    T3 --> MQ

    MQ -->|"Green batch"| MAIN["main branch"]
    MQ -->|"Red batch -> Prefix-preserving bisect"| EJECT["Eject single culprit PR\nLand proven prefix"]
    MAIN --> NIGHTLY["Nightly Full Sweep\nEvery gate + full E2E matrix + clean Lean build"]
```

---

## Why This Works in Practice

Empirical results observed when applying this architecture to a high-velocity TypeScript/Node codebase:

- **Catches real multi-step bugs that typecheck + unit + E2E miss:** Pairing inductive Lean proofs with dual-model (`SafeStep` vs `BuggyStep`) bounded BFS exposes subtle protocol bugs—stale lease completions after reclaim, cancelled-state resurrection, self-approval bypasses, and authorization gaps—across production subsystems.
- **Closes the imperative-shell gap without mocks or heavy OS shims:** A ~600-line zero-dependency simulation harness driving real HTTP handlers, real disk persistence, virtual clocks, concurrent rounds, and mid-flight restarts catches imperative-shell defects that pure proofs cannot see—leaked cross-restart module caches, post-dispose timer callbacks, stale retry conflicts, async read-before-`await` TOCTOU races, and late post-restart writes clobbering committed state—and shrinks them to <= 5 reproducible steps in ~1–2 seconds.
- **~200 ms warm Lean verification builds:** Sticking strictly to **pure Lean 4 stdlib (zero Mathlib)** keeps the toolchain footprint around ~3 GiB (vs 15+ GiB with Mathlib), avoids multi-minute dependency compiles, and makes kernel-checked proof verification faster than booting a single browser test.
- **Zero-friction local developer ergonomics:** Developers and coding agents editing TypeScript do **not** need Lean installed locally to catch drift. `formal/bindings.json` triggers the Node-only conformance test (~200 ms) and deterministic simulation (~2 s) immediately on bound source edits.
- **Eliminates mock-heavy test theater across both unit and simulation suites:** Because the content-based test census inspects actual imports, transitive effects, mock counts, and simulation harness usage (ignoring filename suffixes like `.protocol.test.ts` or `.sim.test.ts`), neither humans nor coding agents can smuggle mocked integration tests into `tests/unit/` or `tests/sim/`.
- **Honest CI/CD throughput:** PRs run targeted dependency-scoped checks; the merge queue batches low-risk PRs speculatively, bisects red batches without dropping proven prefixes, gives incident fixes a dedicated fast lane, and leaves full broad sweeps to nightly runs.

---

## Quickstart (Clone & Run in Under 2 Minutes)

Requires **Node.js >= 22.18** (uses native TypeScript type-stripping and `node:test` — **zero npm dependencies**). Lean 4.36.0 is optional locally and used for the formal proof gate.

```bash
# 1. Run all Node-based verification tiers:
#    Content-based census -> Tier 3 unit + PBT -> Tier 2 Lean conformance -> Tier 1.5 deterministic sim -> Tier 1 real HTTP E2E
npm test

# 2. Run Tier 1.5 deterministic simulation (real HTTP + disk + crash/restart + planted-bug validation)
npm run test:sim

# 3. Replay any shrunk simulation failure token deterministically
SIM_REPLAY=sim1_... npm run test:sim

# 4. Watch the content-based test census catch and reject BOTH mocked unit and mocked sim tests
npm run census:demo

# 5. Preview changed-file routing (server edits -> sim + e2e; bound state-machine edits -> conformance + sim + e2e)
node scripts/verify.mjs --plan --files src/server.ts
node scripts/verify.mjs --plan --files src/state-machine.ts

# 6. Run the full verification router across every gate
npm run verify:all

# 7. (If Lean 4.36.0 is installed via elan)
#    Build proofs, audit 0 sorry + kernel #print axioms, run bounded BFS, check vector freshness
npm run lean:check
```

### Try Breaking TypeScript-to-Lean Conformance

Open [`src/policy.ts`](src/policy.ts) and remove the self-approval guard (`actorId !== requestedBy` -> `true`), then run:

```bash
npm run test:conformance
```

Even without Lean installed on your machine, the zero-mock conformance runner immediately fails on `approve_self_approval_blocked_for_approver` and `canApprove` policy vectors because TypeScript drifted from the Lean-proven specification.

---

## Repository Layout

```text
honest-verification/
├── src/                                  # Realistic reference app: Job Lease & Approval API
│   ├── policy.ts                         # Role & four-eyes approval policy (bound to Lean)
│   ├── state-machine.ts                  # Lease-fenced job state machine (bound to Lean)
│   ├── lease-token.ts                    # Pure HMAC-SHA256 lease token crypto (Tier 3 domain)
│   └── server.ts                         # Real Node HTTP server + atomic file store + lease TTL
├── formal/                               # Pure Lean 4.36.0 suite (zero Mathlib)
│   ├── lean-toolchain                    # Pinned leanprover/lean4:v4.36.0
│   ├── lakefile.toml                     # JobLeaseFormal lib + export-vectors exe
│   ├── bindings.json                     # Mechanical binding: Lean <-> TS sources & vectors
│   ├── vectors/job-lease.json            # Deterministic JSON vectors exported by Lean
│   ├── JobLeaseFormal.lean               # Root library module
│   └── JobLeaseFormal/
│       ├── Model.lean                    # Executable spec mirroring src/policy.ts & state-machine.ts
│       ├── Theorems.lean                 # 21 safety, fencing, auth & non-vacuity theorems
│       ├── AuditGaps.lean                # Dual-model SafeStep vs BuggyStep + bounded BFS audit
│       └── Conformance.lean              # Deterministic JSON vector exporter (`export-vectors`)
├── tests/
│   ├── e2e/job-api.e2e.test.ts           # Tier 1: Real HTTP server E2E lifecycle (zero mocks)
│   ├── sim/
│   │   ├── lib/                          # Zero-dependency simulation & PBT primitives
│   │   │   ├── tape.ts                   # SplitMix64, TapeChooser, StepFrame[], sim1_ replay, ddmin shrinker
│   │   │   ├── clock.ts                  # Deterministic VirtualClock + seeded AsyncScheduler
│   │   │   ├── faults.ts                 # createCrashableEnv (temp-dir + restart + stale queue) + HTTP boundary faults
│   │   │   ├── runner.ts                 # defineSim, runSim (concurrent rounds + shrink + SIM_REPLAY), verifyCatchesBug
│   │   │   ├── pbt.ts                    # Strictly pure zero-I/O forAll + verifyPropertyCatchesBug
│   │   │   └── index.ts                  # Clean re-exports
│   │   └── job-api.sim.test.ts           # Tier 1.5: Real HTTP + disk + crash/restart sim + 3 planted bugs
│   ├── conformance/job-lease.conformance.test.ts  # Tier 2: Replays Lean vectors on real TS
│   └── unit/
│       ├── lease-token.test.ts           # Tier 3: Pure crypto example tests (passes census)
│       └── lease-token.pbt.test.ts       # Tier 3: Pure shrinking forAll PBT (passes census)
├── examples/
│   ├── bad-mocked-unit.test.ts           # Deliberately bad mocked unit test rejected by test-census.mjs
│   └── bad-mocked.sim.test.ts            # Deliberately bad mocked sim test rejected by test-census.mjs
├── scripts/
│   ├── test-census.mjs                   # Content-based static purity & anti-mock census (unit + sim)
│   ├── lean-check.mjs                    # Lean build + 0-sorry + #print axioms + BFS + vector sync
│   └── verify.mjs                        # Changed-file verifier reading formal/bindings.json
├── .github/workflows/
│   ├── pr-verify.yml                     # Targeted PR checks + blocking test census
│   ├── formal-verify.yml                 # Path-triggered Lean 4 proof & vector-freshness gate
│   └── nightly-sweep.yml                 # Full repo verification sweep on main
└── docs/
    ├── 01-verification-pyramid.md        # 4-layer model, decision matrix & when NOT to use Lean
    ├── 02-anti-lie-lean.md               # The 5 Anti-Lie Lean Rules
    ├── 03-content-based-test-census.md   # Enforcing purity & anti-mock rules by behavior, not filename
    ├── 04-cicd-and-merge-queue.md        # Targeted verify, merge-queue batching & bisection
    ├── 05-known-edges-and-tradeoffs.md   # Honest account of sharp edges, costs & failure modes
    ├── 06-adoption-playbook.md           # Week 1 to Month 3 incremental adoption guide
    └── 07-deterministic-simulation.md    # Tier 1.5 deterministic simulation & Tier 3 pure shrinking PBT
```

---

## Deep Architecture Guides

| Guide | What You Will Learn |
| --- | --- |
| [01 — The 4-Layer Verification Model](docs/01-verification-pyramid.md) | Why Tier 1 E2E + Tier 1.5 Deterministic Simulation + Tier 2 Lean 4 + Tier 3 Pure Unit/PBT beats the classic pyramid, plus a change-type decision matrix and when **not** to use Lean. |
| [02 — The 5 Anti-Lie Lean Rules](docs/02-anti-lie-lean.md) | How to prevent formal models from becoming decorative paperwork: codegen/conformance vectors, `bindings.json`, non-vacuity witnesses, and strict kernel axiom auditing. |
| [03 — Content-Based Test Census](docs/03-content-based-test-census.md) | Why filename policies fail under human and AI pressure, and how static effect/mock inspection stops mock theater in both unit and simulation suites at merge time. |
| [04 — CI/CD & Merge Queue Architecture](docs/04-cicd-and-merge-queue.md) | Dependency-graph `verify`, footprint-selected E2E, adaptive speculative batching, prefix-preserving bisection, incident fast lanes, and nightly sweeps. |
| [05 — Known Edges & Tradeoffs](docs/05-known-edges-and-tradeoffs.md) | A brutally honest catalog of real failure modes: E2E flakes/sharding, audit-model drift, census false positives, unreached-file shard stalls, Lean image sizing, and deterministic simulation tradeoffs. |
| [06 — Adoption Playbook](docs/06-adoption-playbook.md) | How to roll this pattern into an existing TypeScript/Node/web repo incrementally over 12 weeks without boiling the ocean. |
| [07 — Deterministic Simulation & Shrinking PBT](docs/07-deterministic-simulation.md) | How ~600 lines of zero-dependency primitives close the imperative-shell gap with seeded choice tapes, virtual clocks, concurrent rounds, crash/restart, `SIM_REPLAY`, pure `forAll`, and mandatory planted-bug validation. |

---

## License

[MIT](LICENSE)
