import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools } from '../extensions/tools.js';
import {
  actionOperation,
  claimJobThread,
  readAction,
  reserveJobAction,
} from '../job-runtime/actions.js';
import { accessLost, admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import { lockJobThread } from '../job-runtime/delivery.js';
import { checkFamilyTool } from '../job-runtime/family-fence.js';
import {
  type JobAction,
  type JobAuthority,
  type JobEffect,
  type JobLease,
  type JobRun,
  jobThreadAccount,
  sameJobAccount,
} from '../job-runtime/types.js';
import { threadMessages } from '../sources/job-messages.js';
import type { JobActionGuard } from './action-broker.js';
import { jobGmailActions } from './gmail-actions.js';
import { jobRules } from './rules.js';
import { jobToolReady, matchesJobTool } from './tool-contracts.js';

export function jobExtensionTools(catalog: RuntimeCatalog, queue: ExtensionQueue) {
  const gmail = jobGmailActions(catalog, queue);

  async function enqueueReserved(tx: Tx, lease: JobLease, reserved: JobAction) {
    let action = reserved;
    if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;
    if (action.account_binding?.provider === 'gmail' && action.operation === 'gmail_send_email')
      return gmail.retry(tx, lease, action);

    const { authority, account } = await admitJob(tx, lease, actionOperation(action));
    // Under the job's lock: a retry of the same request finds the tool job the first one queued.
    action = await readAction(tx, lease.workspaceId, lease.jobId, action.id, true);
    if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;
    // A later version can put another member's account under the same tool.
    if (account && action.account_binding && !sameJobAccount(action.account_binding, account))
      throw new AppError(
        409,
        'account_unavailable',
        `${action.operation} now runs on another account than this call began with, so the call cannot go on with it.`,
      );
    const grant = authority.tools.find((tool) => tool.operation === action.operation);
    const tool = (await installedTools(tx, catalog)).find(
      (candidate) =>
        candidate.installationId === account?.installationId &&
        jobToolReady(candidate) &&
        grant &&
        matchesJobTool(candidate, grant),
    );
    if (!account || !tool) throw accessLost('the approved extension tool is unavailable');
    await checkFamilyTool(tx, lease, action);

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
        // A read that was lost is asked again as a job of its own, also by the same attempt.
        dedupeKey: `job-action:${action.id}${action.effect_class === 'read' ? `:${randomUUID()}` : ''}`,
        cause: [...new Set([...run.cause, run.plan_id])],
        depth: run.cause_depth + 1,
        expiresAt: run.effects_until,
        callerUserId: account.ownerId,
      }));
    // A reserved child never entered its handler. Extend its deadline only when the parent recovers.
    if (
      action.extension_job_id &&
      (action.dispatch_run_id !== lease.runId || action.dispatch_fence !== lease.fence)
    )
      await tx`update extension_jobs set expires_at=${run.effects_until},available_at=clock_timestamp(),
        status='queued',code=null where id=${extensionJob} and attempt=0 and status in ('queued','failed','cancelled')`;
    const [saved] = await tx<JobAction[]>`update job_actions set extension_job_id=${extensionJob},
      dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint where id=${action.id} returning *`;
    if (!saved) throw new Error('reserved extension tool action disappeared');
    return saved;
  }

  /** The thread a call replies in, when its tool names the message it replies to. */
  async function replyThread(tx: Tx, lease: JobLease, request: JobEffect) {
    const [job] = await tx<{ authority: JobAuthority }[]>`
      select authority from jobs where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
    const allowed = request.capability ?? job?.authority;
    const grant = allowed?.tools.find(({ operation }) => operation === request.operation);
    if (grant?.effectClass !== 'send') return;
    const account = allowed?.accounts.find(
      ({ registrationId }) => registrationId === grant.registrationId,
    );
    const tool = (await installedTools(tx, catalog)).find(
      (candidate) =>
        candidate.installationId === account?.installationId && matchesJobTool(candidate, grant),
    );
    const replyTo = tool?.message?.replyTo;
    const item = z.uuid().safeParse(replyTo && (request.input as Record<string, unknown>)[replyTo]);
    if (!account || !item.success) return;
    // An item outside the account, or no longer live, claims nothing: the tool itself refuses it.
    const [target] = await tx<{ account_id: string; thread_id: string }[]>`
      select i.account_id,i.thread_id from source_items i join source_bindings b
        on b.workspace_id=i.workspace_id and b.account_id=i.account_id
      where i.workspace_id=${lease.workspaceId} and i.id=${item.data} and i.state='live' and i.thread_id is not null
        and b.installation_id=${account.installationId}
        and b.connection_id is not distinct from ${account.connectionId}::uuid`;
    if (!target) return;
    return {
      identity: {
        provider: account.provider,
        accountId: jobThreadAccount(account),
        providerThreadId: target.thread_id,
      },
      sourceAccountId: target.account_id,
    };
  }

  return {
    async enqueue(tx: Tx, lease: JobLease, request: JobEffect, guard?: JobActionGuard) {
      const operation = {
        kind: 'tool',
        operation: request.operation,
        ...(request.capability && { capability: request.capability }),
      } as const;
      if (request.operation === 'gmail_send_email') return gmail.enqueue(tx, lease, request, guard);
      // Grant locks, then thread, then job and action, as a thread claim takes them.
      await lockJobAdmission(tx, lease);
      const thread = await replyThread(tx, lease, request);
      if (thread) await lockJobThread(tx, lease.workspaceId, thread.identity);
      await admitJob(tx, lease, operation);
      await guard?.(tx);
      const action = await reserveJobAction(tx, lease, {
        rules: jobRules,
        intent: request.intent,
        operation,
        input: request.input,
      });
      if (thread && action.status === 'pending' && action.dispatch_state === 'reserved')
        await claimJobThread(
          tx,
          lease,
          action.id,
          thread.identity,
          await threadMessages(
            tx,
            lease.workspaceId,
            thread.sourceAccountId,
            thread.identity.providerThreadId,
          ),
        );
      return enqueueReserved(tx, lease, action);
    },
    retry: enqueueReserved,
  };
}
