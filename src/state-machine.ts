import { canApprove, canCancel, canClaimLease, type Role } from './policy.ts';

export type JobStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface JobState {
  status: JobStatus;
  epoch: number;
  leaseHolder: string | null;
  requestedBy: string;
  approver: string | null;
}

export type JobAction =
  | { kind: 'claim'; workerId: string; role: Role }
  | { kind: 'reclaim'; workerId: string; role: Role }
  | { kind: 'request_approval'; workerId: string; leaseEpoch: number }
  | { kind: 'approve'; actorId: string; role: Role }
  | { kind: 'reject'; actorId: string; role: Role }
  | { kind: 'complete'; workerId: string; leaseEpoch: number }
  | { kind: 'fail'; workerId: string; leaseEpoch: number }
  | { kind: 'cancel'; actorId: string; role: Role };

export type TransitionError =
  | 'terminal_state'
  | 'invalid_state'
  | 'forbidden_role'
  | 'stale_lease'
  | 'invalid_actor';

export type TransitionResult =
  | { ok: true; state: JobState }
  | { ok: false; error: TransitionError };

export function isTerminalStatus(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export function createInitialJobState(requestedBy: string): JobState {
  return {
    status: 'queued',
    epoch: 0,
    leaseHolder: null,
    requestedBy,
    approver: null,
  };
}

/**
 * Pure job lease & approval transition function.
 *
 * Mechanically bound to `JobLeaseFormal.step` via `formal/bindings.json`
 * and verified against Lean-exported conformance vectors in
 * `tests/conformance/job-lease.conformance.test.ts`.
 */
export function transition(state: JobState, action: JobAction): TransitionResult {
  if (isTerminalStatus(state.status)) {
    return { ok: false, error: 'terminal_state' };
  }

  switch (action.kind) {
    case 'claim': {
      if (state.status !== 'queued') {
        return { ok: false, error: 'invalid_state' };
      }
      if (!action.workerId) {
        return { ok: false, error: 'invalid_actor' };
      }
      if (!canClaimLease(action.role)) {
        return { ok: false, error: 'forbidden_role' };
      }
      return {
        ok: true,
        state: {
          ...state,
          status: 'running',
          epoch: state.epoch + 1,
          leaseHolder: action.workerId,
        },
      };
    }

    case 'reclaim': {
      if (state.status !== 'running') {
        return { ok: false, error: 'invalid_state' };
      }
      if (!action.workerId) {
        return { ok: false, error: 'invalid_actor' };
      }
      if (!canClaimLease(action.role)) {
        return { ok: false, error: 'forbidden_role' };
      }
      return {
        ok: true,
        state: {
          ...state,
          status: 'running',
          epoch: state.epoch + 1,
          leaseHolder: action.workerId,
        },
      };
    }

    case 'request_approval': {
      if (state.status !== 'running') {
        return { ok: false, error: 'invalid_state' };
      }
      if (action.leaseEpoch !== state.epoch || state.leaseHolder !== action.workerId) {
        return { ok: false, error: 'stale_lease' };
      }
      return {
        ok: true,
        state: {
          ...state,
          status: 'awaiting_approval',
        },
      };
    }

    case 'approve': {
      if (state.status !== 'awaiting_approval') {
        return { ok: false, error: 'invalid_state' };
      }
      if (!canApprove(action.actorId, action.role, state.requestedBy)) {
        return { ok: false, error: 'forbidden_role' };
      }
      return {
        ok: true,
        state: {
          ...state,
          status: 'running',
          approver: action.actorId,
        },
      };
    }

    case 'reject': {
      if (state.status !== 'awaiting_approval') {
        return { ok: false, error: 'invalid_state' };
      }
      if (!canApprove(action.actorId, action.role, state.requestedBy)) {
        return { ok: false, error: 'forbidden_role' };
      }
      return {
        ok: true,
        state: {
          ...state,
          status: 'failed',
          leaseHolder: null,
        },
      };
    }

    case 'complete': {
      if (state.status !== 'running') {
        return { ok: false, error: 'invalid_state' };
      }
      if (action.leaseEpoch !== state.epoch || state.leaseHolder !== action.workerId) {
        return { ok: false, error: 'stale_lease' };
      }
      return {
        ok: true,
        state: {
          ...state,
          status: 'completed',
          leaseHolder: null,
        },
      };
    }

    case 'fail': {
      if (state.status !== 'running') {
        return { ok: false, error: 'invalid_state' };
      }
      if (action.leaseEpoch !== state.epoch || state.leaseHolder !== action.workerId) {
        return { ok: false, error: 'stale_lease' };
      }
      return {
        ok: true,
        state: {
          ...state,
          status: 'failed',
          leaseHolder: null,
        },
      };
    }

    case 'cancel': {
      if (!canCancel(action.actorId, action.role, state.requestedBy)) {
        return { ok: false, error: 'forbidden_role' };
      }
      return {
        ok: true,
        state: {
          ...state,
          status: 'cancelled',
          leaseHolder: null,
        },
      };
    }
  }
}
