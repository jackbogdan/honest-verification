import JobLeaseFormal.Model

namespace JobLeaseFormal

theorem initial_well_formed (req : String) : WellFormed (initialState req) := by
  simp [WellFormed, initialState]

theorem terminal_is_absorbing (s : JobState) (a : Action) (ht : isTerminal s.status = true) :
    step s a = .error .terminal_state := by
  simp [step, ht]

theorem cancelled_never_resurrects (s : JobState) (a : Action) (s' : JobState)
    (hc : s.status = .cancelled) : step s a ≠ .ok s' := by
  have ht : isTerminal s.status = true := by simp [isTerminal, hc]
  rw [terminal_is_absorbing s a ht]
  intro h
  cases h

theorem completed_never_mutates (s : JobState) (a : Action) (s' : JobState)
    (hc : s.status = .completed) : step s a ≠ .ok s' := by
  have ht : isTerminal s.status = true := by simp [isTerminal, hc]
  rw [terminal_is_absorbing s a ht]
  intro h
  cases h

theorem failed_never_mutates (s : JobState) (a : Action) (s' : JobState)
    (hf : s.status = .failed) : step s a ≠ .ok s' := by
  have ht : isTerminal s.status = true := by simp [isTerminal, hf]
  rw [terminal_is_absorbing s a ht]
  intro h
  cases h

theorem epoch_monotonic (s : JobState) (a : Action) (s' : JobState)
    (h : step s a = .ok s') : s.epoch ≤ s'.epoch := by
  unfold step at h
  split at h
  · cases h
  · cases a with
    | claim w r =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · split at h
          · cases h
          · cases h; exact Nat.le_succ _
    | reclaim w r =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · split at h
          · cases h
          · cases h; exact Nat.le_succ _
    | request_approval w e =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · cases h; exact Nat.le_refl _
    | approve actor r =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · cases h; exact Nat.le_refl _
    | reject actor r =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · cases h; exact Nat.le_refl _
    | complete w e =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · cases h; exact Nat.le_refl _
    | fail w e =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · cases h; exact Nat.le_refl _
    | cancel actor r =>
      simp only at h
      split at h
      · cases h
      · cases h; exact Nat.le_refl _

theorem reclaim_strictly_bumps_epoch (s : JobState) (w : String) (r : Role) (s' : JobState)
    (h : step s (.reclaim w r) = .ok s') : s'.epoch = s.epoch + 1 := by
  unfold step at h
  split at h
  · cases h
  · simp only at h
    split at h
    · cases h
    · split at h
      · cases h
      · split at h
        · cases h
        · cases h; rfl

theorem stale_lease_fenced_complete (s : JobState) (w : String) (e : Nat) (s' : JobState)
    (hne : e ≠ s.epoch) : step s (.complete w e) ≠ .ok s' := by
  intro h
  unfold step at h
  split at h
  · cases h
  · simp only at h
    split at h
    · cases h
    · split at h
      · cases h
      · rename_i hcond
        have heq : (e != s.epoch) = false := by
          cases h1 : (e != s.epoch)
          · rfl
          · simp [h1] at hcond
        have : e = s.epoch := by simpa [bne_iff_ne] using heq
        exact hne this

theorem stale_lease_fenced_fail (s : JobState) (w : String) (e : Nat) (s' : JobState)
    (hne : e ≠ s.epoch) : step s (.fail w e) ≠ .ok s' := by
  intro h
  unfold step at h
  split at h
  · cases h
  · simp only at h
    split at h
    · cases h
    · split at h
      · cases h
      · rename_i hcond
        have heq : (e != s.epoch) = false := by
          cases h1 : (e != s.epoch)
          · rfl
          · simp [h1] at hcond
        have : e = s.epoch := by simpa [bne_iff_ne] using heq
        exact hne this

theorem stale_lease_fenced_request_approval (s : JobState) (w : String) (e : Nat) (s' : JobState)
    (hne : e ≠ s.epoch) : step s (.request_approval w e) ≠ .ok s' := by
  intro h
  unfold step at h
  split at h
  · cases h
  · simp only at h
    split at h
    · cases h
    · split at h
      · cases h
      · rename_i hcond
        have heq : (e != s.epoch) = false := by
          cases h1 : (e != s.epoch)
          · rfl
          · simp [h1] at hcond
        have : e = s.epoch := by simpa [bne_iff_ne] using heq
        exact hne this

theorem wrong_holder_fenced_complete (s : JobState) (w : String) (e : Nat) (s' : JobState)
    (hne : s.leaseHolder ≠ some w) : step s (.complete w e) ≠ .ok s' := by
  intro h
  unfold step at h
  split at h
  · cases h
  · simp only at h
    split at h
    · cases h
    · split at h
      · cases h
      · rename_i hcond
        have hholder : (s.leaseHolder != some w) = false := by
          cases h2 : (s.leaseHolder != some w)
          · rfl
          · simp [h2] at hcond
        have : s.leaseHolder = some w := by simpa [bne_iff_ne] using hholder
        exact hne this

theorem step_preserves_well_formed (s : JobState) (a : Action) (s' : JobState)
    (hwf : WellFormed s) (h : step s a = .ok s') : WellFormed s' := by
  unfold step at h
  split at h
  · cases h
  · cases a with
    | claim w r =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · split at h
          · cases h
          · cases h
            simp [WellFormed]
    | reclaim w r =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · split at h
          · cases h
          · cases h
            simp [WellFormed]
    | request_approval w e =>
      simp only at h
      split at h
      · cases h
      · rename_i hst
        have hrun : s.status = .running := by cases hs : s.status <;> first | rfl | (rw [hs] at hst; exact absurd rfl hst)
        split at h
        · cases h
        · cases h
          simp [WellFormed]
          simpa [WellFormed, hrun] using hwf
    | approve actor r =>
      simp only at h
      split at h
      · cases h
      · rename_i hst
        have hwait : s.status = .awaiting_approval := by cases hs : s.status <;> first | rfl | (rw [hs] at hst; exact absurd rfl hst)
        split at h
        · cases h
        · cases h
          simp [WellFormed]
          simpa [WellFormed, hwait] using hwf
    | reject actor r =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · cases h
          simp [WellFormed]
    | complete w e =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · cases h
          simp [WellFormed]
    | fail w e =>
      simp only at h
      split at h
      · cases h
      · split at h
        · cases h
        · cases h
          simp [WellFormed]
    | cancel actor r =>
      simp only at h
      split at h
      · cases h
      · cases h
        simp [WellFormed]

theorem approval_requires_authorized_actor (s : JobState) (actor : String) (role : Role) (s' : JobState)
    (h : step s (.approve actor role) = .ok s') :
    role = .admin ∨ (role = .approver ∧ actor ≠ s.requestedBy) := by
  unfold step at h
  split at h
  · cases h
  · simp only at h
    split at h
    · cases h
    · split at h
      · cases h
      · rename_i hcan
        have htrue : canApprove actor role s.requestedBy = true := by
          cases hc : canApprove actor role s.requestedBy
          · simp [hc] at hcan
          · rfl
        unfold canApprove at htrue
        split at htrue
        · cases htrue
        · cases role with
          | admin => left; rfl
          | approver =>
            right
            refine ⟨rfl, ?_⟩
            simpa [bne_iff_ne] using htrue
          | worker => cases htrue
          | viewer => cases htrue

theorem approver_cannot_self_approve (s : JobState) (actor : String) (s' : JobState)
    (h : step s (.approve actor .approver) = .ok s') : actor ≠ s.requestedBy := by
  have hauth := approval_requires_authorized_actor s actor .approver s' h
  rcases hauth with h1 | ⟨_, hneq⟩
  · cases h1
  · exact hneq

theorem viewer_never_approves (s : JobState) (actor : String) (s' : JobState) :
    step s (.approve actor .viewer) ≠ .ok s' := by
  intro h
  have hauth := approval_requires_authorized_actor s actor .viewer s' h
  rcases hauth with h1 | ⟨h2, _⟩
  · cases h1
  · cases h2

theorem worker_never_approves (s : JobState) (actor : String) (s' : JobState) :
    step s (.approve actor .worker) ≠ .ok s' := by
  intro h
  have hauth := approval_requires_authorized_actor s actor .worker s' h
  rcases hauth with h1 | ⟨h2, _⟩
  · cases h1
  · cases h2

theorem trace_preserves_well_formed (trace : List Action) (s s' : JobState)
    (hwf : WellFormed s) (h : applyTrace s trace = .ok s') : WellFormed s' := by
  induction trace generalizing s with
  | nil =>
    simp [applyTrace] at h
    cases h
    exact hwf
  | cons a rest ih =>
    simp only [applyTrace] at h
    cases hstep : step s a with
    | error e =>
      simp [hstep] at h
    | ok smid =>
      simp [hstep] at h
      exact ih smid (step_preserves_well_formed s a smid hwf hstep) h

theorem trace_epoch_monotonic (trace : List Action) (s s' : JobState)
    (h : applyTrace s trace = .ok s') : s.epoch ≤ s'.epoch := by
  induction trace generalizing s with
  | nil =>
    simp [applyTrace] at h
    cases h
    exact Nat.le_refl _
  | cons a rest ih =>
    simp only [applyTrace] at h
    cases hstep : step s a with
    | error e =>
      simp [hstep] at h
    | ok smid =>
      simp [hstep] at h
      exact Nat.le_trans (epoch_monotonic s a smid hstep) (ih smid h)

-- Non-vacuity reachability witnesses: prove that every lifecycle stage is genuinely reachable
-- from `initialState`, ruling out vacuous invariants over unreachable or deadlocked models.

theorem witness_reachable_completed_after_reclaim :
    ∃ s',
      applyTrace (initialState "alice")
        [ .claim "worker-1" .worker
        , .request_approval "worker-1" 1
        , .approve "bob" .approver
        , .reclaim "worker-2" .worker
        , .complete "worker-2" 2
        ] = .ok s' ∧ s'.status = .completed ∧ s'.epoch = 2 ∧ s'.approver = some "bob" := by
  exact ⟨{ status := .completed, epoch := 2, leaseHolder := none, requestedBy := "alice", approver := some "bob" }, rfl, rfl, rfl, rfl⟩

theorem witness_reachable_failed_by_rejection :
    ∃ s',
      applyTrace (initialState "alice")
        [ .claim "worker-1" .worker
        , .request_approval "worker-1" 1
        , .reject "bob" .approver
        ] = .ok s' ∧ s'.status = .failed ∧ s'.leaseHolder = none := by
  exact ⟨{ status := .failed, epoch := 1, leaseHolder := none, requestedBy := "alice", approver := none }, rfl, rfl, rfl⟩

theorem witness_reachable_cancelled_from_awaiting :
    ∃ s',
      applyTrace (initialState "alice")
        [ .claim "worker-1" .worker
        , .request_approval "worker-1" 1
        , .cancel "alice" .worker
        ] = .ok s' ∧ s'.status = .cancelled ∧ s'.leaseHolder = none := by
  exact ⟨{ status := .cancelled, epoch := 1, leaseHolder := none, requestedBy := "alice", approver := none }, rfl, rfl, rfl⟩

end JobLeaseFormal
