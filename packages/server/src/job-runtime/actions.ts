import { randomUUID } from 'node:crypto';
import { type AutomationChannel, jobIntentKey } from '@retainer/shared';
import { z } from 'zod';
import { jobChannelOff } from '../db/agent-work.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { admitJob, lockJobAdmission } from './authority.js';
import {
  findJobThreadOwner,
  lockJobThread,
  lockPlanRouting,
  routeJobDelivery,
} from './delivery.js';
import { dispatchState } from './dispatch.js';
import { checkFamilyTool } from './family-fence.js';
import { sendRefusal } from './plan-rules.js';
import { lockJob, staleLease } from './state.js';
import { toolRole } from './tool-roles.js';
import {
  agentStepSchema,
  type IntentSteps,
  type JobAction,
  type JobActionOutcome,
  type JobActionRequest,
  type JobAdmission,
  type JobAgentIntent,
  type JobDispatch,
  type JobIntent,
  type JobLease,
  type JobOperation,
  type JobRules,
  type JobThreadIdentity,
  type Json,
  jobThreadAccount,
  SEND_REFUSALS,
  type SendRefusal,
  stepSchema,
} from './types.js';
import { withoutWakes } from './wake.js';

/** The most effects one visit may have through capabilities, so a confused agent stops early. */
const VISIT_EFFECTS = 20;
/** The most writes and sends one run of an agent may ask for, over all its attempts. */
export const RUN_EFFECTS = 100;

/** The key that makes an action one of a kind in its job. */
export function intentKeyOf(runId: string, intent: JobIntent) {
  if (intent.scope === 'call') return JSON.stringify(['call', intent.actionId]);
  if (intent.scope === 'step') return JSON.stringify(['step', intent.parentId, intent.step]);
  if (intent.scope === 'context') return JSON.stringify(['context', runId]);
  return jobIntentKey(runId, intent);
}

/** Whether plan code declared this step for this operation. */
function isDeclared(
  steps: IntentSteps | null,
  { intent, operation }: Pick<JobActionRequest, 'intent' | 'operation'>,
) {
  if (intent.scope === 'call' || intent.scope === 'step' || intent.scope === 'context')
    return false;
  if (!stepSchema.safeParse(intent.step).success) return false;
  if (!intent.item || Buffer.byteLength(intent.item) > 160) return false;
  // The server names a capability's intent itself, after the capability.
  if (operation.capability) return intent.step === operation.capability.name;
  const declared = steps?.[intent.step];
  return declared?.scope === intent.scope && declared.operation === operation.operation;
}

