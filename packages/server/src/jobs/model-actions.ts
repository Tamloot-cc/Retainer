import { type JobEffectRequest, jobModelRequestSchema } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { reserveJobAction } from '../job-runtime/actions.js';
import type { JobAction, JobLease } from '../job-runtime/types.js';

const operation = 'model.generate';

export async function reserveModelAction(tx: Tx, lease: JobLease, request: JobEffectRequest) {
  if (request.operation !== operation)
    throw new AppError(422, 'invalid_operation', 'unknown model operation');
  jobModelRequestSchema.parse(request.input);
  const action = await reserveJobAction(tx, lease, {
    intent: request.intent,
    operation: { kind: 'model', operation },
    input: request.input,
  });
  if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;
  const [saved] = await tx<JobAction[]>`update job_actions
    set dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint
    where workspace_id=${lease.workspaceId} and id=${action.id} returning *`;
  if (!saved) throw new Error('reserved model action disappeared');
  return saved;
}
