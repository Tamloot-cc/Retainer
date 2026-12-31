import type { Actor, JobRecordFilter } from '@retainer/shared';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { promptingDelivery } from './rules.js';
import { closeJob, fenceJobRun, isLiveJob, scheduleUnread } from './state.js';
import {
  type DeliveryKind,
  type DeliveryReceipt,
  type JobAuthority,
  type JobDeliverySource,
  type JobInput,
  type JobLimits,
  type JobTest,
  type JobThreadIdentity,
  type JobView,
  type KeyMode,
  liveJobStates,
  type RecordTransition,
  type TriggerSource,
} from './types.js';
import { wakeAgents } from './wake.js';

type ReceiptIdentity = {
  planId: string;
  sourceKind: string;
  sourceScope: string;
  sourceId: string;
};
type ReceiptRow = {
  id: string;
  agent_id: string;
  disposition: DeliveryReceipt['disposition'];
  result_assignment_id: string | null;
  result_action_id: string | null;
  request_hash: string;
};
const receipt = (row: ReceiptRow): DeliveryReceipt => ({
  id: row.id,
  planId: row.agent_id,
  disposition: row.disposition,
  jobId: row.result_assignment_id,
  actionId: row.result_action_id,
});

export async function lockJobConfiguration(tx: Tx, workspaceId: string, exclusive = false) {
  if (exclusive) await tx`select pg_advisory_xact_lock(21435,hashtext(${workspaceId}))`;
  else await tx`select pg_advisory_xact_lock_shared(21435,hashtext(${workspaceId}))`;
}

/** Message imports and provider thread claims serialize on this account-scoped key. */
export async function lockJobThread(
  tx: Tx,
  workspaceId: string,
  { provider, accountId, providerThreadId }: JobThreadIdentity,
) {
  const key = JSON.stringify([workspaceId, provider, accountId, providerThreadId]);
  await tx`select pg_advisory_xact_lock(21437,hashtext(${key}))`;
}

/** The positional form keeps existing source adapters on the same lock during integration. */
export function lockThread(
  tx: Tx,
  workspaceId: string,
  provider: string,
  account: string,
  thread: string,
) {
  return lockJobThread(tx, workspaceId, {
    provider,
    accountId: account,
    providerThreadId: thread,
  });
}

/** Serializes distinct input paths for the same plan without a workspace-global queue lock. */
export async function lockPlanRouting(tx: Tx, workspaceId: string, planId: string) {
  await tx`select pg_advisory_xact_lock(21436,hashtext(${`${workspaceId}:${planId}`}))`;
}

export async function findReceipt(tx: Tx, workspaceId: string, key: ReceiptIdentity, hash: string) {
  const [row] = await tx<
    ReceiptRow[]
  >`select * from assignment_delivery_receipts where workspace_id=${workspaceId}
    and agent_id=${key.planId} and source_kind=${key.sourceKind} and source_scope=${key.sourceScope} and source_id=${key.sourceId}`;
  if (!row) return;
  if (row.request_hash !== hash)
    throw new AppError(
      409,
      'idempotency_conflict',
      'this delivery key already belongs to a different request',
    );
  return receipt(row);
}

export async function saveReceipt(
  tx: Tx,
  workspaceId: string,
  key: ReceiptIdentity,
  hash: string,
  disposition: DeliveryReceipt['disposition'],
  jobId: string | null = null,
  actionId: string | null = null,
  ignoredReason: string | null = null,
) {
  const [row] = await tx<
    ReceiptRow[]
  >`insert into assignment_delivery_receipts(workspace_id,agent_id,source_kind,source_scope,source_id,
    request_hash,disposition,result_assignment_id,result_action_id,ignored_reason)
    values(${workspaceId},${key.planId},${key.sourceKind},${key.sourceScope},${key.sourceId},${hash},${disposition},${jobId},${actionId},${ignoredReason}) returning *`;
  if (!row) throw new Error('job receipt insert returned no row');
  return receipt(row);
}

