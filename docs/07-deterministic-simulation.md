# 07 — Deterministic Simulation (Tier 1.5) & Shrinking PBT (Tier 3)

## Why Tier 1.5 Exists: Closing the Imperative-Shell Gap

Suppose you have already implemented Tier 1 (real E2E), Tier 2 (mechanically-bound pure Lean 4), and Tier 3 (census-enforced pure unit tests). Where do production bugs *still* hide?

**In the imperative shell between your proven pure state machine and the real operating system.**

Consider this repository's own reference app:
- [`src/state-machine.ts`](../src/state-machine.ts) and [`src/policy.ts`](../src/policy.ts) are pure functions mechanically bound to 24 Lean 4 theorems (`0 sorry`, 100% conformance vectors passing).
- [`tests/e2e/job-api.e2e.test.ts`](../tests/e2e/job-api.e2e.test.ts) runs clean sequential HTTP lifecycles against the real server and passes in ~450 ms.

Yet [`src/server.ts`](../src/server.ts) still owns every messy real-world responsibility that pure Lean proofs cannot inspect:
- Reading and parsing HTTP bodies across `await` boundaries (where reading `jobs.get(jobId)` *before* `await readJsonBody(req)` creates a real async TOCTOU snapshot race under concurrent requests).
- Persisting state atomically to disk (`writeFileSync` + `renameSync`) and reloading cleanly after a mid-flight crash/restart.
- Enforcing wall-clock / virtual-clock lease TTLs before allowing `reclaim`.
- Fencing stale post-restart callbacks or zombie worker writes that arrive after a server generation restarts.

Writing 40 hand-crafted E2E tests to cover every permutation of concurrent requests, clock expiry, crashes, and late callbacks is slow and brittle. Writing mocked unit tests for `server.ts` is even worse—mocks hide the exact persistence, timing, and concurrency bugs you need to catch.

**Tier 1.5 Deterministic Simulation** solves this directly: drive the **real HTTP server and real on-disk persistence** (zero mocks) with a tiny, zero-dependency deterministic harness that generates seeded action sequences + concurrent rounds + clock advances + crash/restarts, checks invariants at boot and after every step, shrinks any failure to <= 5 steps, and prints a one-line `SIM_REPLAY=sim1_...` token.

---

## The Four Zero-Dependency Primitives (`tests/sim/lib/`)

Everything runs natively on **Node.js >= 22.18** with **zero npm dependencies**:

### 1. Seeded Choice Tape, Delta-Shrinking & `SIM_REPLAY` ([`tape.ts`](../tests/sim/lib/tape.ts))
- **SplitMix64 BigInt PRNG (`SplitMix64`):** Deterministic 64-bit PRNG with `int`, `bool`, `pick`, `shuffle`, and stream derivation (`derive(salt)`). Zero dependence on `Math.random()`.
- **Step-framed choice tape (`TapeChooser` + `StepFrame[]`):** Every decision inside a step (which job, which worker, which role, which delay, string length/characters) is recorded as a bounded integer `ChoiceRecord { value, min, max }` inside that step's `StepFrame`.
- **Failure-identity locking (`simAssert` / `SimInvariantError`):** Every invariant tags its failure as `assert:<name>` (e.g., `assert:disk-matches-memory`). During shrinking, a candidate trace is accepted **only** if it reproduces the exact same failure identity—preventing the shrinker from drifting onto a trivial unrelated error.
- **3-phase shrinking (`shrinkFrames`):**
  1. **ddmin chunk deletion** over `StepFrame[]` slashes a 20-step failing trace down to the minimal 3–5 step repro.
  2. **Concurrent-round collapsing** removes concurrency markers whenever sequential execution still reproduces the bug (keeping concurrency in the final trace only when concurrency is truly required).
  3. **Parameter delta-shrinking** minimizes every recorded choice toward its lower bound (`min`, midpoint, `value - 1`).
- **Compact replay tokens (`sim1_...`):** Encodes `{ suite, seed, frames, failureId }` as base64url JSON. Copy-pasting `SIM_REPLAY=sim1_... npm run test:sim` replays the exact shrunk trace deterministically.

