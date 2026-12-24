import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import { gmailComposeInputSchema, type JobEffectRequest, jobIntentKey } from '@retainer/shared';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import type { StoredBindingPlan } from '../extension-runtime/bindings.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools } from '../extensions/tools.js';
import { reserveJobAction } from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import { findJobThreadOwner, lockJobThread } from '../job-runtime/delivery.js';
import {
  checkFamilyTool,
  familyScope,
  requireFamilyRecord,
  requireReplyEvent,
} from '../job-runtime/family-fence.js';
import {
  type JobAction,
  type JobAuthority,
  type JobLease,
  type JobRun,
  SEND_REFUSALS,
} from '../job-runtime/types.js';
import { getSchema } from '../schema/compiled.js';
import { providerId } from '../sources/gmail.js';
import { gmailReplyTarget, resolveGmailRecipients } from '../sources/gmail-compose.js';
import type { JobActionGuard } from './action-broker.js';
import { jobRules } from './rules.js';

const send = 'gmail_send_email';

const envelopeSchema = z.strictObject({
  to: z.array(z.email()).min(1),
  cc: z.array(z.email()),
  body: gmailComposeInputSchema.shape.body,
  subject: gmailComposeInputSchema.shape.subject,
  reply: z.strictObject({ messageId: providerId, threadId: providerId }).nullable(),
});