export async function appendJobInbox(
  tx: Tx,
  workspaceId: string,
  job: JobView,
  accepted: DeliveryReceipt,
  kind: DeliveryKind,
  payload: JobInput,
  cause: readonly string[] = [],
  causeDepth = 0,
) {
  if (kind === 'start' && payload.focusRecordId === null) {
    const { focusRecordId: _absent, ...withoutFocus } = payload;
    payload = withoutFocus;
  }
  // A person's or an outside delivery is claimed ahead of timers and trigger starts (§11.4).
  // So is a finished call, also one nobody answered: whoever placed it waits to hear.
  const urgent = kind === 'call' || promptingDelivery(kind, payload);
  const [sequence] = await tx<
    { seq: string }[]
  >`update assignments set next_inbox_seq=next_inbox_seq+1,
    next_run_at=greatest(retry_after,least(next_run_at,clock_timestamp())),
    urgent_at=case when ${urgent} then coalesce(urgent_at,clock_timestamp()) else urgent_at end
    where id=${job.id} and workspace_id=${workspaceId} returning next_inbox_seq::text as seq`;
  if (!sequence) throw new Error('job inbox sequence unavailable');
  await tx`insert into assignment_inbox(workspace_id,agent_id,assignment_id,receipt_id,seq,kind,payload,cause,cause_depth)
    values(${workspaceId},${job.agent_id},${job.id},${accepted.id},${sequence.seq}::bigint,${kind},
      ${tx.json(jsonValue({ ...payload, ...(kind === 'start' ? { receiptId: accepted.id } : {}) }))},${tx.json([...cause])},${causeDepth})`;
  // A run that holds the assignment wakes it when it ends.
  if (!(await scheduleUnread(tx, job))) wakeAgents(workspaceId, job.id);
}

export const deliveryRead = () =>
  new AppError(409, 'job_delivery_read', 'the agent already continued with this');

/**
 * Removes a person's own delivery that no run ever claimed, so it can be sent
 * again. A failed run hands its deliveries back unclaimed, but it read them.
 */
export async function withdrawJobDelivery(
  tx: Tx,
  workspaceId: string,
  job: JobView,
  source: { id: string; kind: 'note' | 'answer'; scope: string; sourceId?: string },
) {
  // Its inbox row goes with the receipt. The job row is locked, so no run can claim it meanwhile.
  // A run claims everything waiting, so one claimed after this arrived has read it.
  const [removed] = await tx`delete from assignment_delivery_receipts r
    where r.workspace_id=${workspaceId} and r.agent_id=${job.agent_id}
      and r.source_kind=${source.kind} and r.source_scope=${source.scope}
      and r.id=${source.id} and ${source.sourceId ? tx`r.source_id=${source.sourceId}` : tx`true`}
      and ${isLiveJob(job.state)}
      and exists (select 1 from assignment_inbox i where i.workspace_id=r.workspace_id and i.assignment_id=${job.id}
        and i.receipt_id=r.id and i.run_id is null and i.handled_at is null
        and not exists (select 1 from assignment_runs run where run.workspace_id=i.workspace_id
          and run.assignment_id=i.assignment_id and run.kind='run' and run.claimed_at>=i.received_at)) returning r.id`;
  if (!removed) throw deliveryRead();
  await tx`update assignments set next_run_at=null,urgent_at=null where workspace_id=${workspaceId} and id=${job.id}
    and failing_since is null and not exists (select 1 from assignment_inbox i where i.workspace_id=${workspaceId} and i.assignment_id=${job.id}
      and i.run_id is null and i.handled_at is null)
    and not exists (select 1 from assignment_runs r where r.workspace_id=${workspaceId} and r.assignment_id=${job.id}
      and r.kind='run' and r.state in ('leased','retry_due'))`;
}

/** A chain of job effects stops at this depth (assignments.md §9). */
export const MAX_CAUSE_DEPTH = 8;

/** Whether a delivery comes from the plan's own effects, or from a chain too deep to follow. */
export function causeLoops(planId: string, cause?: readonly string[], depth?: number) {
  return !!cause?.includes(planId) || (depth ?? 0) >= MAX_CAUSE_DEPTH;
}