/** Whether an agent may ask for this: its own call, or a step of a function this lease is running. */
async function isAgentIntent(
  tx: Tx,
  lease: JobLease,
  { intent, operation }: Pick<JobActionRequest, 'intent' | 'operation'>,
) {
  if (intent.scope === 'call') return true;
  if (intent.scope === 'context')
    return operation.kind === 'function' && operation.role === 'context';
  if (intent.scope !== 'step' || !agentStepSchema.safeParse(intent.step).success) return false;
  const [parent] = await tx`select 1 from job_actions where workspace_id=${lease.workspaceId}
    and job_id=${lease.jobId} and id=${intent.parentId} and kind='function' and status='pending'
    and dispatch_state='submitted' and dispatch_run_id=${lease.runId}
    and dispatch_fence=${lease.fence}::bigint`;
  return !!parent;
}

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
  const [version] = await tx<
    { intent_steps: IntentSteps | null; agent: boolean; max_sends: number }[]
  >`select v.intent_steps,v.definition is not null as agent,(j.limits->>'maxSends')::integer as max_sends from jobs j join job_plan_versions v
    on v.workspace_id=j.workspace_id and v.id=j.version_id where j.id=${lease.jobId}`;
  const { intent, operation, input } = request;
  if (
    !version ||
    operation.kind === 'record_read' ||
    // Only an agent's own call or step can be one of the runtime's tools.
    (operation.kind === 'agent_tool' && intent.scope !== 'call' && intent.scope !== 'step') ||
    !(version.agent
      ? await isAgentIntent(tx, lease, request)
      : isDeclared(version.intent_steps, request))
  ) {
    throw new AppError(422, 'invalid_intent', 'use a declared step, scope and stable item ID');
  }
  const effect =
    operation.kind === 'agent_tool'
      ? operation.effect
      : operation.kind === 'tool'
        ? admission.authority.tools.find((tool) => tool.operation === operation.operation)
            ?.effectClass
        : operation.kind === 'call' || operation.kind === 'whatsapp'
          ? 'send'
          : ['record_write', 'page_link', 'function'].includes(operation.kind)
            ? 'write'
            : 'read';
  if (!effect || (effect === 'send' && intent.scope === 'batch'))
    throw new AppError(422, 'invalid_intent', 'send intents require job scope');
  if (request.account && requestHash(request.account) !== requestHash(admission.account))
    throw intentConflict();
  const intentKey = intentKeyOf(lease.runId, intent);
  const body = { operation, input };
  const hash = request.asked ?? actionHash(request, admission.account);
  const [prior] = await tx<
    JobAction[]
  >`select * from job_actions where workspace_id=${lease.workspaceId}
    and job_id=${lease.jobId} and intent_key=${intentKey} for update`;
  // A send a plan rule refused never went out: the same intent may ask again later.
  // An agent's step keeps its first outcome, so its code takes the same path again.
  const refused = prior && intent.scope !== 'step' && isRuleRefusal(prior);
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
  if (
    !prior &&
    (intent.scope === 'call' || intent.scope === 'step') &&
    effect !== 'read' &&
    // A function is counted by what its steps do.
    operation.kind !== 'function' &&
    // A tool that changes only the assignment's own state, such as its notes or an ending.
    !(operation.kind === 'agent_tool' && operation.own) &&
    (await runEffects(tx, lease)) >= RUN_EFFECTS
  )
    throw new AppError(
      422,
      'limit_reached',
      `This run has reached its limit of ${RUN_EFFECTS} writes and sends. End it now`,
      { limit: 'effects' },
    );
  const held =
    // A write through an extension's tool reaches outside as a send does.
    (effect === 'send' || (effect === 'write' && operation.kind === 'tool')) &&
    intent.scope !== 'batch' &&
    intent.scope !== 'job' &&
    (await unresolvedPeer(tx, lease.jobId, prior?.id ?? null, request.targets ?? []));
  const reason = held
    ? 'effect_unresolved'
    : effect === 'send' && (await askedOnTheLine(tx, lease, intent))
      ? 'call_in_progress'
      : effect === 'send'
        ? ((await channelRefusal(tx, lease, {
            kind: operation.kind,
            operation: operation.operation,
            account_binding: admission.account,
          })) ??
          (await sendRefusal(tx, lease, request.rules)) ??
          (await request.refuse?.()) ??
          null)
        : null;
  const refusal = reason instanceof Date ? 'send_gap' : reason;
  const result = reason instanceof Date ? tx.json({ opensAt: reason.toISOString() }) : null;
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
        result=${result},status=${refusal ? 'failed' : 'pending'},error_code=${refusal},
        finished_at=${refusal ? tx`clock_timestamp()` : null}
      where id=${prior.id} returning *`
    : await tx<
        JobAction[]
      >`insert into job_actions(workspace_id,job_id,first_run_id,intent_key,kind,operation,
    request_hash,request,resolved_input,account_binding,effect_class,extension_job_id,created_by,
    result,status,error_code,finished_at,targets,tool,tool_call_id,id,decision_id,position,parent_id,step)
    values(${lease.workspaceId},${lease.jobId},${lease.runId},${intentKey},${operation.kind},${operation.operation},
      ${values.hash},${values.body},${values.resolved},${values.account},${effect},
      ${request.extensionJobId ?? null},${values.actor},${result},${refusal ? 'failed' : 'pending'},${refusal},
      ${refusal ? tx`clock_timestamp()` : null},${request.targets ?? []}::text[],
      ${request.call?.tool ?? null},${request.call?.id ?? null},
      ${intent.scope === 'call' ? intent.actionId : tx`uuidv7()`},
      ${intent.scope === 'call' ? intent.decisionId : null},
      ${intent.scope === 'call' ? intent.position : null},
      ${intent.scope === 'step' ? intent.parentId : null},
      ${intent.scope === 'step' ? intent.step : null}) returning *`;
  if (!action) throw new Error('job action insert returned no row');
  return action;
}

/** Keeps a call or a step that could not be reserved in its place, with the reason. */
export async function saveRefusedCall(
  tx: Tx,
  lease: JobLease,
  request: JobActionRequest & { intent: JobAgentIntent },
  code: string,
  /** What the model is told beside the code, such as which limit or who owns the thread. */
  result: Json = null,
) {
  const { intent, operation, input } = request;
  const call = intent.scope === 'call' ? intent : null;
  const step = intent.scope === 'step' ? intent : null;
  const [saved] = await tx<
    JobAction[]
  >`insert into job_actions(id,workspace_id,job_id,first_run_id,intent_key,kind,operation,
      request_hash,request,effect_class,status,error_code,result,finished_at,decision_id,position,
      tool,tool_call_id,created_by,parent_id,step)
    values(${call ? call.actionId : tx`uuidv7()`},${lease.workspaceId},${lease.jobId},${lease.runId},
      ${intentKeyOf(lease.runId, intent)},${operation.kind},${operation.operation},
      ${request.asked ?? actionHash(request, null)},${tx.json(jsonValue({ operation, input }))},'read','failed',${code},
      ${tx.json(jsonValue(result))},clock_timestamp(),${call?.decisionId ?? null},${call?.position ?? null},
      ${request.call?.tool ?? null},${request.call?.id ?? null},
      ${tx.json({ type: 'agent', id: lease.jobId })},${step?.parentId ?? null},${step?.step ?? null})
    returning *`;
  if (!saved) throw new Error('refused action insert returned no row');
  return saved;
}

/**
 * The writes and sends this run asked for, in any attempt: its model's calls and
 * the steps of its functions. Refused ones are not counted.
 */
async function runEffects(tx: Tx, lease: JobLease) {
  const [used] = await tx<{ count: number }[]>`select count(*)::int as count from job_actions
    where workspace_id=${lease.workspaceId} and job_id=${lease.jobId} and first_run_id=${lease.runId}
      and (decision_id is not null or parent_id is not null) and kind<>'function'
      and effect_class in ('write','send')
      and not (kind='agent_tool' and request->'operation' ? 'own')
      and not (status='failed' and dispatch_state='reserved')`;
  return used?.count ?? 0;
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
  return tx<{ id: string }[]>`select id from job_runs where job_id=${lease.jobId} and kind='run'
    and state in ('failed','fenced') and number>(select coalesce(max(number),0) from job_runs
      where job_id=${lease.jobId} and kind='run' and state='settled')`;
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
  >`update job_actions set intent_key=${intentKeyOf(lease.runId, intent)}
    where id=(select id from job_actions
      where workspace_id=${lease.workspaceId} and job_id=${lease.jobId} and request_hash=${hash}
        and intent_key=any(${runs.map(({ id }) => intentKeyOf(id, intent))}::text[]) and status<>'failed'
      order by created_at desc limit 1 for update) returning *`;
  return action;
}

/**
 * Whether a record write was already made in this run, taking over one a failed
 * run left. An agent's call is reserved before it is made, so a reserved entry is not one.
 */
export async function hasRecordAction(tx: Tx, lease: JobLease, request: JobActionRequest) {
  const { intent } = request;
  const [own] = await tx`select 1 from job_actions where workspace_id=${lease.workspaceId}
    and job_id=${lease.jobId} and intent_key=${intentKeyOf(lease.runId, intent)}
    and not (status='pending' and dispatch_state='reserved')`;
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
  const reason =
    (await channelRefusal(tx, lease, action)) ?? (await sendRefusal(tx, lease, ...rules));
  return reason instanceof Date ? ('send_gap' as const) : reason;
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
  return refuseReserved(tx, action, code);
}

/** Takes back an ending that was marked as done and then did not settle: a call came in between. */
export async function takeBackEnding(tx: Tx, lease: JobLease, actionId: string, code: string) {
  await admitJob(tx, lease);
  await tx`update job_actions set status='failed',error_code=${code},result=null
    where workspace_id=${lease.workspaceId} and job_id=${lease.jobId} and id=${actionId}
      and kind='agent_tool' and status='done'`;
}

/** Ends an action that was reserved and never dispatched. A send gives its charge back. */
export async function refuseReserved(tx: Tx, action: JobAction, code: string, result?: Json) {
  const [refused] = await tx<JobAction[]>`update job_actions set status='failed',
    error_code=${code},${result === undefined ? tx`` : tx`result=${tx.json(jsonValue(result))},`}finished_at=clock_timestamp() where id=${action.id} and status='pending'
    and dispatch_state='reserved' returning *`;
  if (refused?.effect_class === 'send')
    await tx`update jobs set send_count=greatest(send_count-1,0) where id=${action.job_id}`;
  return refused ?? action;
}

/**
 * Ends the steps of a function that still wait to be carried out, as the function ends without
 * them. One in an extension's queue would otherwise go out after its function has failed.
 */
export async function refuseSteps(tx: Tx, workspaceId: string, callId: string, code: string) {
  const steps = await tx<JobAction[]>`select * from job_actions
    where workspace_id=${workspaceId} and parent_id=${callId} and status='pending'
      and dispatch_state='reserved' order by id for update`;
  for (const step of steps) await refuseReserved(tx, step, code);
}

/**
 * Lets this lease dispatch an action again after another lost it. Only for what
 * is safe to repeat: an agent's turn, a function whose steps keep their own
 * entries, and a request the provider recognizes by the action's ID.
 */
export async function reopenAction(
  tx: Tx,
  lease: JobLease,
  actionId: string,
  expiredFunction?: string | null,
) {
  await admitJob(tx, lease);
  // Under the job's lock: another request may have sent it again meanwhile, or have its result.
  const now = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
  const state = dispatchState(now, lease);
  // Only the expired function dispatch that the caller just checked under
  // this lock may be replaced without changing the enclosing run's lease.
  if (
    state === 'finished' ||
    (state === 'in_flight' &&
      !(now.kind === 'function' && expiredFunction && now.dispatch_nonce === expiredFunction))
  )
    return now;
  // It has already reopened it for this lease, and may have queued it since.
  if (
    state === 'ready' &&
    now.dispatch_run_id === lease.runId &&
    String(now.dispatch_fence) === String(lease.fence)
  )
    return now;
  // The run can still be live after the function worker dies. Invalidate
  // unanswered local steps with the parent. Leave them unassigned until
  // replay checks the request hash and budget. Never replay an uncertain send.
  if (now.kind === 'function' && state === 'in_flight') {
    await tx`update job_actions set dispatch_state='reserved', dispatch_nonce=null,
      dispatch_run_id=null, dispatch_fence=null, dispatch_at=null, picked_up_at=null
      where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
        and parent_id=${actionId} and status='pending' and dispatch_state='submitted'
        and (kind in ('model','agent_tool','record_write') or (kind='tool' and effect_class='read'))`;
  }
  const [saved] = await tx<
    JobAction[]
  >`update job_actions set status='pending',dispatch_state='reserved',
    dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint,dispatch_nonce=null,
    dispatch_at=null,picked_up_at=null,error_code=null,finished_at=null,
    extension_job_id=case when effect_class='read' then null else extension_job_id end
    where workspace_id=${lease.workspaceId} and job_id=${lease.jobId} and id=${actionId} returning *`;
  if (!saved) throw notFound('job action');
  return saved;
}

/**
 * Another action of this job that may have happened and reaches the same person
 * or thing. It holds this one back whatever its wording or the run it came from,
 * until evidence settles it or a person authorizes a retry that arrives.
 */
async function unresolvedPeer(
  tx: Tx,
  jobId: string,
  actionId: string | null,
  targets: readonly string[],
) {
  if (!targets.length) return undefined;
  const [peer] = await tx<{ id: string }[]>`select a.id from job_actions a
    where a.job_id=${jobId} and (${actionId}::uuid is null or a.id<>${actionId}::uuid)
      and a.targets && ${[...targets]}::text[]
      and (a.status='unknown' or (a.status='pending' and a.dispatch_state='submitted'))
      and not exists(select 1 from job_actions r where r.workspace_id=a.workspace_id
        and r.job_id=a.job_id and r.retry_of=a.id and r.status='done')
    order by a.id limit 1`;
  return peer;
}

/**
 * Whether a person this send reaches wrote after what its decision had read
 * (agents-rebuild-step-3 §5.4), by the inbox and not by which run has it. A step
 * of a function goes by the decision that called the function.
 */
async function newerMessage(tx: Tx, action: JobAction) {
  if (!action.targets.length) return false;
  const [row] = await tx`select 1 from job_actions a
      left join job_actions call on call.workspace_id=a.workspace_id and call.id=a.parent_id
      join job_decisions d on d.workspace_id=a.workspace_id
        and d.id=coalesce(a.decision_id,call.decision_id)
      join job_inbox i on i.workspace_id=a.workspace_id and i.job_id=a.job_id
        and i.kind in ('message','answer') and i.seq>d.inbox_seq
    where a.id=${action.id} and (i.payload->'targets' ?| a.targets
      or exists(select 1 from event_links l where l.workspace_id=i.workspace_id
        and l.event_id=(i.payload->>'eventId')::uuid and l.link='participant'
        and ('email:' || l.handle=any(a.targets) or 'record:' || l.record_id=any(a.targets))))
    limit 1`;
  return !!row;
}

/**
 * Whether a send is asked for on the phone (agents-rebuild-step-3 §6.4): by the
 * speaker, or by a function it called, also when a later run carries that on.
 */
async function askedOnTheLine(tx: Tx, { workspaceId, runId }: JobLease, intent: JobIntent) {
  const [row] = await tx`select 1 from job_runs r where r.workspace_id=${workspaceId}
    and r.kind='call' and r.id=${
      intent.scope === 'step'
        ? tx`(select first_run_id from job_actions where id=${intent.parentId})`
        : runId
    }`;
  return !!row;
}

/** Whether the assignment is on the phone with someone this send reaches. */
async function onTheLineWith(tx: Tx, { workspaceId }: JobLease, action: JobAction) {
  const [row] = await tx`select 1 from job_runs where workspace_id=${workspaceId}
    and job_id=${action.job_id} and kind='call' and state='leased'
    and (${action.kind === 'call'} or targets && ${action.targets}::text[])`;
  return !!row;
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
  rules?: JobRules,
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
  const peer = await unresolvedPeer(tx, action.job_id, action.id, action.targets);
  // One call of a function at a time: a new one would repeat the steps the open one finished.
  if (peer && action.kind === 'function')
    return {
      ...(await refuseReserved(tx, action, 'continued', { actionId: peer.id })),
      dispatchGranted: false,
    };
  if (peer)
    return { ...(await refuseReserved(tx, action, 'effect_unresolved')), dispatchGranted: false };
  if (action.effect_class === 'send') {
    // Turned off while it waited to go out: nothing has left yet, so it never does.
    const off = rules
      ? await ruleRefusal(tx, lease, action, rules, { checkGap: false })
      : await channelRefusal(tx, lease, action);
    if (off) return { ...(await refuseReservedSend(tx, action, off)), dispatchGranted: false };
    if (await onTheLineWith(tx, lease, action))
      return { ...(await refuseReserved(tx, action, 'call_in_progress')), dispatchGranted: false };
    if (await newerMessage(tx, action))
      return { ...(await refuseReserved(tx, action, 'unread_events')), dispatchGranted: false };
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
    dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint,dispatch_at=clock_timestamp(),picked_up_at=null,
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
  /** False when the run that settles it shows the result to its own model. */
  tell = true,
): Promise<JobAction> {
  const [ref] = await tx<
    {
      job_id: string;
      plan_id: string;
      agent: boolean;
      kind: string;
      late: boolean;
      held: boolean;
    }[]
  >`select a.job_id,j.plan_id,j.plan_kind='agent' as agent,a.kind,
      a.kind='function' and a.decision_id is not null and not a.request->'operation' ? 'role'
        and (a.dispatch_run_id<>a.first_run_id or a.request ? 'told') as late,
      exists(select 1 from job_actions c where c.id=a.parent_id and c.status='unknown'
        and c.request->'operation'->>'role'='routine') as held from job_actions a
    join jobs j on j.workspace_id=a.workspace_id and j.id=a.job_id
    where a.workspace_id=${workspaceId} and a.id=${actionId}`;
  if (!ref) throw notFound('job action');
  // Telling an assignment takes its agent's routing lock, which comes before the job's.
  const tells = tell && ref.agent && ref.kind !== 'agent_tool' && outcome.status !== 'unknown';
  if (tells) await lockPlanRouting(tx, workspaceId, ref.plan_id);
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
    ${
      // Its model is told now that the function is not finished, and once more when it is.
      ref.kind === 'function' && outcome.status === 'unknown'
        ? tx`,request=request || '{"told":true}'::jsonb`
        : tx``
    }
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
  // A provider that names the thread as it accepts the send: the thread is the assignment's
  // from here on, so a reply on it reaches the assignment (agents-rebuild-step-1 §6.1).
  const account = saved.account_binding;
  if (
    ref.agent &&
    saved.status === 'done' &&
    saved.effect_class === 'send' &&
    saved.provider_thread_id &&
    account
  )
    await tx`insert into job_threads(workspace_id,provider,account_id,provider_thread_id,job_id,first_action_id,account_binding)
      values(${workspaceId},${account.provider},${jobThreadAccount(account)},${saved.provider_thread_id},
        ${saved.job_id},${saved.id},${tx.json(jsonValue(account))}) on conflict do nothing`;
  if (outcome.modelUsd)
    await tx`update job_runs set model_usd=model_usd+${outcome.modelUsd}::numeric
      where workspace_id=${workspaceId} and id=${action.dispatch_run_id}`;
  // A function that ended after its model had moved on tells it, once. So does a step of a
  // routine's call that stopped: the run that stopped with it may be ending.
  if (tells && (action.status === 'unknown' || ref.late || ref.held))
    await tellResolved(tx, workspaceId, ref.plan_id, saved);
  return saved;
}

/**
 * The routine whose call this is, or whose call this step belongs to, and that call. A step
 * left by a call that ended, as when a member dropped it, belongs to nobody but the model.
 */
async function routineOf(
  tx: Tx,
  workspaceId: string,
  { id, kind, parent_id: parentId }: JobAction,
) {
  const callId = kind === 'function' ? id : parentId;
  if (!callId) return undefined;
  const [call] = await tx<{ name: string; callId: string }[]>`
    select operation as name,id as "callId" from job_actions where workspace_id=${workspaceId}
      and id=${callId} and request->'operation'->>'role'='routine'
      and (id=${id} or status in ('pending','unknown'))`;
  return call && { ...call };
}

/**
 * Refuses a reserved action nobody is waiting on, unless it was refused already, and tells the
 * assignment. The caller holds the agent's routing lock and the job's.
 */
export async function refuseTold(tx: Tx, lease: JobLease, actionId: string, code: string) {
  const [job] = await tx<{ plan_id: string }[]>`select plan_id from jobs
    where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
  if (!job) throw staleLease();
  const now = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
  const refused = await refuseReserved(tx, now, code);
  if (refused.status === 'failed') await tellResolved(tx, lease.workspaceId, job.plan_id, refused);
}

