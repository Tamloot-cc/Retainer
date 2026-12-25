import { randomUUID } from 'node:crypto';
import { type AutomationChannel, jobIntentKey } from '@retainer/shared';
import { z } from 'zod';
import { jobChannelOff } from '../db/agent-work.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { admitJob, lockJobAdmission } from './authority.js';
import { findJobThreadOwner, lockJobThread } from './delivery.js';
import { checkFamilyTool } from './family-fence.js';
import { sendRefusal } from './plan-rules.js';
import { toolRole } from './review.js';
import { lockJob } from './state.js';
import {
  type IntentSteps,
  type JobAction,
  type JobActionOutcome,
  type JobActionRequest,
  type JobAdmission,
  type JobDispatch,
  type JobLease,
  type JobOperation,
  type JobThreadIdentity,
  type Json,
  jobThreadAccount,
  SEND_REFUSALS,
  type SendRefusal,
  stepSchema,
} from './types.js';

/** The most effects one visit may have through capabilities, so a confused agent stops early. */
const VISIT_EFFECTS = 20;

const intentConflict = () =>
  new AppError(409, 'intent_conflict', 'this job intent is already bound to a different request');

/** The time and title of the entry a calendar action is about to change, kept to say what it did. */
async function calendarEntryNow(
  tx: Tx,
  workspaceId: string,
  account: { connectionId: string | null; installationId: string },
  input: unknown,
) {
  const parsed = z.object({ entry: z.uuid() }).safeParse(input);
  if (!parsed.success) return undefined;
  const [entry] = await tx<
    { start: Date | null; title: string | null }[]
  >`select p.starts_at as start,r.label as title
    from calendar_copies p join calendars c on c.id=p.calendar_id and c.workspace_id=p.workspace_id
    join calendar_meetings m on m.workspace_id=p.workspace_id and m.key=p.meeting_key
    join records r on r.workspace_id=m.workspace_id and r.id=m.record_id
    where m.workspace_id=${workspaceId} and m.record_id=${parsed.data.entry}
      and not m.private and not m.suppressed and p.authority and p.source is null
      and c.connection_id=${account.connectionId} and c.installation_id=${account.installationId}
      and p.state='live' and r.deleted_at is null order by p.source_item_id limit 1`;
  return entry && { start: entry.start?.toISOString() ?? null, title: entry.title };
}

