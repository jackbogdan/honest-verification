# 04 — CI/CD & Merge-Queue Architecture

Fast, honest verification requires aligning **three different cadences**: local iteration (seconds), PR + merge-queue landing (minutes), and nightly broad sweeps (comprehensive). Trying to run every check on every commit makes CI slow enough that teams bypass it; skipping too much lets broken merges pile up on `main`.

---

## 1. Targeted Verification (`verify`) on Local Dev & PRs

[`scripts/verify.mjs`](../scripts/verify.mjs) computes a **minimal, honest gate plan** from the changed files relative to the merge-base with `main`:

- **Fail-closed on unmapped executable files:** If a PR adds or edits an executable file (`.ts`, `.js`, `.lean`, `.yml`) that selects **0 checks**, `verify` exits non-zero rather than printing a dishonest `PASS 0/0`. Prose-only changes (`README.md`, `docs/*.md`) cleanly run zero executable gates.
- **`formal/bindings.json` drift triggers:** Editing `src/state-machine.ts` or `src/policy.ts` automatically selects:
  1. `conformance` (Node-only zero-mock replay of `formal/vectors/job-lease.json`, ~200 ms — **no Lean needed locally**)
  2. `e2e` (real HTTP server scenario)
  3. `lean` (runs locally if `lake` is installed; otherwise prints an explicit advisory and relies on CI's `formal-verify.yml`)
- **Footprint-selected E2E flows (at monorepo scale):** In larger apps with dozens or hundreds of browser E2E flows, record a **file-coverage footprint** (`footprints.json`) per flow on nightly runs. When a PR edits `packages/ui/Button.svelte`, `verify` looks up which flows actually executed that file and runs only the affected flows (sharded across parallel workers), rather than either skipping E2E or running 200 unrelated flows on every PR.
- **Dedicated always-run Census job:** Never hide the test census inside a large job where an earlier failure skips it. Run the content-based test census as its own fast (<60s), always-blocking check job (see [`.github/workflows/pr-verify.yml`](../.github/workflows/pr-verify.yml)).

---

## 2. Never Trust Path-Filtered PR Checks Alone

A classic CI failure mode: a PR touches a shared file, a workflow's `paths:` filter happens not to match, GitHub marks the check as **"Skipped"**, and branch protection treats "Skipped" as "Passed". `main` turns red immediately.

Two rules eliminate this class of failure:

1. **Include `boundSources` in workflow `paths:` filters:** Look at [`.github/workflows/formal-verify.yml`](../.github/workflows/formal-verify.yml) — it triggers on `formal/**` **and** on `src/state-machine.ts` and `src/policy.ts`.
2. **Merge queue plans fresh on the merged tree:** Never land PRs via bare `gh pr merge` trusting stale PR checkmarks. The merge queue merges the PR head(s) onto the *current* `origin/main`, computes `verify --plan` on that exact merged tree, and treats **any skipped or missing planned check as a failure** (never a pass).

---

## 3. Adaptive Batch Merge Queue with Prefix-Preserving Bisection

When multiple engineers and coding agents open 10–30 PRs per hour, serializing one-PR-at-a-time merge queues creates a multi-hour bottleneck. Instead, run a **speculative adaptive batch merge queue**:

```mermaid
flowchart TD
    Q["Ready PR Queue: [PR1, PR2, PR3, PR4]"] --> BATCH["Speculative Batch Merge onto main\nPlan checks from combined diff"]
    BATCH -->|"All gates PASS"| LAND["Fast-forward / Merge PR1..PR4 in order\nwith --match-head-commit"]
    BATCH -->|"Gate FAILS"| RETRY["Rerun failed gate once (flake filter)"]
    RETRY -->|"Passes on retry"| FLAKE["Record flake for quarantine\nProceed with batch"]
    RETRY -->|"Still fails"| BISECT["Prefix-Preserving Bisect\nTest [PR1, PR2] first"]
    BISECT -->|"Prefix PASS"| RIGHT["Land [PR1, PR2] immediately!\nBisect [PR3, PR4] on new main"]
    BISECT -->|"Prefix FAIL"| LEFT["Bisect [PR1] vs [PR2]\nEject sole culprit PR with failing logs"]
```

### Key Properties of an Honest Merge Queue

- **Adaptive batching (e.g., up to 8 PRs):** Combines low/standard-risk PRs into one merged candidate tree, plans checks across the combined diff, and lands all of them in queue order if green.
- **Prefix-preserving bisection:** Every split tests a **prefix** of the queue first. If `[PR1, PR2]` passes while `[PR1, PR2, PR3, PR4]` failed, `PR1` and `PR2` land immediately instead of being dragged down by `PR3` or `PR4`. Only the single culprit PR that fails on top of a proven prefix is ejected.
- **Disjoint lanes:** PRs touching isolated sub-packages or docs can run in parallel lanes without blocking unrelated work; shared core changes run in the shared lane.
- **Incident fast lane:** A fix for a live production or broken-main incident (tagged `incident`, `revert`, or `fix-main`) preempts ordinary batches, cancels speculative runs behind it, runs **alone** in its own dedicated slot with every relevant gate, and wakes maintainers if it hasn't landed within 30 minutes.
- **Computer failures are not PR failures:** Out-of-memory kills, lost runners, or capacity timeouts (`exit 75` / `NOT RUN: no capacity`) are **never** blamed on the PR and **never** treated as passes. Retry the batch (escalating to a larger runner if OOM), and pause after 3 consecutive infrastructure failures.
- **"Red on `main` is `main`'s":** When a unit or typecheck failure occurs on a merged candidate tree, re-run the exact failing file against plain `origin/main` on the same machine. If the exact same failure already exists on `main`, do not blame innocent PRs—alert the fix channel once per `main` commit instead.
- **Result caching by `(tree_sha, check_id)`:** Nothing runs twice on the exact same Git tree. When an earlier batch lands, stacked runs whose merged tree didn't change keep their proven results.
- **`--match-head-commit`:** Only ever merge the exact commit SHA that was verified.

---

## 4. Nightly Full Sweep

Targeted PR verification keeps feedback fast (minutes), but any dependency graph can have blind spots (dynamic imports, global CSS interactions, cross-plugin regressions).

[`.github/workflows/nightly-sweep.yml`](../.github/workflows/nightly-sweep.yml) closes the loop once every 24 hours on `main`:
- Treats the entire repository as changed (`--all` / base = root commit) so nothing is skipped.
- Runs a **clean** Lean 4 build (`--clean`), full kernel axiom audit, bounded BFS explorer, and vector freshness check.
- Runs the complete E2E browser/API suite across shards and refreshes `footprints.json` so PR targeting stays accurate.
- Uploads verification evidence artifacts for failure triage.

**"Red means red":** A nightly check that stays red with no owner trains the team to ignore red. Every known red check must either be fixed immediately, or explicitly quarantined with a tracked reason, owner, and exit criterion.
