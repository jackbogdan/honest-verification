import JobLeaseFormal.Model

namespace JobLeaseFormal

private def escapeJsonString (s : String) : String :=
  s.foldl (fun acc c =>
    match c with
    | '"' => acc ++ "\\\""
    | '\\' => acc ++ "\\\\"
    | '\n' => acc ++ "\\n"
    | '\r' => acc ++ "\\r"
    | '\t' => acc ++ "\\t"
    | _ => acc.push c
  ) ""

private def jsonStr (s : String) : String :=
  "\"" ++ escapeJsonString s ++ "\""

private def jsonOptStr : Option String → String
  | none => "null"
  | some s => jsonStr s

private def jsonBool (b : Bool) : String :=
  if b then "true" else "false"

private def roleName : Role → String
  | .admin => "admin"
  | .approver => "approver"
  | .worker => "worker"
  | .viewer => "viewer"

private def statusName : JobStatus → String
  | .queued => "queued"
  | .running => "running"
  | .awaiting_approval => "awaiting_approval"
  | .completed => "completed"
  | .failed => "failed"
  | .cancelled => "cancelled"

private def errorName : TransitionError → String
  | .terminal_state => "terminal_state"
  | .invalid_state => "invalid_state"
  | .forbidden_role => "forbidden_role"
  | .stale_lease => "stale_lease"
  | .invalid_actor => "invalid_actor"

private def stateToJson (s : JobState) : String :=
  "{" ++
    "\"status\":" ++ jsonStr (statusName s.status) ++ "," ++
    "\"epoch\":" ++ toString s.epoch ++ "," ++
    "\"leaseHolder\":" ++ jsonOptStr s.leaseHolder ++ "," ++
    "\"requestedBy\":" ++ jsonStr s.requestedBy ++ "," ++
    "\"approver\":" ++ jsonOptStr s.approver ++
  "}"

private def actionToJson : Action → String
  | .claim workerId role =>
    "{\"kind\":\"claim\",\"workerId\":" ++ jsonStr workerId ++ ",\"role\":" ++ jsonStr (roleName role) ++ "}"
  | .reclaim workerId role =>
    "{\"kind\":\"reclaim\",\"workerId\":" ++ jsonStr workerId ++ ",\"role\":" ++ jsonStr (roleName role) ++ "}"
  | .request_approval workerId leaseEpoch =>
    "{\"kind\":\"request_approval\",\"workerId\":" ++ jsonStr workerId ++ ",\"leaseEpoch\":" ++ toString leaseEpoch ++ "}"
  | .approve actorId role =>
    "{\"kind\":\"approve\",\"actorId\":" ++ jsonStr actorId ++ ",\"role\":" ++ jsonStr (roleName role) ++ "}"
  | .reject actorId role =>
    "{\"kind\":\"reject\",\"actorId\":" ++ jsonStr actorId ++ ",\"role\":" ++ jsonStr (roleName role) ++ "}"
  | .complete workerId leaseEpoch =>
    "{\"kind\":\"complete\",\"workerId\":" ++ jsonStr workerId ++ ",\"leaseEpoch\":" ++ toString leaseEpoch ++ "}"
  | .fail workerId leaseEpoch =>
    "{\"kind\":\"fail\",\"workerId\":" ++ jsonStr workerId ++ ",\"leaseEpoch\":" ++ toString leaseEpoch ++ "}"
  | .cancel actorId role =>
    "{\"kind\":\"cancel\",\"actorId\":" ++ jsonStr actorId ++ ",\"role\":" ++ jsonStr (roleName role) ++ "}"

private def resultToJson : Except TransitionError JobState → String
  | .ok s => "{\"ok\":true,\"state\":" ++ stateToJson s ++ "}"
  | .error e => "{\"ok\":false,\"error\":" ++ jsonStr (errorName e) ++ "}"

private def joinJsonArray (items : List String) : String :=
  "[\n    " ++ String.intercalate ",\n    " items ++ "\n  ]"

private def policyVectors : List String :=
  let roles : List Role := [.admin, .approver, .worker, .viewer]
  let actors : List String := ["alice", "bob", ""]
  roles.flatMap fun role =>
    actors.map fun actor =>
      let req := "alice"
      "{" ++
        "\"actorId\":" ++ jsonStr actor ++ "," ++
        "\"role\":" ++ jsonStr (roleName role) ++ "," ++
        "\"requestedBy\":" ++ jsonStr req ++ "," ++
        "\"expectedCanApprove\":" ++ jsonBool (canApprove actor role req) ++ "," ++
        "\"expectedCanCancel\":" ++ jsonBool (canCancel actor role req) ++ "," ++
        "\"expectedCanClaimLease\":" ++ jsonBool (canClaimLease role) ++
      "}"

private def mkTransitionVector (name : String) (s : JobState) (a : Action) : String :=
  "{" ++
    "\"name\":" ++ jsonStr name ++ "," ++
    "\"state\":" ++ stateToJson s ++ "," ++
    "\"action\":" ++ actionToJson a ++ "," ++
    "\"expected\":" ++ resultToJson (step s a) ++
  "}"

