import JobLeaseFormal.Model

namespace JobLeaseFormal

/-!
Dual-model audit pattern (`SafeStep` vs `BuggyStep`):
Every production bug class is captured as a small defective transition function paired with
(1) a constructive Lean counterexample witness proving the defective model violates safety, and
(2) a bounded BFS sweep confirming the production `step` has 0 violations across the explored graph.
-/

def buggyStepNoLeaseFence (s : JobState) (a : Action) : Except TransitionError JobState :=
  match a with
  | .complete _ _ =>
    if s.status == .running then .ok { s with status := .completed, leaseHolder := none }
    else .error .invalid_state
  | other => step s other

def buggyStepNoTerminalGuardOnApprove (s : JobState) (a : Action) : Except TransitionError JobState :=
  match a with
  | .approve actorId role =>
    if canApprove actorId role s.requestedBy && s.approver.isNone then
      .ok { s with status := .running, approver := some actorId }
    else .error .forbidden_role
  | other => step s other

def buggyStepAllowSelfApprove (s : JobState) (a : Action) : Except TransitionError JobState :=
  match a with
  | .approve actorId role =>
    if s.status != .awaiting_approval then .error .invalid_state
    else if role == .viewer || role == .worker || actorId.isEmpty then .error .forbidden_role
    else .ok { s with status := .running, approver := some actorId }
  | other => step s other

theorem witness_bug1_stale_lease_completion :
    ∃ s1 s2 sBug,
      step (initialState "alice") (.claim "worker-1" .worker) = .ok s1 ∧
      step s1 (.reclaim "worker-2" .worker) = .ok s2 ∧
      buggyStepNoLeaseFence s2 (.complete "worker-1" 1) = .ok sBug ∧
      sBug.status = .completed ∧
      step s2 (.complete "worker-1" 1) = .error .stale_lease := by
  exact ⟨
    { status := .running, epoch := 1, leaseHolder := some "worker-1", requestedBy := "alice", approver := none },
    { status := .running, epoch := 2, leaseHolder := some "worker-2", requestedBy := "alice", approver := none },
    { status := .completed, epoch := 2, leaseHolder := none, requestedBy := "alice", approver := none },
    rfl, rfl, rfl, rfl, rfl⟩

theorem witness_bug2_cancel_resurrection :
    ∃ sCancelled sBug,
      applyTrace (initialState "alice")
        [ .claim "worker-1" .worker
        , .request_approval "worker-1" 1
        , .cancel "alice" .worker
        ] = .ok sCancelled ∧
      sCancelled.status = .cancelled ∧
      buggyStepNoTerminalGuardOnApprove sCancelled (.approve "bob" .approver) = .ok sBug ∧
      sBug.status = .running ∧
      step sCancelled (.approve "bob" .approver) = .error .terminal_state := by
  exact ⟨
    { status := .cancelled, epoch := 1, leaseHolder := none, requestedBy := "alice", approver := none },
    { status := .running, epoch := 1, leaseHolder := none, requestedBy := "alice", approver := some "bob" },
    rfl, rfl, rfl, rfl, rfl⟩

theorem witness_bug3_self_approval_bypass :
    ∃ sWaiting sBug,
      applyTrace (initialState "alice")
        [ .claim "worker-1" .worker
        , .request_approval "worker-1" 1
        ] = .ok sWaiting ∧
      buggyStepAllowSelfApprove sWaiting (.approve "alice" .approver) = .ok sBug ∧
      sBug.approver = some "alice" ∧
      step sWaiting (.approve "alice" .approver) = .error .forbidden_role := by
  exact ⟨
    { status := .awaiting_approval, epoch := 1, leaseHolder := some "worker-1", requestedBy := "alice", approver := none },
    { status := .running, epoch := 1, leaseHolder := some "worker-1", requestedBy := "alice", approver := some "alice" },
    rfl, rfl, rfl, rfl⟩

def wellFormedBool (s : JobState) : Bool :=
  match s.status with
  | .queued => s.epoch == 0 && s.leaseHolder.isNone
  | .running | .awaiting_approval => s.epoch > 0 && s.leaseHolder.isSome
  | .completed | .failed | .cancelled => s.leaseHolder.isNone

def sampleActions : List Action :=
  [ .claim "w1" .worker
  , .reclaim "w2" .worker
  , .request_approval "w1" 1
  , .request_approval "w2" 2
  , .approve "alice" .approver
  , .approve "bob" .approver
  , .approve "root" .admin
  , .approve "eve" .viewer
  , .reject "bob" .approver
  , .complete "w1" 1
  , .complete "w2" 2
  , .fail "w1" 1
  , .cancel "alice" .worker
  , .cancel "eve" .viewer
  ]

def transitionRespectsSafety (s : JobState) (a : Action) (s' : JobState) : Bool :=
  let noResurrection := !isTerminal s.status
  let monotonic := s.epoch <= s'.epoch
  let wellFormed := wellFormedBool s'
  let leaseFenceOk :=
    match a with
    | .complete w e | .fail w e | .request_approval w e =>
      e == s.epoch && s.leaseHolder == some w
    | _ => true
  let approvalOk :=
    match a with
    | .approve actor role | .reject actor role =>
      canApprove actor role s.requestedBy
    | _ => true
  noResurrection && monotonic && wellFormed && leaseFenceOk && approvalOk

def bfsViolations (stepFn : JobState → Action → Except TransitionError JobState) (maxDepth : Nat) : Nat :=
  let rec go (depth : Nat) (frontier visited : List JobState) (violations : Nat) : Nat :=
    match depth with
    | 0 => violations
    | d + 1 =>
      let (nextFrontier, nextVisited, nextViolations) :=
        frontier.foldl (fun (acc : List JobState × List JobState × Nat) s =>
          sampleActions.foldl (fun (nf, vis, v) a =>
            match stepFn s a with
            | .error _ => (nf, vis, v)
            | .ok s' =>
              let v' := if transitionRespectsSafety s a s' then v else v + 1
              if vis.contains s' || s'.epoch > 3 then (nf, vis, v')
              else (s' :: nf, s' :: vis, v')
          ) acc
        ) ([], visited, violations)
      if nextFrontier.isEmpty then nextViolations
      else go d nextFrontier nextVisited nextViolations
  let init := initialState "alice"
  go maxDepth [init] [init] 0

def runBoundedAudit : String :=
  let safeV := bfsViolations step 4
  let bug1V := bfsViolations buggyStepNoLeaseFence 4
  let bug2V := bfsViolations buggyStepNoTerminalGuardOnApprove 4
  let bug3V := bfsViolations buggyStepAllowSelfApprove 4
  s!"BFS_AUDIT safe_violations={safeV} bug1_stale_lease={bug1V} bug2_resurrection={bug2V} bug3_self_approve={bug3V}"

end JobLeaseFormal