export async function reserveJobAction(
  tx: Tx,
  lease: JobLease,
  request: JobActionRequest,
): Promise<JobAction> {
  const admission = await admitJob(tx, lease, request.operation);
  const [version] = await tx<{ intent_steps: IntentSteps; max_sends: number }[]>`
    select v.intent_steps,(j.limits->>'maxSends')::integer as max_sends from jobs j join job_plan_versions v
    on v.workspace_id=j.workspace_id and v.id=j.version_id where j.id=${lease.jobId}`;
  const { intent, operation, input } = request;
  const declared = version?.intent_steps[intent.step];
  if (
    !version ||
    !stepSchema.safeParse(intent.step).success ||
    !intent.item ||
    Buffer.byteLength(intent.item) > 160 ||
    // The server names a capability's intent itself, after the capability.
    (operation.capability
      ? intent.step !== operation.capability.name
      : declared?.scope !== intent.scope || declared.operation !== operation.operation) ||
    operation.kind === 'record_read'
  ) {
    throw new AppError(422, 'invalid_intent', 'use a declared step, scope and stable item ID');
  }
  const effect =
    operation.kind === 'tool'
      ? admission.authority.tools.find((tool) => tool.operation === operation.operation)
          ?.effectClass
      : operation.kind === 'call' || operation.kind === 'whatsapp'
        ? 'send'
        : operation.kind === 'record_write' || operation.kind === 'page_link'
          ? 'write'
          : 'read';
  if (!effect || (effect === 'send' && intent.scope !== 'job'))
    throw new AppError(422, 'invalid_intent', 'send intents require job scope');
  if (request.account && requestHash(request.account) !== requestHash(admission.account))
    throw intentConflict();
  const intentKey = jobIntentKey(lease.runId, intent);
  const body = { operation, input };
  const hash = actionHash(request, admission.account);
  const [prior] = await tx<
    JobAction[]
  >`select * from job_actions where workspace_id=${lease.workspaceId}
    and job_id=${lease.jobId} and intent_key=${intentKey} for update`;
  // A send a plan rule refused never went out: the same intent may ask again later.
  const refused = prior && isRuleRefusal(prior);
  const pinned = !!prior && !!request.pinned?.(prior);
  if (prior && (!refused || pinned) && prior.request_hash !== hash) throw intentConflict();
  if (prior && !refused) return prior;
  if (!prior && effect === 'write' && intent.scope === 'batch') {
    const done = await failedRunWrite(tx, lease, intent, hash);
    if (done) return done;
  }
  // Counted under the job's lock, and only for a new effect: a retry always gets its result.
  if (!prior && operation.capability) {
    const [used] = await tx<{ count: number }[]>`select count(*)::int as count from job_actions
      where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
        and first_run_id=${lease.runId} and request->'operation' ? 'capability'`;
    if ((used?.count ?? 0) >= VISIT_EFFECTS)
      throw new AppError(
        422,
        'visit_limit',
        'This visit has reached its limit of changes. End it now',
      );
  }
  const refusal =
    effect === 'send'
      ? ((await ruleRefusal(
          tx,
          lease,
          {
            kind: operation.kind,
            operation: operation.operation,
            account_binding: admission.account,
          },
          request.rules,
        )) ??
        (await request.refuse?.()) ??
        null)
      : null;
  if (!refusal && effect === 'send') await chargeSend(tx, lease.jobId, version.max_sends);
  const role = admission.account && toolRole(admission.account.registrationId, operation.operation);
  const calendarBefore =
    !refusal && admission.account && (role === 'calendar_move' || role === 'calendar_cancel')
      ? await calendarEntryNow(tx, lease.workspaceId, admission.account, input)
      : undefined;
  const values = {
    hash,
    body: tx.json(jsonValue({ ...body, ...(calendarBefore && { calendarBefore }) })),
    resolved: tx.json(jsonValue(request.resolvedInput ?? input)),
    account: tx.json(jsonValue(admission.account)),
    actor: tx.json(jsonValue(admission.actor)),
  };
  const [action] = prior
    ? await tx<
        JobAction[]
      >`update job_actions set request_hash=${values.hash},request=${values.body},
        resolved_input=${pinned ? tx`resolved_input` : values.resolved},account_binding=${values.account},created_by=${values.actor},
        extension_job_id=${request.extensionJobId ?? null},created_at=clock_timestamp(),
        status=${refusal ? 'failed' : 'pending'},error_code=${refusal},
        finished_at=${refusal ? tx`clock_timestamp()` : null}
      where id=${prior.id} returning *`
    : await tx<
        JobAction[]
      >`insert into job_actions(workspace_id,job_id,first_run_id,intent_key,kind,operation,
    request_hash,request,resolved_input,account_binding,effect_class,extension_job_id,created_by,
    status,error_code,finished_at)
    values(${lease.workspaceId},${lease.jobId},${lease.runId},${intentKey},${operation.kind},${operation.operation},
      ${values.hash},${values.body},${values.resolved},${values.account},${effect},
      ${request.extensionJobId ?? null},${values.actor},${refusal ? 'failed' : 'pending'},${refusal},
      ${refusal ? tx`clock_timestamp()` : null}) returning *`;
  if (!action) throw new Error('job action insert returned no row');
  return action;
}

/** A newer agent version with the same capability asks for the same thing. */
const actionHash = (
  { operation: { capability, ...operation }, input }: JobActionRequest,
  account: JobAdmission['account'],
) =>
  requestHash({
    operation: capability ? { ...operation, capability: capability.name } : operation,
    input,
    account,
  });

/** The failed runs whose work a new run takes up: those since one last settled. */
export function failedRuns(tx: Tx, lease: JobLease) {
  return tx<{ id: string }[]>`select id from job_runs where job_id=${lease.jobId}
    and state in ('failed','fenced') and number>(select coalesce(max(number),0) from job_runs
      where job_id=${lease.jobId} and state='settled')`;
}