/** An assignment learns once that an action it could not account for has a result. */
async function tellResolved(tx: Tx, workspaceId: string, planId: string, action: JobAction) {
  const routine = await routineOf(tx, workspaceId, action);
  await routeJobDelivery(tx, workspaceId, {
    planId,
    sourceKind: 'resolved',
    sourceScope: action.job_id,
    sourceId: action.id,
    kind: 'resolved',
    payload: {
      actionId: action.id,
      status: action.status,
      result: action.result,
      ...(action.error_code && { errorCode: action.error_code }),
      // The routine's own call takes it from here, not the model.
      ...(routine && { routine }),
    },
    jobIds: [action.job_id],
  });
}

/**
 * Settles an action nobody could account for, on a person's word or the agent's
 * own check: it arrived, it did not, or it is dropped. No dispatch is behind it,
 * so no nonce is asked for. The assignment is told unless it settled it itself.
 */
export async function settleUnknownAction(
  tx: Tx,
  workspaceId: string,
  jobId: string,
  actionId: string,
  outcome: { status: 'done' | 'failed'; errorCode?: string; evidence: Json },
  tell = true,
): Promise<JobAction> {
  const [job] = await tx<{ plan_id: string }[]>`select plan_id from jobs
    where workspace_id=${workspaceId} and id=${jobId}`;
  if (!job) throw notFound('job action');
  const asked = await readAction(tx, workspaceId, jobId, actionId);
  // A routine's call is never carried on by the model's run, so it gets its own delivery.
  const tells = tell || !!(await routineOf(tx, workspaceId, asked));
  if (tells) await lockPlanRouting(tx, workspaceId, job.plan_id);
  await lockJob(tx, workspaceId, jobId);
  const action = await readAction(tx, workspaceId, jobId, actionId, true);
  if (action.kind === 'function')
    throw new AppError(
      409,
      'settle_the_steps',
      'A function call goes on by itself once its steps are settled. Settle the unknown step, or let a member drop the call.',
    );
  // A request the worker lost is unknown too, even before its run is fenced. One a live
  // lease is still waiting on is not: its result is on the way.
  const inFlight = await isInFlight(tx, action);
  if (dispatchState(action, inFlight) !== 'unknown')
    throw new AppError(
      409,
      'action_not_unknown',
      'only an action with an unknown result can be resolved',
      {
        status: action.status,
        ...(inFlight && {
          hint: 'It is still being carried out. Try again when its run has ended.',
        }),
      },
    );
  const [saved] = await tx<JobAction[]>`update job_actions set status=${outcome.status},
    error_code=${outcome.status === 'failed' ? (outcome.errorCode ?? 'not_done') : null},
    result=${tx.json(jsonValue({ resolved: outcome.evidence, before: action.result }))},
    request=request || '{"settled":true}'::jsonb,
    finished_at=clock_timestamp() where id=${actionId} returning *`;
  if (!saved) throw notFound('job action');
  // It did not go out after all, so its charge comes back.
  if (saved.status === 'failed' && saved.effect_class === 'send')
    await tx`update jobs set send_count=greatest(send_count-1,0) where id=${jobId}`;
  if (tells) await tellResolved(tx, workspaceId, job.plan_id, saved);
  return saved;
}