### 2. Virtual Clock & Seeded Concurrent Rounds ([`clock.ts`](../tests/sim/lib/clock.ts))
- **`VirtualClock`:** Fixed deterministic epoch (`now()`, `isoNow()`, `advance(ms)`, `setTimeout`, `clearTimeout`, `flushAll`). Advancing time fires due timers in strict `(fireAt, registrationSeq)` order—so 5-second lease TTLs expire in 0 ms of real wall-clock time.
- **`AsyncScheduler`:** Dispatches concurrent action batches via `Promise.allSettled` with seeded execution ordering and microtask jitter (`runConcurrent`), making overlapping HTTP races reproducible from the seed.

### 3. Real-I/O Crash/Restart & Boundary Faults ([`faults.ts`](../tests/sim/lib/faults.ts))
- **`createCrashableEnv`:** Allocates a real temp directory (`fs.mkdtempSync`), tracks server `generation`, and manages hard `crashAndRestart()` cycles that tear down the live server (closing keep-alive sockets immediately via `server.closeAllConnections()`) and boot a brand-new server instance against the exact on-disk files in `dataDir`.
- **Stale post-restart callback queue:** Actions can capture pre-crash in-flight work (`scheduleStaleCallback`) tagged with `fromGeneration` and deliver it *after* a restart (`deliverStaleCallback`) to verify that post-restart servers fence zombie callbacks cleanly.
- **`createBoundaryFaultFetcher`:** Optional thin wrapper around real `fetch` that injects client-side transport faults (`drop_before_send`, `reset_after_commit` where the request commits on the real server before the client sees a TCP reset) with zero server mocking.

### 4. Runner & Pure Shrinking PBT ([`runner.ts`](../tests/sim/lib/runner.ts) + [`pbt.ts`](../tests/sim/lib/pbt.ts))
- **`defineSim` / `runSim` / `verifyCatchesBug` (`runner.ts`):** Orchestrates multi-seed generation, concurrent rounds, boot + per-step invariant sweeps, automatic shrinking, `SIM_REPLAY` replay, and mandatory planted-bug validation.
- **`forAll` / `verifyPropertyCatchesBug` (`pbt.ts`):** Strictly pure, zero-I/O, zero-Node-builtin, zero-`process.env` shrinking property-based testing built on top of `tape.ts`. Because it imports only `tape.ts`, Tier 3 unit tests like [`tests/unit/lease-token.pbt.test.ts`](../tests/unit/lease-token.pbt.test.ts) get full shrinking and `sim1_...` replay tokens while passing [`scripts/test-census.mjs`](../scripts/test-census.mjs) with `mocks=0, doubles=0` and zero exceptions.

---

## Thin Native Primitives vs. Heavy OS-Shim Simulation Frameworks

You may have heard of deterministic simulation testing from distributed storage and consensus teams (FoundationDB, TigerBeetle, Antithesis) that intercept every syscall, virtualize the network stack, and run an entire cluster inside a custom deterministic hypervisor or single-threaded OS shim.

For most TypeScript/Node application teams, **thin native primitives (~600 lines of zero-dependency TS) beat adopting a heavy OS-shim simulation framework**:

| Dimension | Thin Native Primitives (Tier 1.5 here) | Heavy OS-Shim / Deterministic Hypervisor |
| --- | --- | --- |
| **Setup & maintenance cost** | Zero dependencies, runs in `node --test` in ~1–2 s on any laptop or CI runner. | Custom Linux VM/runtime images, kernel/syscall shims, specialized CI infrastructure. |
| **Code invasiveness** | Inject 2–3 clean boundaries (`dataDir`, `now`, `nextId`); production code stays standard Node/TS. | Often requires rewriting I/O, timers, TLS, and drivers against custom virtual interfaces. |
| **What it catches well** | Imperative-shell HTTP races, lease/TTL bugs, non-atomic persistence, leaked cross-restart caches, post-dispose callbacks, retry/idempotency conflicts. | All of the above **plus** bit-exact TCP packet reordering, partial disk sector corruption, `fsync` reordering, and multi-node consensus splits. |
| **Replay fidelity** | Exact choice tape, virtual clock, and action/round schedule (`SIM_REPLAY=sim1_...`); real localhost TCP sockets still execute through the host OS. | Bit-for-bit instruction-level deterministic replay of the entire OS process tree. |