export async function routeJobDelivery(
  tx: Tx,
  workspaceId: string,
  source: JobDeliverySource,
): Promise<DeliveryReceipt> {
  await lockPlanRouting(tx, workspaceId, source.planId);
  // Recipients are routing decisions. A replay can arrive after some have ended.
  const hash = requestHash({ kind: source.kind, payload: source.payload });
  const prior = await findReceipt(tx, workspaceId, source, hash);
  if (prior) return prior;
  const recipients = await tx<
    JobView[]
  >`select * from assignments where workspace_id=${workspaceId} and agent_id=${source.planId}
    and id=any(${[...source.jobIds]}::uuid[]) and state in ('running','waiting','needs_you') order by id for update`;
  const eligible = causeLoops(source.planId, source.cause, source.causeDepth) ? [] : recipients;
  const accepted = await saveReceipt(
    tx,
    workspaceId,
    source,
    hash,
    eligible.length ? 'delivered' : 'ignored',
    eligible[0]?.id ?? null,
  );
  for (const job of eligible)
    await appendJobInbox(
      tx,
      workspaceId,
      job,
      accepted,
      source.kind,
      source.payload,
      source.cause,
      source.causeDepth,
    );
  return accepted;
}

export async function createJob(
  tx: Tx,
  workspaceId: string,
  input: {
    planId: string;
    versionId: string;
    keyMode: KeyMode;
    focusRecordId: string | null;
    input: JobInput;
    authority: JobAuthority;
    limits: JobLimits;
    startedBy: Actor;
    unavailable?: string;
    test?: JobTest | undefined;
  },
) {
  const [job] = await tx<JobView[]>`with timing as (
    select clock_timestamp() as requested_at
  )
  insert into assignments(workspace_id,agent_id,version_id,key_mode,about_id,
    input,state,authority,started_by,started_at,expires_at,limits,state_reason,failing_since,test)
    select ${workspaceId},${input.planId},${input.versionId},${input.keyMode},${input.focusRecordId},
      ${tx.json(jsonValue(input.input))},${input.unavailable ? 'waiting' : 'running'},
      ${tx.json(jsonValue(input.authority))},${tx.json(jsonValue(input.startedBy))},requested_at,
      requested_at+${input.limits.maxDays}*interval '24 hours',
      ${tx.json(jsonValue(input.limits))},${input.unavailable ?? null},
      ${input.unavailable ? tx`requested_at` : null},
      ${input.test ? tx.json(jsonValue(input.test)) : null}::jsonb
    from timing returning *`;
  if (!job) throw new Error('job insert returned no row');
  return job;
}

export async function findLiveRecordJob(
  tx: Tx,
  workspaceId: string,
  planId: string,
  focus: string | null,
) {
  if (!focus) return;
  const [job] = await tx<
    JobView[]
  >`select * from assignments where workspace_id=${workspaceId} and agent_id=${planId}
    and about_id=${focus} and key_mode='record' and state in ('running','waiting','needs_you') for update`;
  return job;
}

/** Whether agents' triggers see what happens. Off, nothing is captured for them (step 2 §8.6). */

/** What an agent's trigger is told to watch in a record change. A field left out has no value. */
function entersValue(source: ChangeTrigger['source_spec'], change: RecordTransition) {
  if (!source.fieldKey) return true;
  const [before, after] = [change.before, change.after].map((data) =>
    requestHash(data[source.fieldKey as string] ?? null),
  );
  if (before === after) return false;
  return source.enteredValue === undefined || after === requestHash(source.enteredValue);
}

/**
 * Keeps a new incoming email that no live job owns for the agent that answers
 * new email (agents-rebuild-step-2 §8.3). The importer holds its thread. False
 * when no agent does, or its trigger was turned on after the email arrived.
 */
export async function captureIncomingEmail(
  tx: Tx,
  workspaceId: string,
  email: { installationId: string; eventId: string; receivedAt: Date },
): Promise<boolean> {
  const [row] = await tx`insert into agent_trigger_occurrences(workspace_id,agent_id,version_id,
      trigger_id,key_mode,event_id,cause,cause_depth)
    select t.workspace_id,t.agent_id,p.active_version_id,t.id,t.key_mode,
      ${email.eventId},'[]'::jsonb,0
    from agent_triggers t join agents p on p.workspace_id=t.workspace_id and p.id=t.agent_id
    where t.workspace_id=${workspaceId} and t.status='enabled' and t.source_kind='email'
      and t.source_spec->>'accountId'=${email.installationId} and t.enabled_at<=${email.receivedAt}
      and p.status in ('active','paused') and p.active_version_id is not null
    returning id`;
  if (row) wakeAgents(workspaceId);
  return !!row;
}