/**
 * A batch write belongs to its run, and a failed run's deliveries come back in a
 * new one. The same write asked again there gets the entry the failed run left,
 * so trying again never repeats it. The entry moves to the new run's intent: a
 * different request under that intent is then a conflict.
 */
async function failedRunWrite(
  tx: Tx,
  lease: JobLease,
  intent: JobActionRequest['intent'],
  hash: string,
) {
  const runs = await failedRuns(tx, lease);
  if (!runs.length) return undefined;
  const [action] = await tx<
    JobAction[]
  >`update job_actions set intent_key=${jobIntentKey(lease.runId, intent)}
    where id=(select id from job_actions
      where workspace_id=${lease.workspaceId} and job_id=${lease.jobId} and request_hash=${hash}
        and intent_key=any(${runs.map(({ id }) => jobIntentKey(id, intent))}::text[]) and status<>'failed'
      order by created_at desc limit 1 for update) returning *`;
  return action;
}

/** Whether a record write already has its entry in this run, taking over one a failed run left. */
export async function hasRecordAction(tx: Tx, lease: JobLease, request: JobActionRequest) {
  const { intent } = request;
  const [own] = await tx`select 1 from job_actions where workspace_id=${lease.workspaceId}
    and job_id=${lease.jobId} and intent_key=${jobIntentKey(lease.runId, intent)}`;
  if (own) return true;
  return (
    intent.scope === 'batch' &&
    !!(await failedRunWrite(tx, lease, intent, actionHash(request, null)))
  );
}

/** The channel a send goes out on, if it reaches a person on one. */
export function sendChannel({
  kind,
  operation,
  account_binding: account,
}: Pick<JobAction, 'kind' | 'operation' | 'account_binding'>): AutomationChannel | null {
  if (kind === 'call') return 'phone';
  if (kind === 'whatsapp') return 'whatsapp';
  return account && toolRole(account.registrationId, operation) === 'email_send' ? 'email' : null;
}

/** Refuses a send on a channel a person turned off. The job goes on and may use another. */
async function channelRefusal(
  tx: Tx,
  lease: JobLease,
  action: Parameters<typeof sendChannel>[0],
): Promise<'channel_off' | null> {
  const channel = sendChannel(action);
  return channel && (await jobChannelOff(tx, lease.workspaceId, lease.jobId, channel))
    ? 'channel_off'
    : null;
}

/** Why a send must not be admitted, or null: its channel is off, or a rule of its plan holds it. */
export async function ruleRefusal(
  tx: Tx,
  lease: JobLease,
  action: Parameters<typeof sendChannel>[0],
  ...rules: RuleChecks
) {
  return (await channelRefusal(tx, lease, action)) ?? (await sendRefusal(tx, lease, ...rules));
}
type RuleChecks =
  Parameters<typeof sendRefusal> extends [Tx, JobLease, ...infer Rest] ? Rest : never;

/** A send refused before anything was dispatched: by a plan rule, a channel turned off, or a call with no room. */
export function isRuleRefusal(action: Pick<JobAction, 'status' | 'error_code' | 'dispatch_state'>) {
  return (
    action.status === 'failed' &&
    action.dispatch_state === 'reserved' &&
    !!action.error_code &&
    SEND_REFUSALS.some((code) => code === action.error_code)
  );
}

/** Refuses a send already charged and reserved, but never dispatched, and gives its charge back. */
export async function refuseReservedSend(tx: Tx, action: JobAction, code: SendRefusal) {
  await tx`update jobs set send_count=greatest(send_count-1,0) where id=${action.job_id}`;
  const [refused] = await tx<JobAction[]>`update job_actions set status='failed',
    error_code=${code},finished_at=clock_timestamp() where id=${action.id} returning *`;
  return refused ?? action;
}

export async function chargeSend(tx: Tx, jobId: string, ceiling: number) {
  const [charged] =
    await tx`update jobs set send_count=send_count+1 where id=${jobId} and send_count<${ceiling} returning id`;
  if (!charged) throw new AppError(409, 'job_send_limit', 'the job has reached its send limit');
}

