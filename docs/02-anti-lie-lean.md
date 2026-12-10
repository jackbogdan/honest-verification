# 02 — The 5 Anti-Lie Lean Rules

The single biggest failure mode of formal verification in industry is **specification drift**: a team writes an impressive proof in TLA+, Coq, or Lean, celebrates, merges it, and three months later the TypeScript or Go production code has changed ten times while the formal model still proves theorems about code that no longer exists.

**An unbound formal model can lie just as convincingly as a mocked unit test.**

To prevent formal verification from degenerating into academic paperwork, every formal library in this architecture obeys **five non-negotiable Anti-Lie Rules**.

---

## Rule 1 — Single-Source Codegen (`TS <-> Lean`) or Mechanical Structural Mirror

Whenever a formal model reasons about core enums, state transitions, or policy tables:

- **Prefer code generation** (`TS -> Lean` or `Lean -> TS`) for finite state enums and transition tables, with a fast Node-only freshness test (`gen:lean:check`) that fails CI the instant someone edits a status enum without regenerating.
- Where production logic is too expressive for direct AST codegen (e.g., lease fencing + policy functions), mirror the exact function signatures (`step`, `canApprove`, `canCancel`) and bind them via **Rule 2** and **Rule 3** so any semantic divergence fails deterministically.

---

## Rule 2 — Executable Lean -> JSON Conformance Vectors Replayed with Zero Mocks

Every Lean model MUST be **executable**, not just an abstract `Prop` relation.

In this repository:
1. [`formal/JobLeaseFormal/Conformance.lean`](../formal/JobLeaseFormal/Conformance.lean) evaluates the exact Lean functions (`step`, `canApprove`, `canCancel`, `canClaimLease`) over a comprehensive matrix of legal transitions, illegal transitions, stale-epoch races, terminal states, and role boundaries, emitting deterministic JSON via `lake exe export-vectors`.
2. That output is committed to [`formal/vectors/job-lease.json`](../formal/vectors/job-lease.json).
3. `scripts/lean-check.mjs --check-vectors` proves that the checked-in JSON matches `lake exe export-vectors` **byte-for-byte** (Lean cannot drift from the JSON).
4. [`tests/conformance/job-lease.conformance.test.ts`](../tests/conformance/job-lease.conformance.test.ts) loads that JSON and replays every vector against the **real TypeScript functions** (`src/state-machine.ts` and `src/policy.ts`) with **zero mocks** (TypeScript cannot drift from the JSON).

```mermaid
flowchart LR
    LEAN["Lean 4 Proofs\n(Theorems.lean)"] -->|"proven over"| MODEL["Executable Lean Model\n(Model.lean)"]
    MODEL -->|"lake exe export-vectors\n(--check-vectors byte-exact)"| JSON["Checked-in Vectors\n(formal/vectors/job-lease.json)"]
    JSON -->|"Zero-mock Node replay\n(~200ms, no Lean needed)"| TS["Production TypeScript\n(src/state-machine.ts, src/policy.ts)"]
```

If anyone weakens a guard in TypeScript—even removing a single `actorId !== requestedBy` check—the Node conformance test fails immediately on the developer's laptop, even if they have never installed Lean.

---

## Rule 3 — `formal/bindings.json` Source-File Triggers

A formal library is never allowed to sit quietly in `formal/` with no declared ownership. Every library registers its bound production files in [`formal/bindings.json`](../formal/bindings.json):

```json
{
  "name": "JobLeaseFormal",
  "boundSources": ["src/state-machine.ts", "src/policy.ts"],
  "vectorsFile": "formal/vectors/job-lease.json",
  "conformanceTest": "tests/conformance/job-lease.conformance.test.ts"
}
```

Both local verification (`scripts/verify.mjs`) and CI (`.github/workflows/formal-verify.yml`) read these bindings:
- Touching `src/state-machine.ts` or `src/policy.ts` automatically triggers the conformance runner locally and triggers the full Lean CI gate on the PR.
- No one can modify a formally verified subsystem "silently" by bypassing `formal/**` path filters.

---

## Rule 4 — Non-Vacuity & Liveness Witnesses

In logic, `False -> P` is always true. It is shockingly easy to prove an impressive-looking safety invariant ("a cancelled job never completes") over a broken model where **nothing can ever reach `running` or `completed` in the first place**.

Every formal suite MUST include **constructive reachability witnesses**—concrete multi-step traces starting from `initialState` that actually reach every important lifecycle state:

- `witness_reachable_completed_after_reclaim`: proves a job can go `queued -> running (epoch 1) -> awaiting_approval -> running (approved) -> running (reclaimed, epoch 2) -> completed`.
- `witness_reachable_failed_by_rejection`: proves `awaiting_approval -> failed` is reachable.
- `witness_reachable_cancelled_from_awaiting`: proves `awaiting_approval -> cancelled` is reachable.

And in [`AuditGaps.lean`](../formal/JobLeaseFormal/AuditGaps.lean), the **dual-model (`SafeStep` vs `BuggyStep`)** pattern proves that each bug class is genuinely reachable and caught by bounded BFS (`safe_violations=0`, while `bug1=6`, `bug2=14`, `bug3=2`). This rules out vacuous specs and verifies that the safety predicate actually has teeth.

---

## Rule 5 — Strict Kernel-Clean Axiom Auditing

Lean's type-checker kernel is small and trustworthy, **unless** a proof cheats its way around the kernel. There are four common ways proofs cheat—sometimes accidentally, sometimes via over-eager coding agents:

1. `sorry` or `admit` (leaves a hole, introduces `sorryAx`).
2. Custom `axiom` declarations (assumes the conclusion without proof).
3. `native_decide` (introduces `Lean.ofReduceBool` / `Lean.trustCompiler`, trusting the compiled C runtime instead of the Lean kernel).
4. Silently dropping a theorem from the audit list.

[`scripts/lean-check.mjs`](../scripts/lean-check.mjs) enforces **all four checks automatically**:

- Scans every `.lean` source file (after stripping comments and strings) for `sorry`, `admit`, and `axiom` declarations.
- Collects every public `theorem` declaration and feeds `#print axioms <TheoremName>` into `lake env lean --stdin`.
- Asserts `checked === expected` (every single theorem accounted for).
- Asserts that every axiom printed by the Lean kernel is strictly within the standard constructive/classical core:
  - `propext`
  - `Quot.sound`
  - `Classical.choice`
  - *(or zero axioms at all, as for `rfl`-proved witnesses!)*
- Any occurrence of `sorryAx`, `Lean.ofReduceBool`, `Lean.trustCompiler`, or any custom axiom fails the gate with exit code 1.

---

## Why Pure Lean 4 Stdlib (Zero Mathlib)?

A deliberate architectural constraint of this stack is **zero Mathlib and zero external Lake packages**:

| Dimension | Pure Lean 4 Stdlib | Lean 4 + Mathlib |
| --- | --- | --- |
| Toolchain / cache size | ~3 GiB | 15–20+ GiB |
| Cold CI install (cached elan) | ~5–15 seconds | Minutes + olean cache downloads |
| Warm incremental `lake build` | **~150–300 ms** | Seconds to tens of seconds |
| Upgrade churn | Minimal (pin `lean-toolchain`) | Frequent breaking tactics/lemmas |
| Fit for software protocols | Excellent (`inductive`, `structure`, `omega`, `simp`, `rfl`, `decide`) | Overkill (real analysis / algebra unneeded) |

Software state machines, lease protocols, capability lattices, and RBAC policies almost never need algebraic topology. Pure Lean 4 stdlib gives you the full power of dependent types and kernel-checked proofs at unit-test speed.
