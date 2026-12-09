import type { JobEffectRequest } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools } from '../extensions/tools.js';
import { reserveJobAction } from '../job-runtime/actions.js';
import { admitJob } from '../job-runtime/authority.js';
import type { JobAction, JobLease, JobRun } from '../job-runtime/types.js';
import type { JobActionGuard } from './action-broker.js';
import { jobGmailActions } from './gmail-actions.js';
import { jobToolReady, matchesJobTool } from './tool-contracts.js';

export function jobExtensionTools(catalog: RuntimeCatalog, queue: ExtensionQueue) {
  const gmail = jobGmailActions(catalog, queue);

  async function enqueueReserved(tx: Tx, lease: JobLease, action: JobAction) {
    if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;
    if (action.account_binding?.provider === 'gmail' && action.operation === 'gmail_send_email')
      return gmail.retry(tx, lease, action);

    const { authority, account } = await admitJob(tx, lease, {
      kind: 'tool',
      operation: action.operation,
    });
    const grant = authority.tools.find((tool) => tool.operation === action.operation);
    const tool = (await installedTools(tx, catalog)).find(
      (candidate) =>
        candidate.installationId === account?.installationId &&
        candidate.releaseDigest === account.releaseDigest &&
        jobToolReady(candidate) &&
        grant &&
        matchesJobTool(candidate, grant),
    );
    if (!account || !tool)
      throw new AppError(409, 'job_authority_lost', 'the approved extension tool is unavailable');

    const [run] = await tx<
      (Pick<JobRun, 'effects_until' | 'cause' | 'cause_depth'> & { plan_id: string })[]
    >`select r.effects_until,r.cause,r.cause_depth,j.plan_id from job_runs r join jobs j on j.id=r.job_id
      where r.id=${lease.runId} and j.id=${lease.jobId}`;
    if (!run?.effects_until) throw new AppError(409, 'stale_lease', 'the job has no effect window');
    const extensionJob =
      action.extension_job_id ??
      (await queue.enqueueTool(tx, lease.workspaceId, {
        installationId: account.installationId,
        connectionId: account.connectionId,
        functionId: tool.functionId,
        input: action.resolved_input,
        dedupeKey: `job-action:${action.id}`,
        cause: [...new Set([...run.cause, run.plan_id])],
        depth: run.cause_depth + 1,
        expiresAt: run.effects_until,
        callerUserId: account.ownerId,
      }));
    // A reserved child never entered its handler. Extend its deadline only when the parent recovers.
    if (action.extension_job_id && action.dispatch_fence !== lease.fence)
      await tx`update extension_jobs set expires_at=${run.effects_until},available_at=clock_timestamp(),
        status='queued',code=null where id=${extensionJob} and attempt=0 and status in ('queued','failed','cancelled')`;
    const [saved] = await tx<JobAction[]>`update job_actions set extension_job_id=${extensionJob},
      dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint where id=${action.id} returning *`;
    if (!saved) throw new Error('reserved extension tool action disappeared');
    return saved;
  }

  return {
    async enqueue(tx: Tx, lease: JobLease, request: JobEffectRequest, guard?: JobActionGuard) {
      const operation = { kind: 'tool', operation: request.operation } as const;
      if (request.operation === 'gmail_send_email') return gmail.enqueue(tx, lease, request, guard);
      await admitJob(tx, lease, operation);
      await guard?.(tx);
      const action = await reserveJobAction(tx, lease, {
        intent: request.intent,
        operation,
        input: request.input,
      });
      return enqueueReserved(tx, lease, action);
    },
    retry: enqueueReserved,
  };
}
