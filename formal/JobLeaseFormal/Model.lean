namespace JobLeaseFormal

inductive Role where
  | admin
  | approver
  | worker
  | viewer
  deriving DecidableEq, Repr, BEq

inductive JobStatus where
  | queued
  | running
  | awaiting_approval
  | completed
  | failed
  | cancelled
  deriving DecidableEq, Repr, BEq

inductive TransitionError where
  | terminal_state
  | invalid_state
  | forbidden_role
  | stale_lease
  | invalid_actor
  deriving DecidableEq, Repr, BEq

structure JobState where
  status : JobStatus
  epoch : Nat
  leaseHolder : Option String
  requestedBy : String
  approver : Option String
  deriving DecidableEq, Repr, BEq

inductive Action where
  | claim (workerId : String) (role : Role)
  | reclaim (workerId : String) (role : Role)
  | request_approval (workerId : String) (leaseEpoch : Nat)
  | approve (actorId : String) (role : Role)
  | reject (actorId : String) (role : Role)
  | complete (workerId : String) (leaseEpoch : Nat)
  | fail (workerId : String) (leaseEpoch : Nat)
  | cancel (actorId : String) (role : Role)
  deriving DecidableEq, Repr, BEq

def isTerminal (status : JobStatus) : Bool :=
  match status with
  | .completed | .failed | .cancelled => true
  | .queued | .running | .awaiting_approval => false

def canApprove (actorId : String) (role : Role) (requestedBy : String) : Bool :=
  if actorId.isEmpty then false
  else
    match role with
    | .admin => true
    | .approver => actorId != requestedBy
    | .worker | .viewer => false

def canCancel (actorId : String) (role : Role) (requestedBy : String) : Bool :=
  if actorId.isEmpty then false
  else
    match role with
    | .admin | .approver => true
    | .worker | .viewer => actorId == requestedBy

def canClaimLease (role : Role) : Bool :=
  match role with
  | .worker | .admin => true
  | .approver | .viewer => false

def initialState (requestedBy : String) : JobState :=
  { status := .queued
    epoch := 0
    leaseHolder := none
    requestedBy := requestedBy
    approver := none }

def step (s : JobState) (a : Action) : Except TransitionError JobState :=
  if isTerminal s.status then
    .error .terminal_state
  else
    match a with
    | .claim workerId role =>
      if s.status != .queued then .error .invalid_state
      else if workerId.isEmpty then .error .invalid_actor
      else if !canClaimLease role then .error .forbidden_role
      else .ok { s with status := .running, epoch := s.epoch + 1, leaseHolder := some workerId }
    | .reclaim workerId role =>
      if s.status != .running then .error .invalid_state
      else if workerId.isEmpty then .error .invalid_actor
      else if !canClaimLease role then .error .forbidden_role
      else .ok { s with status := .running, epoch := s.epoch + 1, leaseHolder := some workerId }
    | .request_approval workerId leaseEpoch =>
      if s.status != .running then .error .invalid_state
      else if leaseEpoch != s.epoch || s.leaseHolder != some workerId then .error .stale_lease
      else .ok { s with status := .awaiting_approval }
    | .approve actorId role =>
      if s.status != .awaiting_approval then .error .invalid_state
      else if !canApprove actorId role s.requestedBy then .error .forbidden_role
      else .ok { s with status := .running, approver := some actorId }
    | .reject actorId role =>
      if s.status != .awaiting_approval then .error .invalid_state
      else if !canApprove actorId role s.requestedBy then .error .forbidden_role
      else .ok { s with status := .failed, leaseHolder := none }
    | .complete workerId leaseEpoch =>
      if s.status != .running then .error .invalid_state
      else if leaseEpoch != s.epoch || s.leaseHolder != some workerId then .error .stale_lease
      else .ok { s with status := .completed, leaseHolder := none }
    | .fail workerId leaseEpoch =>
      if s.status != .running then .error .invalid_state
      else if leaseEpoch != s.epoch || s.leaseHolder != some workerId then .error .stale_lease
      else .ok { s with status := .failed, leaseHolder := none }
    | .cancel actorId role =>
      if !canCancel actorId role s.requestedBy then .error .forbidden_role
      else .ok { s with status := .cancelled, leaseHolder := none }

def applyTrace (s : JobState) : List Action → Except TransitionError JobState
  | [] => .ok s
  | a :: rest =>
    match step s a with
    | .ok s' => applyTrace s' rest
    | .error e => .error e

def WellFormed (s : JobState) : Prop :=
  match s.status with
  | .queued => s.epoch = 0 ∧ s.leaseHolder = none
  | .running => s.epoch > 0 ∧ s.leaseHolder.isSome = true
  | .awaiting_approval => s.epoch > 0 ∧ s.leaseHolder.isSome = true
  | .completed | .failed | .cancelled => s.leaseHolder = none

end JobLeaseFormal