private def transitionVectors : List String :=
  let queued := initialState "alice"
  let running1 : JobState := { queued with status := .running, epoch := 1, leaseHolder := some "worker-1" }
  let running2 : JobState := { queued with status := .running, epoch := 2, leaseHolder := some "worker-2" }
  let awaiting1 : JobState := { running1 with status := .awaiting_approval }
  let completed : JobState := { running2 with status := .completed, leaseHolder := none }
  let failed : JobState := { running1 with status := .failed, leaseHolder := none }
  let cancelled : JobState := { awaiting1 with status := .cancelled, leaseHolder := none }
  [ mkTransitionVector "claim_by_worker_succeeds" queued (.claim "worker-1" .worker)
  , mkTransitionVector "claim_by_admin_succeeds" queued (.claim "admin-1" .admin)
  , mkTransitionVector "claim_by_viewer_forbidden" queued (.claim "viewer-1" .viewer)
  , mkTransitionVector "claim_by_approver_forbidden" queued (.claim "approver-1" .approver)
  , mkTransitionVector "claim_empty_worker_rejected" queued (.claim "" .worker)
  , mkTransitionVector "claim_while_running_rejected" running1 (.claim "worker-2" .worker)
  , mkTransitionVector "reclaim_bumps_epoch_and_fences_old_holder" running1 (.reclaim "worker-2" .worker)
  , mkTransitionVector "reclaim_from_queued_rejected" queued (.reclaim "worker-1" .worker)
  , mkTransitionVector "reclaim_by_viewer_forbidden" running1 (.reclaim "viewer-1" .viewer)
  , mkTransitionVector "request_approval_with_matching_lease" running1 (.request_approval "worker-1" 1)
  , mkTransitionVector "request_approval_with_stale_epoch_fenced" running2 (.request_approval "worker-2" 1)
  , mkTransitionVector "request_approval_by_wrong_holder_fenced" running2 (.request_approval "worker-1" 2)
  , mkTransitionVector "approve_by_distinct_approver_succeeds" awaiting1 (.approve "bob" .approver)
  , mkTransitionVector "approve_self_approval_blocked_for_approver" awaiting1 (.approve "alice" .approver)
  , mkTransitionVector "approve_break_glass_admin_allowed" awaiting1 (.approve "alice" .admin)
  , mkTransitionVector "approve_by_viewer_forbidden" awaiting1 (.approve "eve" .viewer)
  , mkTransitionVector "approve_by_worker_forbidden" awaiting1 (.approve "worker-1" .worker)
  , mkTransitionVector "approve_while_running_rejected" running1 (.approve "bob" .approver)
  , mkTransitionVector "reject_by_distinct_approver_fails_job" awaiting1 (.reject "bob" .approver)
  , mkTransitionVector "reject_self_rejection_blocked_for_approver" awaiting1 (.reject "alice" .approver)
  , mkTransitionVector "complete_with_current_lease_succeeds" running2 (.complete "worker-2" 2)
  , mkTransitionVector "complete_with_stale_epoch_fenced" running2 (.complete "worker-1" 1)
  , mkTransitionVector "complete_with_wrong_worker_same_epoch_fenced" running2 (.complete "worker-1" 2)
  , mkTransitionVector "fail_with_current_lease_succeeds" running1 (.fail "worker-1" 1)
  , mkTransitionVector "fail_with_stale_epoch_fenced" running2 (.fail "worker-1" 1)
  , mkTransitionVector "cancel_by_submitter_from_queued" queued (.cancel "alice" .worker)
  , mkTransitionVector "cancel_by_submitter_from_awaiting_approval" awaiting1 (.cancel "alice" .worker)
  , mkTransitionVector "cancel_by_unrelated_viewer_forbidden" awaiting1 (.cancel "eve" .viewer)
  , mkTransitionVector "terminal_completed_blocks_cancel" completed (.cancel "root" .admin)
  , mkTransitionVector "terminal_completed_blocks_reclaim" completed (.reclaim "worker-3" .worker)
  , mkTransitionVector "terminal_failed_blocks_approve" failed (.approve "bob" .approver)
  , mkTransitionVector "terminal_cancelled_blocks_approve_resurrection" cancelled (.approve "bob" .approver)
  , mkTransitionVector "terminal_cancelled_blocks_complete_resurrection" cancelled (.complete "worker-1" 1)
  ]

def exportVectorsJson : String :=
  "{\n" ++
  "  \"schema\": \"honest-verification.conformance.v1\",\n" ++
  "  \"leanLibrary\": \"JobLeaseFormal\",\n" ++
  "  \"toolchain\": \"leanprover/lean4:v4.36.0\",\n" ++
  "  \"policyVectors\": " ++ joinJsonArray policyVectors ++ ",\n" ++
  "  \"transitionVectors\": " ++ joinJsonArray transitionVectors ++ "\n" ++
  "}\n"

end JobLeaseFormal

def main : IO Unit :=
  IO.print JobLeaseFormal.exportVectorsJson