/** Whether a live lease is still carrying out what it submitted. */
export async function isInFlight(tx: Tx, action: JobAction) {
  if (action.status !== 'pending' || action.dispatch_state !== 'submitted') return false;
  const [live] = await tx`select 1 from job_runs where id=${action.dispatch_run_id}
    and fence=${action.dispatch_fence}::bigint and state='leased' and lease_until>clock_timestamp()`;
  return !!live;
}

/**
 * Ends a function call for good that no lease is running (agents-rebuild-step-2
 * §6.3). Steps that never left are cancelled. A step whose result is unknown
 * stays an open item of its own, and keeps holding back what it held.
 * The caller holds the plan's routing lock and the job's.
 */
export async function dropFunctionCall(
  tx: Tx,
  workspaceId: string,
  planId: string,
  action: JobAction,
): Promise<JobAction> {
  await refuseSteps(tx, workspaceId, action.id, 'dropped');
  const [dropped] = await tx<
    JobAction[]
  >`update job_actions set status='failed',error_code='dropped',
    finished_at=clock_timestamp() where workspace_id=${workspaceId} and id=${action.id} returning *`;
  if (!dropped) throw notFound('job action');
  await tellResolved(tx, workspaceId, planId, dropped);
  return dropped;
}

/**
 * Ends the function calls a finished job leaves open, as closing it would: nothing carries them
 * on. A routine whose delivery still gets its run keeps its call.
 */