/** An inbox installed again starts no work for what it received while it was not installed. */
export const restartEmailTriggers = (tx: Tx, workspaceId: string, installationId: string) =>
  tx`update agent_triggers set enabled_at=clock_timestamp(),updated_at=clock_timestamp()
    where workspace_id=${workspaceId} and source_kind='email' and status<>'disabled'
      and source_spec->>'accountId'=${installationId}`;

/** The scope of the receipt an occurrence gets, whose source is its ID. */
export const OCCURRENCES = 'agent_trigger_occurrences';

type ChangeTrigger = {
  id: string;
  agent_id: string;
  version_id: string;
  key_mode: KeyMode;
  source_spec: Extract<TriggerSource, { kind: 'record_change' }>;
};

/** Keeps a change whose filter could not be checked, as one that started nothing. */
async function captureUnchecked(
  tx: Tx,
  workspaceId: string,
  trigger: ChangeTrigger,
  change: RecordTransition,
) {
  const [row] = await tx<
    { id: string }[]
  >`insert into agent_trigger_occurrences(workspace_id,agent_id,
      version_id,trigger_id,about_id,key_mode,cause,cause_depth,routed_at)
    values(${workspaceId},${trigger.agent_id},${trigger.version_id},${trigger.id},
      ${change.recordId},${trigger.key_mode},${tx.json([...change.cause])},
      ${change.causeDepth},clock_timestamp()) returning id`;
  if (!row) throw new Error('an occurrence insert returned no row');
  await saveReceipt(
    tx,
    workspaceId,
    {
      planId: trigger.agent_id,
      sourceKind: 'record_change',
      sourceScope: OCCURRENCES,
      sourceId: row.id,
    },
    requestHash({ trigger: trigger.id }),
    'ignored',
    null,
    null,
    'filter_unchecked',
  );
}

/**
 * The record writer holds the shared assignments configuration lock from before its
 * record locks through commit. Capture uses that same transaction before feed
 * publication takes the change counter. Approval takes the exclusive lock.
 */
export async function captureJobTransitions(
  tx: Tx,
  workspaceId: string,
  changes: readonly RecordTransition[],
  matches: (tx: Tx, recordId: string, filter: JobRecordFilter) => Promise<boolean>,
): Promise<void> {
  if (!changes.length) return;
  /**
   * Whether the change left the record matching an agent's filter. A filter that no longer fits
   * the record type is captured, and the start blocks its trigger. One the database could not
   * check starts nothing, and the trigger's activity says so. Neither fails the write.
   */
  const fits = (source: ChangeTrigger['source_spec'], recordId: string) => {
    const { filter } = source;
    if (!filter) return true;
    return tx
      .savepoint((sp) => matches(sp as unknown as Tx, recordId, filter))
      .catch((error: unknown) => (error instanceof AppError ? true : ('unchecked' as const)));
  };
  const triggers = await tx<
    ChangeTrigger[]
  >`select t.id,t.agent_id,t.key_mode,t.source_spec,v.id as version_id
    from agent_triggers t join agents p on p.workspace_id=t.workspace_id and p.id=t.agent_id
    join agent_versions v on v.workspace_id=p.workspace_id and v.agent_id=p.id and v.id=p.active_version_id
    where t.workspace_id=${workspaceId} and t.status='enabled' and t.source_kind='record_change'
    and v.definition is not null
    and t.source_spec->>'objectTypeId'=any(${[...new Set(changes.map((change) => change.objectTypeId))]}::text[])
    order by t.agent_id,t.id`;
  for (const change of changes) {
    if (change.causeDepth >= MAX_CAUSE_DEPTH) continue;
    const matched = new Map<string, ChangeTrigger>();
    for (const trigger of triggers) {
      const source = trigger.source_spec;
      if (
        change.cause.includes(trigger.agent_id) ||
        source.objectTypeId !== change.objectTypeId ||
        source.operation !== change.operation
      )
        continue;
      const fit = entersValue(source, change) && (await fits(source, change.recordId));
      if (fit === true) matched.set(trigger.id, trigger);
      if (fit === 'unchecked') await captureUnchecked(tx, workspaceId, trigger, change);
    }
    for (const trigger of matched.values()) {
      await tx`insert into agent_trigger_occurrences(workspace_id,agent_id,version_id,trigger_id,
          about_id,key_mode,cause,cause_depth)
        values(${workspaceId},${trigger.agent_id},${trigger.version_id},${trigger.id},
          ${change.recordId},${trigger.key_mode},${tx.json([...change.cause])},${change.causeDepth})`;
      wakeAgents(workspaceId);
    }
  }
}

