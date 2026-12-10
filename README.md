# Honest Verification

> **Unit tests with mocks can lie; unbound formal models can lie too.**
> This repository is a standalone, runnable reference architecture for building a verification stack where neither tests nor proofs can silently diverge from production code.

Modern engineering teams—especially AI-native teams shipping high-velocity changes with coding agents—often drown in **test theater**: hundreds of heavily mocked unit tests that prove mocks agree with other mocks while real concurrency races, state-machine resurrections, and authorization bypasses slip straight into production. Worse, teams that try formal methods frequently create a second form of theater: a standalone specification that drifts away from the TypeScript or Go codebase the week after it is written.

**Honest Verification** replaces the traditional mock-heavy testing pyramid with three mutually reinforcing layers plus a targeted CI/CD & merge-queue pipeline:

1. **Tier 1 — Real End-to-End (~99% of behavior):** Test everything a person or API can reach against the real server, real HTTP/UI, and real persistence with zero mocks.
2. **Tier 2 — Mechanically-Bound Pure Lean 4 (high-consequence invariants):** Prove state-machine safety, concurrency/lease fencing, security boundaries, and crash-recovery invariants in pure Lean 4 (stdlib only, zero Mathlib, ~200 ms warm builds) and **mechanically bind** the proofs to production code via deterministic conformance vectors and `formal/bindings.json`.
3. **Tier 3 — Minimal Census-Enforced Pure Unit Tests (~1% residual):** Keep unit tests strictly for pure, effect-free algorithms (crypto, parsing/encoding, wire formats, data integrity, pure math). Enforce purity with a **content-based static test census** that inspects imports, transitive I/O effects, and mock budgets—never filenames.

---

## Architecture Overview

```mermaid
flowchart TD
    DEV["Change in PR (Code, UI, or Formal Spec)"] --> ROUTER["Targeted Verifier (scripts/verify.mjs)"]

    ROUTER -->|"API / Server / UI changes"| T1["Tier 1: Real E2E (~99%)\nZero mocks, real HTTP/Browser\nFootprint-selected flows"]
    ROUTER -->|"Bound TS files (formal/bindings.json)"| T2A["Tier 2A: Conformance Replay (Node, ~200ms)\nReplays Lean JSON vectors against real TS\nZero Lean install required locally"]
    ROUTER -->|"formal/** or bound TS in CI"| T2B["Tier 2B: Pure Lean 4.36 Gate\n0 sorry · Kernel #print axioms · BFS audit\nByte-for-byte --check-vectors"]
    ROUTER -->|"Unit tests / Pure modules"| T3["Tier 3: Pure Unit Residual (~1%)\nCrypto · Parsing · Wire formats\nGuarded by Content-Based Test Census"]

    T1 --> MQ["Merge Queue (Adaptive Batching + Bisection)"]
    T2A --> MQ
    T2B --> MQ
    T3 --> MQ

    MQ -->|"Green batch"| MAIN["main branch"]
    MQ -->|"Red batch -> Prefix-preserving bisect"| EJECT["Eject single culprit PR\nLand proven prefix"]
    MAIN --> NIGHTLY["Nightly Full Sweep\nEvery gate + full E2E matrix + clean Lean build"]
```

---

## Why This Works in Practice

Empirical results observed when applying this architecture to a high-velocity TypeScript/Node monorepo:

- **Catches real multi-step bugs that typecheck + unit + E2E miss:** Pairing inductive Lean proofs with dual-model (`SafeStep` vs `BuggyStep`) bounded BFS consistently exposes subtle interleaving bugs—stale lease completions after reclaim, cancelled-state resurrection from late async callbacks, self-approval bypasses, and TOCTOU races—across dozens of production subsystems.
- **~200 ms warm Lean verification builds:** Sticking strictly to **pure Lean 4 stdlib (zero Mathlib)** keeps the toolchain footprint around ~3 GiB (vs 15+ GiB with Mathlib), avoids multi-minute dependency compiles, and makes kernel-checked proof verification faster than booting a single browser test.
- **Zero-friction local developer ergonomics:** Developers and coding agents editing TypeScript do **not** need Lean installed locally to catch drift. `formal/bindings.json` triggers the Node-only conformance test (~200 ms), immediately failing if TypeScript diverges from the Lean-exported vectors.
- **Eliminates mock-heavy test theater:** Because the content-based test census inspects actual AST/import effects and mock counts (and ignores filename suffixes like `.protocol.test.ts`), neither humans nor coding agents can smuggle mocked integration tests into the unit suite.
- **Honest CI/CD throughput:** PRs run targeted dependency-scoped checks; the merge queue batches low-risk PRs speculatively, bisects red batches without dropping proven prefixes, gives incident fixes a dedicated fast lane, and leaves full broad sweeps to nightly runs.