export async function endOpenCalls(tx: Tx, workspaceId: string, jobId: string) {
  const calls = await tx<{ id: string }[]>`select id from job_actions a
    where workspace_id=${workspaceId} and job_id=${jobId} and kind='function'
      and status in ('pending','unknown') and not exists(select 1 from job_inbox i
        where i.workspace_id=a.workspace_id and i.job_id=a.job_id and i.handled_at is null
          and i.run_id is null and (i.payload->'routine'->>'callId'=a.id::text
            or a.tool_call_id='delivery:'||i.id))
    order by id for update`;
  for (const { id } of calls) {
    await refuseSteps(tx, workspaceId, id, 'job_closed_before_dispatch');
    await tx`update job_actions set status='failed',error_code='job_closed_before_dispatch',
      finished_at=clock_timestamp() where workspace_id=${workspaceId} and id=${id}`;
  }
}

/**
 * Finishes a write to Retainer's own data in the transaction that makes it, so a
 * recovery returns the exact result even when the response is lost.
 */
export async function completeLocalWrite(
  tx: Tx,
  lease: JobLease,
  actionId: string,
  nonce: string,
  result: unknown,
  batchIndex?: number,
) {
  // The write may fire a watch of another assignment of this agent as it commits.
  // That takes the agent's routing lock, which comes before any job's.
  const [job] = await tx<{ plan_id: string }[]>`select plan_id from jobs
    where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
  if (!job) throw staleLease();
  await lockPlanRouting(tx, lease.workspaceId, job.plan_id);
  await admitJob(tx, lease);
  const [action] = await tx<{ status: string }[]>`select status from job_actions
    where workspace_id=${lease.workspaceId} and job_id=${lease.jobId} and id=${actionId}
      and dispatch_state='submitted' and dispatch_run_id=${lease.runId}
      and dispatch_fence=${lease.fence}::bigint and dispatch_nonce=${nonce} for update`;
  if (!action || action.status === 'failed' || action.status === 'unknown') throw staleLease();
  if (batchIndex !== undefined) {
    const saved = await tx`update job_actions set result=${tx.json(jsonValue(result))}
      where id=${actionId} and status='pending' and coalesce(jsonb_array_length(result->'results'),0)<=${batchIndex} returning id`;
    if (!saved.length) throw staleLease();
    return;
  }
  if (action.status === 'pending')
    await tx`update job_actions set status='done',result=${tx.json(jsonValue(result))},
      finished_at=clock_timestamp() where id=${actionId}`;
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
  await tx`insert into job_threads(workspace_id,provider,account_id,provider_thread_id,job_id,first_action_id,account_binding)
    values(${lease.workspaceId},${identity.provider},${identity.accountId},${identity.providerThreadId},${lease.jobId},${actionId},
      ${tx.json(jsonValue(account))})
    on conflict (workspace_id,provider,account_id,provider_thread_id) do update
      set job_id=excluded.job_id,first_action_id=excluded.first_action_id,account_binding=excluded.account_binding
      where job_threads.job_id<>excluded.job_id`;
  await tx`update job_actions set provider_thread_id=${identity.providerThreadId} where id=${actionId}`;
}

/** What a check of an effect came to: it was refused, or what it would have returned. */
export type Rehearsal = { refused: JobAction } | { result: Json };
/** Undoes what a rehearsal did. */
class Undo extends Error {
  constructor(readonly result: Json) {
    super('undone');
  }
}

/**
 * An effect of a test (agents-rebuild-step-4 §5.3). `rehearse` does what the real one does up
 * to where it would leave Retainer, so it meets every refusal the real one would. All of it is
 * undone, and the action keeps what was asked for as a proposal. The transaction goes on, so
 * whoever the effect would have woken once committed is not woken either.
 */
export async function holdAction(
  tx: Tx,
  lease: JobLease,
  actionId: string,
  rehearse: (tx: Tx) => Promise<Rehearsal>,
): Promise<JobAction> {
  let result: Json;
  try {
    return (await tx.savepoint(async (sp) => {
      const outcome = await withoutWakes(() => rehearse(sp as unknown as Tx));
      if ('refused' in outcome) return outcome.refused;
      throw new Undo(outcome.result);
    })) as JobAction;
  } catch (error) {
    if (!(error instanceof Undo)) throw error;
    result = error.result;
  }
  await admitJob(tx, lease);
  const now = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
  if (now.status !== 'pending') return now;
  const [held] = await tx<JobAction[]>`update job_actions set status='done',held=true,
    result=${tx.json(jsonValue(result))},dispatch_state='reserved',dispatch_nonce=null,
    dispatch_run_id=null,dispatch_fence=null,dispatch_at=null,finished_at=clock_timestamp()
    where id=${actionId} returning *`;
  if (!held) throw notFound('job action');
  return held;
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

/** Marks actions somebody was told are unknown, so that their result is an event once it is known. */
export const markTold = (tx: Tx, workspaceId: string, ids: readonly string[]) =>
  tx`update job_actions set request=request || '{"told":true}'::jsonb
    where workspace_id=${workspaceId} and id=any(${[...ids]}::uuid[])`;