export async function readAction(
  tx: Tx,
  workspaceId: string,
  jobId: string,
  actionId: string,
  locked = false,
) {
  const [action] = await tx<JobAction[]>`select * from job_actions where workspace_id=${workspaceId}
    and job_id=${jobId} and id=${actionId} ${locked ? tx`for update` : tx``}`;
  if (!action) throw notFound('job action');
  return action;
}

export function actionOperation(action: JobAction): JobOperation {
  // The transaction that reserved this row saved a checked operation, not provider input.
  return (action.request as { operation: JobOperation }).operation;
}

export async function submitJobAction(
  tx: Tx,
  lease: JobLease,
  actionId: string,
  dispatch: JobDispatch = {},
): Promise<JobAction> {
  const initial = await readAction(tx, lease.workspaceId, lease.jobId, actionId);
  const { authority } = await admitJob(tx, lease, actionOperation(initial));
  const action = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
  if (action.status !== 'pending' || action.dispatch_state !== 'reserved')
    return { ...action, dispatchGranted: false };
  // Only the broker can record that this send started an outside thread.
  // Keep that fact with the receipt even if the family or plan later changes.
  const outside =
    authority.fence && action.kind === 'tool'
      ? await checkFamilyTool(tx, lease, action)
      : undefined;
  if (action.retry_of) {
    const [authorized] =
      await tx`select 1 from job_inbox where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
      and run_id=${lease.runId} and kind='action_retry' and payload->>'actionId'=${action.id}`;
    if (!authorized)
      throw new AppError(
        403,
        'job_retry_not_claimed',
        'this batch did not claim the authorized retry',
      );
  }
  if (action.effect_class === 'send') {
    // Turned off while it waited to go out: nothing has left yet, so it never does.
    const off = await channelRefusal(tx, lease, action);
    if (off) return { ...(await refuseReservedSend(tx, action, off)), dispatchGranted: false };
    const [conflict] =
      await tx`select 1 from job_actions where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
      and error_code='provider_thread_mismatch' limit 1`;
    if (conflict)
      throw new AppError(
        409,
        'job_thread_reconciliation_required',
        'resolve the unexpected provider thread before sending again',
      );
  }
  if (action.account_binding?.provider === 'gmail' && action.effect_class === 'send') {
    if (!dispatch.providerDraftId || !action.provider_thread_id)
      throw new AppError(
        409,
        'job_thread_required',
        'reserve the Gmail draft and its provider thread before submitting',
      );
  }
  if (
    dispatch.extensionJobId &&
    action.extension_job_id &&
    action.extension_job_id !== dispatch.extensionJobId
  )
    throw intentConflict();
  const [submitted] = await tx<
    JobAction[]
  >`update job_actions set dispatch_state='submitted',dispatch_nonce=${randomUUID()},
    dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint,dispatch_at=clock_timestamp(),
    ${outside ? tx`request=request || ${tx.json({ outsideEmails: outside })}::jsonb,` : tx``}
    provider_idempotency_key=${dispatch.providerIdempotencyKey ?? null},provider_draft_id=${dispatch.providerDraftId ?? null},
    extension_job_id=coalesce(extension_job_id,${dispatch.extensionJobId ?? null}::uuid)
    where id=${actionId} returning *`;
  if (!submitted) throw notFound('job action');
  return { ...submitted, dispatchGranted: true };
}

