import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  actionOperation,
  claimJobThread,
  readAction,
  reserveJobAction,
} from '../assignment-runtime/actions.js';
import { accessLost, admitJob, lockJobAdmission } from '../assignment-runtime/authority.js';
import { lockJobThread } from '../assignment-runtime/delivery.js';
import {
  type AssignmentLease,
  type JobAction,
  type JobAuthority,
  type JobEffect,
  type JobRun,
  jobThreadAccount,
  sameJobAccount,
} from '../assignment-runtime/types.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools } from '../extensions/tools.js';
import { threadMessages } from '../sources/assignment-messages.js';
import { jobRules } from './rules.js';
import { jobToolReady, matchesJobTool } from './tool-contracts.js';

/** Calls installed extension tools as actions, through the extension queue. */
export function extensionToolQueue(catalog: RuntimeCatalog, queue: ExtensionQueue) {
  async function enqueueReserved(tx: Tx, lease: AssignmentLease, reserved: JobAction) {
    let action = reserved;
    if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;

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

    const [run] = await tx<
      (Pick<JobRun, 'effects_until' | 'cause' | 'cause_depth'> & { agent_id: string })[]
    >`select r.effects_until,r.cause,r.cause_depth,j.agent_id from assignment_runs r join assignments j on j.id=r.assignment_id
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
        cause: [...new Set([...run.cause, run.agent_id])],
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
    const [saved] = await tx<
      JobAction[]
    >`update assignment_actions set extension_job_id=${extensionJob},
      dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint where id=${action.id} returning *`;
    if (!saved) throw new Error('reserved extension tool action disappeared');
    return saved;
  }

  /** The thread a call replies in, when its tool names the message it replies to. */
  async function replyThread(tx: Tx, lease: AssignmentLease, request: JobEffect) {
    const [job] = await tx<{ authority: JobAuthority }[]>`
      select authority from assignments where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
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
    async enqueue(
      tx: Tx,
      lease: AssignmentLease,
      request: JobEffect,
      guard?: (tx: Tx) => Promise<void>,
    ) {
      const operation = {
        kind: 'tool',
        operation: request.operation,
        ...(request.capability && { capability: request.capability }),
      } as const;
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