---

## Quickstart (Clone & Run in Under 2 Minutes)

Requires **Node.js >= 22.18** (uses native TypeScript type-stripping and `node:test` — **zero npm dependencies**). Lean 4.36.0 is optional locally and used for the formal proof gate.

```bash
# 1. Run all Node-based verification tiers:
#    Content-based census -> Tier 3 pure unit -> Tier 2 Lean conformance -> Tier 1 real HTTP E2E
npm test

# 2. Watch the content-based test census catch and reject a mocked unit test
npm run census:demo

# 3. Preview changed-file routing (including formal/bindings.json drift triggers)
node scripts/verify.mjs --plan --files src/state-machine.ts

# 4. Run the full verification router across every gate
npm run verify:all

# 5. (If Lean 4.36.0 is installed via elan)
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
│   └── server.ts                         # Real Node HTTP server (Tier 1 E2E target)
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
│   ├── conformance/job-lease.conformance.test.ts  # Tier 2/3: Replays Lean vectors on real TS
│   └── unit/lease-token.test.ts          # Tier 3: Pure crypto unit test (passes census)
├── examples/
│   └── bad-mocked-unit.test.ts           # Deliberately bad mocked test rejected by test-census.mjs
├── scripts/
│   ├── test-census.mjs                   # Content-based static test purity census
│   ├── lean-check.mjs                    # Lean build + 0-sorry + #print axioms + BFS + vector sync
│   └── verify.mjs                        # Changed-file verifier reading formal/bindings.json
├── .github/workflows/
│   ├── pr-verify.yml                     # Targeted PR checks + blocking test census
│   ├── formal-verify.yml                 # Path-triggered Lean 4 proof & vector-freshness gate
│   └── nightly-sweep.yml                 # Full repo verification sweep on main
└── docs/
    ├── 01-verification-pyramid.md        # 3-tier model, decision matrix & when NOT to use Lean
    ├── 02-anti-lie-lean.md               # The 5 Anti-Lie Lean Rules
    ├── 03-content-based-test-census.md   # Enforcing purity by behavior, not filename
    ├── 04-cicd-and-merge-queue.md        # Targeted verify, merge-queue batching & bisection
    ├── 05-known-edges-and-tradeoffs.md   # Honest account of sharp edges, costs & failure modes
    └── 06-adoption-playbook.md           # Week 1 to Month 3 incremental adoption guide
```

---

## Deep Architecture Guides

| Guide | What You Will Learn |
| --- | --- |
| [01 — The Verification Pyramid](docs/01-verification-pyramid.md) | Why ~99% E2E + Lean 4 + ~1% pure unit beats the classic pyramid, plus a change-type decision matrix and when **not** to use Lean. |
| [02 — The 5 Anti-Lie Lean Rules](docs/02-anti-lie-lean.md) | How to prevent formal models from becoming decorative paperwork: codegen/conformance vectors, `bindings.json`, non-vacuity witnesses, and strict kernel axiom auditing. |
| [03 — Content-Based Test Census](docs/03-content-based-test-census.md) | Why filename policies fail under human and AI pressure, and how static effect/mock inspection stops mock theater at merge time. |
| [04 — CI/CD & Merge Queue Architecture](docs/04-cicd-and-merge-queue.md) | Dependency-graph `verify`, footprint-selected E2E, adaptive speculative batching, prefix-preserving bisection, incident fast lanes, and nightly sweeps. |
| [05 — Known Edges & Tradeoffs](docs/05-known-edges-and-tradeoffs.md) | A brutally honest catalog of real failure modes: E2E flakes/sharding, audit-model drift, census false positives, unreached-file shard stalls, and Lean image sizing. |
| [06 — Adoption Playbook](docs/06-adoption-playbook.md) | How to roll this pattern into an existing TypeScript/Node/web repo incrementally over 12 weeks without boiling the ocean. |

---

## License

[MIT](LICENSE)