**When OS-level determinism *does* earn its keep:** If you are building a replicated consensus engine (Raft/Paxos), a distributed SQL/KV storage engine, or a crash-safe write-ahead log where partial 4 KB disk-sector tears and asymmetric network partitions are your core product risk, invest in full OS-level deterministic simulation. For web APIs, orchestrators, job schedulers, and stateful application backends, thin native primitives give ~90% of the bug-catching payoff at ~1% of the operational complexity—and pair cleanly with Tier 2 Lean 4 proofs for universal state-machine safety.

---

## Imperative-Shell Bug Classes Caught Immediately in Practice

When applying this exact pattern across real stateful TypeScript/Node services, five bug classes show up repeatedly—and every one of them slips past typechecking, mocked unit tests, and sequential happy-path E2E tests:

1. **Cross-workspace / cross-restart module-cache leakage:** A module-level `Map` or memoized loader survives a teardown/restart cycle and hands back stale state from a previous generation (or another tenant's workspace) instead of reloading on-disk truth. *(Modeled directly as Planted Bug 2 in [`tests/sim/job-api.sim.test.ts`](../tests/sim/job-api.sim.test.ts).)*
2. **Post-dispose timer and `setImmediate` leaks:** An active retry timer, heartbeat interval, or deferred `setImmediate` callback is not cleared on shutdown/dispose, firing milliseconds later into a closed store or newly booted instance.
3. **Stale retry argument-fingerprint conflicts:** After an ambiguous transport fault (`reset_after_commit`), a client retries an idempotent operation with mutated parameters or stale revision tokens, silently diverging from the already-committed receipt instead of returning a conflict or exact cached result.
4. **Late post-restart callbacks clobbering committed state:** An in-flight worker completion or timeout cleanup started before a crash finishes after the service restarts and overwrites a newer epoch or resurrects a terminal (`completed`/`cancelled`) record on disk. *(Modeled directly as Planted Bug 1 in [`tests/sim/job-api.sim.test.ts`](../tests/sim/job-api.sim.test.ts).)*
5. **Async read-before-`await` TOCTOU races:** An HTTP handler reads `const existing = store.get(id)` *before* `await readJsonBody(req)` (or another async I/O call), then transitions and writes back using the stale snapshot—allowing two concurrent `claim` requests to both succeed at `epoch: 1`, or a concurrent `cancel` to overwrite an already-`completed` job.

---

## Mandatory Planted-Bug Validation ("Every Check Must Be Seen to Fail")

A green simulation can lie just as quietly as a mocked unit test if:
- its invariants are too weak to detect real corruption,
- its action weights never reach crash/restart or concurrent-race states within `stepsPerSeed`, or
- its replay tokens fail to reproduce the shrunk trace.

That is why [`scripts/test-census.mjs`](../scripts/test-census.mjs) requires every `tests/sim/*.sim.test.ts` file to call **`verifyCatchesBug`**, and pure PBT suites pair `forAll` with **`verifyPropertyCatchesBug`**:

```ts
const report = await verifyCatchesBug({
  bugName: 'missing-lease-ttl-fence',
  spec: createJobApiSimSpec('missing_lease_ttl_fence'),
  options: { seeds: 16, baseSeed: 1, stepsPerSeed: 18, maxShrinkAttempts: 50 },
  expectedFailureId: 'assert:lease-ttl-enforced',
  maxShrunkSteps: 5,
});
```

Every `verifyCatchesBug` call enforces four guarantees on every CI run:
1. **Detection:** The simulation *must fail* against the planted bug (if it passes, `verifyCatchesBug` fails the test suite).
2. **Identity:** It fails on the expected invariant (`assert:<name>`), not an accidental crash.
3. **Shrinkability:** The ddmin + parameter shrinker compresses the failing trace to `<= maxShrunkSteps` (default `5`).
4. **Replayability:** Feeding the emitted `sim1_...` token back into `runSim(..., { replay })` reproduces the exact same failure identity on the first try.

Run the live suite yourself:

```bash
npm run test:sim
```

In ~1.5–2 seconds, it runs the real HTTP server + real disk store simulation across seeded concurrent rounds, clock advances, and crash/restart cycles, then proves all three planted imperative-shell bugs are caught, shrunk to <= 5 steps, and replayed identically.