export async function stopJobsForRecords(
  tx: Tx,
  workspaceId: string,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  const matches = await tx<JobView[]>`select * from assignments where workspace_id=${workspaceId}
    and about_id=any(${[...ids]}::uuid[]) and state in ('running','waiting','needs_you') order by id for update`;
  for (const job of matches) await closeJob(tx, job, 'stopped', 'focus_deleted');
}

export async function moveJobsForRecord(
  tx: Tx,
  workspaceId: string,
  from: string,
  to: string,
): Promise<void> {
  const matches = await tx<JobView[]>`select * from assignments where workspace_id=${workspaceId}
    and about_id=any(${[from, to]}::uuid[]) and state in ('running','waiting','needs_you') order by id for update`;
  const occupied = new Set(
    matches
      .filter((job) => job.about_id === to && job.key_mode === 'record')
      .map((job) => job.agent_id),
  );
  for (const job of matches) {
    if (job.about_id !== from) continue;
    if (job.key_mode === 'record' && occupied.has(job.agent_id)) {
      await closeJob(tx, job, 'stopped', 'focus_merged_into_active_job');
      continue;
    }
    await tx`update assignments set about_id=${to} where id=${job.id}`;
    await tx`update assignment_questions set record_id=${to} where assignment_id=${job.id} and closed_at is null`;
    await fenceJobRun(tx, { ...job, about_id: to }, 'focus_merged', true);
  }
}

type JobThreadOwner = {
  jobId: string;
  planId: string;
  live: boolean;
  focusRecordId: string | null;
  outside: boolean;
  /** The owner is an agent's assignment, which reads incoming mail as a `message`. */
  agent: boolean;
};

/**
 * The job that owns a provider thread. A job that starts a thread may learn only
 * its message's ID from the provider. The source then lists that message in the
 * thread, so `messageIds`, the messages known to be in it, name the job too.
 */
export async function findJobThreadOwner(
  tx: Tx,
  workspaceId: string,
  { provider, accountId, providerThreadId }: JobThreadIdentity,
  messageIds: readonly string[] = [],
) {
  const [row] = await tx<JobThreadOwner[]>`
    select j.id as "jobId",j.agent_id as "planId",j.state=any(${[...liveJobStates]}::text[]) as live,
      j.about_id as "focusRecordId",true as agent,
      coalesce(bool_or(a.request ? 'outsideEmails') over (partition by j.id),false) as outside
    from (
      select assignment_id,0 as rank,first_action_id as action_id from assignment_threads
      where workspace_id=${workspaceId} and provider=${provider} and account_id=${accountId}
        and provider_thread_id=${providerThreadId}
      union all
      select assignment_id,1,id from assignment_actions
      where workspace_id=${workspaceId} and provider_message_id=any(${[...messageIds]}::text[])
        and account_binding->>'provider'=${provider}
        and coalesce(account_binding->>'connectionId',account_binding->>'installationId')=${accountId}
    ) t join assignments j on j.workspace_id=${workspaceId} and j.id=t.assignment_id
    left join assignment_actions a on a.workspace_id=j.workspace_id and a.id=t.action_id
    order by live desc,t.rank,t.action_id limit 1`;
  return row;
}
