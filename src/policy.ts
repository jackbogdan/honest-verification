export type Role = 'admin' | 'approver' | 'worker' | 'viewer';

export const ROLES: readonly Role[] = ['admin', 'approver', 'worker', 'viewer'] as const;

export function isValidRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/**
 * Approval policy with four-eyes separation:
 * - `admin` may approve or reject any job (break-glass authority).
 * - `approver` may approve or reject only when they did not submit the job.
 * - `worker` and `viewer` may never approve or reject.
 *
 * Mechanically bound to `JobLeaseFormal.canApprove` via `formal/bindings.json`.
 */
export function canApprove(actorId: string, role: Role, requestedBy: string): boolean {
  if (!actorId) return false;
  if (role === 'admin') return true;
  if (role === 'approver') return actorId !== requestedBy;
  return false;
}

/**
 * Cancellation policy:
 * - `admin`, `approver`, or the original submitter (`actorId === requestedBy`) may cancel.
 * - Unrelated workers and viewers may not cancel someone else's job.
 */
export function canCancel(actorId: string, role: Role, requestedBy: string): boolean {
  if (!actorId) return false;
  if (role === 'admin' || role === 'approver') return true;
  return actorId === requestedBy;
}

/**
 * Lease claim/reclaim policy:
 * - Only `worker` or `admin` actors may claim or reclaim an execution lease.
 */
export function canClaimLease(role: Role): boolean {
  return role === 'worker' || role === 'admin';
}