export async function resolveJobAction(
  tx: Tx,
  workspaceId: string,
  actionId: string,
  nonce: string,
  outcome: JobActionOutcome,
): Promise<JobAction> {
  const [ref] = await tx<
    { job_id: string }[]
  >`select job_id from job_actions where workspace_id=${workspaceId} and id=${actionId}`;
  if (!ref) throw notFound('job action');
  await lockJob(tx, workspaceId, ref.job_id);
  const action = await readAction(tx, workspaceId, ref.job_id, actionId, true);
  if (action.dispatch_nonce !== nonce || action.dispatch_state !== 'submitted')
    throw new AppError(409, 'stale_dispatch', 'the provider outcome is for a different dispatch');
  if (
    action.status === 'done' ||
    action.status === 'failed' ||
    (action.status === 'unknown' && outcome.status === 'unknown')
  )
    return action;
  const mismatch =
    outcome.providerThreadId &&
    action.provider_thread_id &&
    outcome.providerThreadId !== action.provider_thread_id;
  const [saved] = await tx<
    JobAction[]
  >`update job_actions set status=${outcome.status},result=${tx.json(jsonValue(outcome.result ?? null))},
    error_code=${mismatch ? 'provider_thread_mismatch' : (outcome.errorCode ?? null)},
    provider_message_id=coalesce(${outcome.providerMessageId ?? null},provider_message_id),
    provider_thread_id=coalesce(provider_thread_id,${outcome.providerThreadId ?? null}),finished_at=clock_timestamp()
    where id=${actionId} returning *`;
  if (!saved) throw notFound('job action');
  if (saved.status === 'done') {
    // The first send arrived after all, so a retry not yet dispatched gives its charge back.
    const [retry] =
      await tx`update job_actions set status='failed',error_code='original_send_confirmed',finished_at=clock_timestamp()
    where workspace_id=${workspaceId} and job_id=${action.job_id} and retry_of=${action.id} and status='pending' and dispatch_state='reserved' returning id`;
    if (retry)
      await tx`update jobs set send_count=greatest(send_count-1,0) where id=${action.job_id}`;
  }
  return saved;
}

export async function claimJobThread(
  tx: Tx,
  lease: JobLease,
  actionId: string,
  identity: JobThreadIdentity,
  messageIds: readonly string[] = [],
): Promise<void> {
  await lockJobAdmission(tx, lease);
  await lockJobThread(tx, lease.workspaceId, identity);
  const initial = await readAction(tx, lease.workspaceId, lease.jobId, actionId);
  const { account } = await admitJob(tx, lease, actionOperation(initial));
  const action = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
  if (
    !account ||
    jobThreadAccount(account) !== identity.accountId ||
    account.provider !== identity.provider ||
    action.effect_class !== 'send'
  )
    throw new AppError(403, 'job_account_forbidden', 'this thread is outside the job account');
  if (action.provider_thread_id && action.provider_thread_id !== identity.providerThreadId)
    throw intentConflict();
  const owner = await findJobThreadOwner(tx, lease.workspaceId, identity, messageIds);
  if (owner?.live && owner.jobId !== lease.jobId)
    throw new AppError(409, 'job_thread_owned', 'the thread belongs to a different job');
  // A thread whose job ended passes to this job, so a reply after a restart comes here (§8.2).
  await tx`insert into job_threads(workspace_id,provider,account_id,provider_thread_id,job_id,first_action_id)
    values(${lease.workspaceId},${identity.provider},${identity.accountId},${identity.providerThreadId},${lease.jobId},${actionId})
    on conflict (workspace_id,provider,account_id,provider_thread_id) do update
      set job_id=excluded.job_id,first_action_id=excluded.first_action_id
      where job_threads.job_id<>excluded.job_id`;
  await tx`update job_actions set provider_thread_id=${identity.providerThreadId} where id=${actionId}`;
}

/** One replacement per Unknown send. One that was refused before dispatch is reserved again. */
export async function reserveActionReplacement(
  tx: Tx,
  action: JobAction,
  workspaceId: string,
  maxSends: number,
  actor: Json,
) {
  await chargeSend(tx, action.job_id, maxSends);
  // outsideEmails belongs to the original send. The retry records its own at dispatch.
  const [replacement] = await tx<
    JobAction[]
  >`insert into job_actions(workspace_id,job_id,first_run_id,intent_key,kind,operation,
    request_hash,request,resolved_input,account_binding,effect_class,retry_of,created_by)
    select workspace_id,job_id,first_run_id,${JSON.stringify(['retry', action.id])},kind,operation,
      request_hash,request - 'outsideEmails',resolved_input,account_binding,effect_class,id,${tx.json(jsonValue(actor))}
    from job_actions where id=${action.id} and workspace_id=${workspaceId}
    on conflict (workspace_id,job_id,intent_key) do update set status='pending',error_code=null,finished_at=null,
      created_by=excluded.created_by,created_at=clock_timestamp() returning *`;
  if (!replacement) throw notFound('job action');
  return replacement;
}
