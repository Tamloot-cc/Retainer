import type { AssignmentLease, JobAction } from './types.js';

/** A local grant without its result rolled back, and a read or a model step changes
 * nothing: `retry_local` is asked again. Only a write or a send outside can be lost. The caller either owns the current lease or checks it in Postgres. */
export function dispatchState(
  action: Pick<
    JobAction,
    | 'kind'
    | 'status'
    | 'dispatch_state'
    | 'dispatch_run_id'
    | 'dispatch_fence'
    | 'decision_id'
    | 'parent_id'
    | 'effect_class'
  >,
  live: boolean | AssignmentLease,
) {
  if (action.status === 'done' || action.status === 'failed') return 'finished';
  if (action.dispatch_state === 'reserved') return 'ready';
  const active =
    typeof live === 'boolean'
      ? live
      : action.dispatch_run_id === live.runId &&
        String(action.dispatch_fence) === String(live.fence);
  if (action.status === 'pending' && active) return 'in_flight';
  if (
    action.kind === 'agent_tool' ||
    ((action.kind === 'record_write' ||
      action.kind === 'model' ||
      (action.kind === 'tool' && action.effect_class === 'read')) &&
      (action.decision_id || action.parent_id))
  )
    return 'retry_local';
  return 'unknown';
}