export function jobGmailActions(catalog: RuntimeCatalog, queue: ExtensionQueue) {
  async function queueReserved(
    tx: Tx,
    lease: JobLease,
    action: JobAction,
    guard?: JobActionGuard,
  ): Promise<JobAction> {
    await guard?.(tx);
    if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;
    const operation = { kind: 'tool', operation: send } as const;
    const { authority, account } = await admitJob(tx, lease, operation);
    if (
      !account?.connectionId ||
      account.provider !== 'gmail' ||
      account.registrationId !== gmailRegistrationId
    )
      throw new AppError(403, 'job_account_forbidden', 'the job has no pinned Gmail mailbox');
    const [incident] = await tx`select 1 from job_actions where workspace_id=${lease.workspaceId}
      and job_id=${lease.jobId} and error_code='provider_thread_mismatch'`;
    if (incident)
      throw new AppError(
        409,
        'job_send_reconciliation',
        'reconcile the unexpected Gmail thread before sending again',
      );
    const pinned = authority.tools.find((tool) => tool.operation === send);
    const live = (await installedTools(tx, catalog)).find(
      (entry) =>
        entry.name === send &&
        entry.functionId === pinned?.functionId &&
        entry.registrationId === account.registrationId &&
        entry.installationId === account.installationId &&
        entry.effect === 'send' &&
        entry.connection === 'member' &&
        entry.status === 'member_only',
    );
    if (!pinned || !live)
      throw new AppError(409, 'tool_changed', 'the job’s Gmail tool is not installed');
    const [run] = await tx<
      (Pick<JobRun, 'effects_until' | 'cause' | 'cause_depth'> & { plan_id: string })[]
    >`
      select r.effects_until,r.cause,r.cause_depth,j.plan_id from job_runs r join jobs j on j.id=r.job_id
      where r.id=${lease.runId} and j.id=${lease.jobId}`;
    if (!run?.effects_until)
      throw new AppError(409, 'stale_lease', 'the job has no live effect window');
    await checkFamilyTool(tx, lease, action);
    const { to, cc, subject, body, reply } = envelopeSchema.parse(action.resolved_input);
    const request = gmailComposeInputSchema.parse((action.request as { input: unknown }).input);
    const id =
      action.extension_job_id ??
      (await queue.enqueueTool(tx, lease.workspaceId, {
        installationId: account.installationId,
        connectionId: account.connectionId,
        functionId: live.functionId,
        input: {
          to: to.map((email) => ({ email })),
          cc: cc.map((email) => ({ email })),
          subject,
          body,
          ...(reply && request.replyTo ? { replyTo: request.replyTo } : {}),
        },
        dedupeKey: `job-action:${action.id}`,
        cause: [...new Set([...run.cause, run.plan_id])],
        depth: run.cause_depth + 1,
        expiresAt: run.effects_until,
        callerUserId: account.ownerId,
      }));
    // The same queue job can recover a reservation that never crossed the send boundary.
    if (action.extension_job_id && action.dispatch_fence !== lease.fence) {
      await tx`update extension_jobs set expires_at=${run.effects_until},
        available_at=clock_timestamp(),status='queued',code=null,lease_owner=null,
        lease_until=null,run_until=null,fence=fence+1,cycle_attempt=0
        where workspace_id=${lease.workspaceId} and id=${id}
          and status in ('queued','running','failed','cancelled')`;
      await tx`update extension_attempts set status='expired',code='caller_recovered',finished_at=clock_timestamp()
        where workspace_id=${lease.workspaceId} and job_id=${id} and finished_at is null`;
    }
    const [saved] = await tx<JobAction[]>`update job_actions
      set extension_job_id=${id},dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint
      where workspace_id=${lease.workspaceId} and id=${action.id} returning *`;
    if (!saved) throw new Error('reserved Gmail action disappeared');
    return saved;
  }

  return {
    async enqueue(tx: Tx, lease: JobLease, request: JobEffectRequest, guard?: JobActionGuard) {
      if (request.operation !== send)
        throw new AppError(403, 'job_tool_unavailable', 'this tool has no approved jobs adapter');
      const input = gmailComposeInputSchema.parse(request.input);
      await lockJobAdmission(tx, lease);
      // A send a plan rule refused resolves its envelope again, as a new one does.
      const [existing] = await tx`select 1 from job_actions where workspace_id=${lease.workspaceId}
        and job_id=${lease.jobId} and intent_key=${jobIntentKey(lease.runId, request.intent)}
        and not (status='failed' and dispatch_state='reserved' and error_code=any(${SEND_REFUSALS}::text[]))`;
      const operation = { kind: 'tool', operation: send } as const;
      if (existing)
        return queueReserved(
          tx,
          lease,
          await reserveJobAction(tx, lease, {
            rules: jobRules,
            intent: request.intent,
            operation,
            input,
          }),
          guard,
        );
      const [job] = await tx<
        { authority: JobAuthority }[]
      >`select authority from jobs where id=${lease.jobId}`;
      const account = job?.authority.accounts.find(
        (binding) => binding.registrationId === gmailRegistrationId,
      );
      if (!account?.connectionId)
        throw new AppError(403, 'job_account_forbidden', 'the job has no pinned Gmail mailbox');
      const [installation] = await tx<{ bindings: StoredBindingPlan | null }[]>`
        select bindings from extension_installations where id=${account.installationId}`;
      if (!installation)
        throw new AppError(409, 'tool_unavailable', 'the Gmail installation is unavailable');
      const schema = await getSchema(tx, lease.workspaceId);
      const scope = await familyScope(tx, lease);
      if (scope) {
        for (const recipient of [...input.to, ...(input.cc ?? [])])
          if ('person' in recipient) requireFamilyRecord(scope, recipient.person, true);
        if (input.replyTo) requireReplyEvent(scope, input.replyTo);
      }
      const to = await resolveGmailRecipients(
        tx,
        lease.workspaceId,
        schema,
        installation.bindings,
        input.to,
      );
      const cc = await resolveGmailRecipients(
        tx,
        lease.workspaceId,
        schema,
        installation.bindings,
        input.cc ?? [],
      );
      const reply = input.replyTo
        ? await gmailReplyTarget(
            tx,
            lease.workspaceId,
            schema,
            installation.bindings,
            account.connectionId,
            input.replyTo,
          )
        : null;
      if (reply) {
        // Match the claim path's order: grant locks, then thread, then job and action.
        const thread = {
          provider: 'gmail',
          accountId: account.connectionId,
          providerThreadId: reply.threadId,
        };
        await lockJobThread(tx, lease.workspaceId, thread);
        const owner = await findJobThreadOwner(tx, lease.workspaceId, thread);
        // A thread whose job ended passes to the job that writes in it next (§8.2).
        if (owner?.live && owner.jobId !== lease.jobId)
          throw new AppError(409, 'job_thread_owned', 'the thread belongs to a different job');
      }
      const resolvedInput = envelopeSchema.parse({
        to,
        cc,
        subject: input.subject,
        body: input.body,
        reply,
      });
      return queueReserved(
        tx,
        lease,
        await reserveJobAction(tx, lease, {
          rules: jobRules,
          intent: request.intent,
          operation,
          input,
          resolvedInput,
          account,
        }),
        guard,
      );
    },
    retry: queueReserved,
  };
}

/** Linked extension jobs can use only the envelope captured before enqueue. */
export async function jobGmailEnvelope(tx: Tx, workspaceId: string, extensionJobId: string) {
  const [action] = await tx<JobAction[]>`select * from job_actions where workspace_id=${workspaceId}
    and extension_job_id=${extensionJobId}`;
  if (!action) return undefined;
  if (action.operation !== send || !action.dispatch_run_id || !action.dispatch_fence)
    throw new AppError(403, 'job_tool_unavailable', 'the provider job has no live Gmail binding');
  const lease: JobLease = {
    workspaceId,
    jobId: action.job_id,
    runId: action.dispatch_run_id,
    fence: action.dispatch_fence,
  };
  return { action, lease, envelope: envelopeSchema.parse(action.resolved_input) };
}
