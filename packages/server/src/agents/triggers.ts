import {
  type Actor,
  type AgentDefinition,
  type AgentTrigger,
  type AgentTriggerActivity,
  type AgentTriggerSource,
  type AgentTriggerStatus,
  JOB_PLAN_LIVE_JOBS_MAX,
  JOB_SWEEP_DEFAULT_STARTS,
  type JobReenter,
} from '@retainer/shared';
import { liveJobMember, lockAuthority } from '../assignment-runtime/authority.js';
import { cronProblem, nextInZone } from '../assignment-runtime/cron.js';
import {
  appendJobInbox,
  type findJobThreadOwner,
  findLiveRecordJob,
  findReceipt,
  lockJobConfiguration,
  lockJobThread,
  lockPlanRouting,
  OCCURRENCES,
  routeJobDelivery,
  saveReceipt,
} from '../assignment-runtime/delivery.js';
import { agentAuthority } from '../assignment-runtime/rules.js';
import { jobScheduleDueAt, latestJobScheduleTick } from '../assignment-runtime/schedule.js';
import { isLiveJob, jobClock, lockJob } from '../assignment-runtime/state.js';
import {
  type AgentVersionRow,
  type JobAccountBinding,
  type JobInput,
  type JobThreadIdentity,
  type JobView,
  jobThreadAccount,
} from '../assignment-runtime/types.js';
import { planWaits } from '../db/agent-work.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { claimedThreadOwner } from '../sources/assignment-messages.js';
import { adapterFor, emailSender, type Mailboxes } from './mail.js';
import {
  blockTrigger,
  invalidJobFilter,
  isInvalidFilter,
  jobFilterClause,
  jobFilterObject,
  jobRules,
  recordMatches,
  resolveTriggerMembers,
} from './rules.js';
import { liveJobCount, lockJobFocus, sweepQuery, systemActor } from './sources.js';
import { activeVersion, createAssignment } from './start.js';
import { scheduleIds, standingAssignment } from './wakes.js';

/**
 * What starts an agent's work without a person (agents-rebuild-step-2 §8): the
 * rows of its triggers, kept in step with its live version, and the starts
 * they make. The rows, the capture and the cron are the ones Jobs use.
 */

/** A trigger's source as its row keeps it. An email's names the inbox. */
type StoredSource =
  | Exclude<AgentTriggerSource, { kind: 'email' | 'whatsapp' | 'phone' }>
  | { kind: 'whatsapp' | 'phone'; numberId: string }
  | { kind: 'email'; provider: string; accountId: string };
type TriggerAction = Pick<AgentTrigger, 'do' | 'key'>;
type TriggerRow = {
  id: string;
  agent_id: string;
  name: string;
  status: 'enabled' | 'disabled' | 'blocked';
  source_kind: StoredSource['kind'];
  source_spec: StoredSource;
  action: TriggerAction;
  blocked_code: string | null;
  next_tick_at: Date | null;
};

const SOURCE_ITEMS = 'source_items';

const invalid = (name: string, message: string) =>
  new AppError(422, 'invalid_trigger', `Trigger ${name}: ${message}`, { trigger: name });

/** The record types a trigger can name, with the IDs and field keys it names them by. */
export const triggerTypes = (schema: CompiledSchema) =>
  // By name, which leaves the hidden types out.
  [...schema.objectsByName.values()].map(({ id, name, state, activeFields }) => ({
    id,
    name,
    label: state.labelSingular,
    fields: activeFields.map(({ key, name: field, label, type }) => ({
      key,
      name: field,
      label,
      type,
    })),
  }));

/**
 * Checks a definition's triggers against the workspace, and returns it with the
 * members its filters name resolved. What the code exports is checked with the code.
 */
export async function checkTriggers(
  tx: Tx,
  workspaceId: string,
  definition: AgentDefinition,
): Promise<AgentDefinition> {
  if (!definition.triggers?.length) return definition;
  const schema = await getSchema(tx, workspaceId);
  const triggers: AgentTrigger[] = [];
  for (const trigger of definition.triggers) {
    const { name } = trigger;
    let on = trigger.on;
    try {
      if (on.kind === 'schedule') {
        const problem = cronProblem(on.cron);
        if (problem) throw invalid(name, `cron is ${problem}`);
      }
      if (on.kind === 'record_change' || (on.kind === 'schedule' && on.records)) {
        on = await resolveTriggerMembers(tx, schema, on);
        const { objectTypeId, filter } =
          on.kind === 'schedule' ? (on.records as { objectTypeId: string; filter?: never }) : on;
        const types = [...schema.objectsByName.values()];
        if (!types.some(({ id }) => id === objectTypeId))
          throw invalidJobFilter(
            `there is no record type with the ID ${objectTypeId}. The IDs are ${types
              .map((type) => `${type.name}: ${type.id}`)
              .join(', ')}`,
          );
        const object = jobFilterObject(schema, objectTypeId);
        jobFilterClause(tx, workspaceId, schema, object, filter);
        const { fieldKey } = on as { fieldKey?: string };
        if (fieldKey && !object.activeFields.some(({ key }) => key === fieldKey))
          throw invalidJobFilter(
            `${object.name} has no field with the key ${fieldKey}. The keys are ${object.activeFields
              .map(({ key, name: field }) => `${field}: ${key}`)
              .join(', ')}`,
          );
      }
    } catch (error) {
      if (!isInvalidFilter(error)) throw error;
      throw invalid(name, (error as AppError).message);
    }
    triggers.push({ ...trigger, on });
  }
  return { ...definition, triggers };
}

const storedSource = (trigger: AgentTrigger, definition: AgentDefinition): StoredSource => {
  if (trigger.on.kind === 'whatsapp' || trigger.on.kind === 'phone') {
    const { kind } = trigger.on;
    const channel = definition.channels[kind];
    if (!channel) throw invalid(trigger.name, `a ${kind} trigger needs a number`);
    return { kind, numberId: channel.numberId };
  }
  if (trigger.on.kind !== 'email') return trigger.on;
  const email = definition.channels.email;
  if (!email) throw invalid(trigger.name, 'an email trigger needs a mailbox');
  return { kind: 'email', provider: email.provider, accountId: email.accountId };
};

const rowsOf = (tx: Tx, workspaceId: string, planId: string) =>
  tx<TriggerRow[]>`select id,agent_id,name,status,source_kind,source_spec,action,blocked_code,
      next_tick_at from agent_triggers
    where workspace_id=${workspaceId} and agent_id=${planId} and status<>'disabled'
      and name is not null order by id`;

const turnOff = (tx: Tx, workspaceId: string, ids: string[]) =>
  tx`update agent_triggers set status='disabled',blocked_code=null,updated_at=clock_timestamp()
    where workspace_id=${workspaceId} and id=any(${ids}::uuid[])`;

/** The one agent of a workspace that answers new email, other than this one. */
async function emailTriggerHolder(tx: Tx, workspaceId: string, planId: string) {
  const [holder] = await tx<{ id: string; name: string }[]>`select p.id,v.name from agent_triggers t
    join agents p on p.workspace_id=t.workspace_id and p.id=t.agent_id
    join agent_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where t.workspace_id=${workspaceId} and t.source_kind='email' and t.status='enabled'
      and t.agent_id<>${planId}`;
  return holder;
}

/** Refuses an agent that is on a second email trigger in the workspace (§8.3). */
export async function checkEmailTrigger(
  tx: Tx,
  workspaceId: string,
  planId: string,
  definition: AgentDefinition,
) {
  if (!definition.triggers?.some(({ on }) => on.kind === 'email')) return;
  const holder = await emailTriggerHolder(tx, workspaceId, planId);
  if (holder)
    throw new AppError(
      409,
      'email_trigger_taken',
      `The agent ${holder.name} answers new email in this workspace, and only one can. Take the email trigger out of one of them.`,
      { agent: { id: holder.id, name: holder.name } },
    );
}

/**
 * Brings the rows in step with the version that is live now (§8.1). The caller
 * holds the configuration lock exclusively, so nothing is captured meanwhile.
 */
export async function syncTriggers(
  tx: Tx,
  workspaceId: string,
  planId: string,
  definition: AgentDefinition,
  by: Actor,
) {
  const rows = await rowsOf(tx, workspaceId, planId);
  const wanted = (definition.triggers ?? []).map((trigger) => {
    const source = storedSource(trigger, definition);
    const row = rows.find(
      ({ name, source_spec }) =>
        name === trigger.name && requestHash(source_spec) === requestHash(source),
    );
    return { trigger, source, row };
  });
  const kept = new Set(wanted.flatMap(({ row }) => (row ? [row.id] : [])));
  await turnOff(
    tx,
    workspaceId,
    rows.filter(({ id }) => !kept.has(id)).map(({ id }) => id),
  );
  await checkEmailTrigger(tx, workspaceId, planId, definition);
  const [clock] = await tx<{ now: Date; zone: string }[]>`select clock_timestamp() as now,
    coalesce(settings->>'timeZone','UTC') as zone from workspaces where id=${workspaceId}`;
  if (!clock) throw new Error('missing workspace');
  for (const { trigger, source, row } of wanted) {
    const action = { do: trigger.do, ...(trigger.key && { key: trigger.key }) };
    const next = source.kind === 'schedule' ? nextInZone(source.cron, clock.now, clock.zone) : null;
    const keyMode = trigger.key === 'record' ? 'record' : 'occurrence';
    if (row?.status === 'enabled') {
      await tx`update agent_triggers set action=${tx.json(jsonValue(action))},key_mode=${keyMode},
        updated_at=clock_timestamp() where workspace_id=${workspaceId} and id=${row.id}`;
      continue;
    }
    // One that was blocked starts from now: nothing was captured for it meanwhile.
    const [on] = row
      ? await tx<{ id: string }[]>`update agent_triggers set action=${tx.json(jsonValue(action))},
          key_mode=${keyMode},status='enabled',blocked_code=null,enabled_at=clock_timestamp(),
          next_tick_at=${next},updated_at=clock_timestamp()
          where workspace_id=${workspaceId} and id=${row.id} returning id`
      : await tx<{ id: string }[]>`insert into agent_triggers(workspace_id,agent_id,source_kind,
          source_spec,key_mode,name,action,next_tick_at,created_by)
          values(${workspaceId},${planId},${source.kind},${tx.json(jsonValue(source))},
            ${keyMode},${trigger.name},${tx.json(jsonValue(action))},${next},
            ${tx.json(jsonValue(by))}) returning id`;
    if (on && next)
      await tx`update agent_triggers set due_at=${jobScheduleDueAt(on.id, next)} where id=${on.id}`;
  }
}

/** An archived agent watches nothing. What was captured and not started is ignored. */
export async function stopTriggers(tx: Tx, workspaceId: string, planId: string) {
  const rows = await rowsOf(tx, workspaceId, planId);
  await turnOff(
    tx,
    workspaceId,
    rows.map(({ id }) => id),
  );
}

const REASONS: Record<string, string> = {
  filter_mismatch: 'The record did not match the filter when the work was about to start.',
  invalid_filter:
    'The filter no longer fits the record type. Fix it and save a new version of the agent.',
  filter_unchecked:
    'The filter could not be checked when the record changed. Start an assignment for it yourself if it should have one.',
  stop_rule: 'The record matches the agent’s stop rule.',
  plan_capacity: `The agent has ${JOB_PLAN_LIVE_JOBS_MAX} live assignments, the most it can have. Stop some, or narrow the trigger.`,
  member_access_lost:
    'The member it acts for can no longer edit this workspace. Save or restore a version as a member who can.',
  trigger_changed: 'The trigger was changed, removed or turned off before the work started.',
  record_unavailable: 'The record was deleted, or is not visible.',
};
export const triggerReason = (code: string) => ({
  code,
  message: REASONS[code] ?? 'The trigger could not start its work.',
});

/** The triggers of an agent as they stand. A draft's are listed as off, and have no ID yet. */
export async function triggerStatuses(
  tx: Tx,
  workspaceId: string,
  planId: string,
  definition: AgentDefinition | null,
): Promise<AgentTriggerStatus[]> {
  if (!definition?.triggers?.length) return [];
  const rows = await tx<(TriggerRow & { last: Date | null })[]>`
    select t.id,t.agent_id,t.name,t.status,t.source_kind,t.source_spec,t.action,t.blocked_code,
      t.next_tick_at,greatest(
        (select max(captured_at) from agent_trigger_occurrences o
          where o.workspace_id=t.workspace_id and o.agent_id=t.agent_id and o.trigger_id=t.id),
        (select max(started_at) from agent_trigger_sweeps s
          where s.workspace_id=t.workspace_id and s.agent_id=t.agent_id and s.trigger_id=t.id),
        (select max(accepted_at) from assignment_delivery_receipts d where d.workspace_id=t.workspace_id
          and d.agent_id=t.agent_id and d.source_kind in ('schedule','whatsapp','phone')
          and d.source_scope=t.id::text)
      ) as last
    from agent_triggers t where t.workspace_id=${workspaceId} and t.agent_id=${planId}
      and t.status<>'disabled' and t.name is not null`;
  const [member] = await tx<{ id: string; name: string | null }[]>`
    select v.member_user_id as id,u.name from agents p
      join agent_versions v on v.workspace_id=p.workspace_id
        and v.id=coalesce(p.active_version_id,p.pending_version_id)
      left join retainer_workspace_members() u on u.user_id=v.member_user_id
    where p.workspace_id=${workspaceId} and p.id=${planId} and v.member_user_id is not null`;
  return definition.triggers.map((trigger) => {
    const row = rows.find(({ name }) => name === trigger.name);
    return {
      id: row?.id ?? null,
      name: trigger.name,
      on: trigger.on,
      do: trigger.do,
      key: trigger.key ?? null,
      state: !row ? 'off' : row.status === 'blocked' ? 'blocked' : 'on',
      blocked: row?.status === 'blocked' ? triggerReason(row.blocked_code ?? '') : null,
      actsFor: member ? { ...member } : null,
      nextAt: (row?.status === 'enabled' && row.next_tick_at?.toISOString()) || null,
      lastFiredAt: row?.last?.toISOString() ?? null,
    };
  });
}

type ActivityRow = {
  id: string;
  trigger_id: string;
  trigger_name: string;
  at: Date;
  stamp: string;
  record_id: string | null;
  event_id: string | null;
  label: string | null;
  from: string | null;
  disposition: string | null;
  reason: string | null;
  assignment_id: string | null;
  sweep: NonNullable<AgentTriggerActivity['records']> | null;
};

/** What an agent's triggers caught, newest first, and what came of each (§10). */
export async function triggerActivity(
  tx: Tx,
  workspaceId: string,
  planId: string,
  cursor: string | undefined,
  limit: number,
): Promise<{ items: AgentTriggerActivity[]; nextCursor: string | null }> {
  const rows = await tx<ActivityRow[]>`select x.*,x.at::text as stamp,t.name as trigger_name,
      r.label from (
      select o.id,o.trigger_id,o.captured_at as at,o.about_id as record_id,o.event_id,
        d.disposition,d.ignored_reason as reason,d.result_assignment_id as assignment_id,null::jsonb as sweep,
        null::text as from
      from agent_trigger_occurrences o
        left join source_revisions v on v.workspace_id=o.workspace_id and v.event_id=o.event_id
          and o.about_id is null
        left join assignment_delivery_receipts d on d.workspace_id=o.workspace_id and d.agent_id=o.agent_id
          and ((d.source_kind='record_change' and d.source_scope=${OCCURRENCES}
              and d.source_id=o.id::text)
            or (d.source_kind='email' and d.source_scope=${SOURCE_ITEMS}
              and d.source_id=v.item_id::text))
      where o.workspace_id=${workspaceId} and o.agent_id=${planId}
      union all
      select d.id,d.source_scope::uuid,d.accepted_at,j.about_id,null,d.disposition,
        d.ignored_reason,d.result_assignment_id,null,coalesce(c.contact,call.caller_number)
      from assignment_delivery_receipts d left join assignments j on j.workspace_id=d.workspace_id
        and j.id=d.result_assignment_id
        left join whatsapp_number_messages m on d.source_kind='whatsapp'
          and m.workspace_id=d.workspace_id and m.key=d.source_id
        left join whatsapp_number_chats c on c.workspace_id=m.workspace_id and c.id=m.chat_id
        left join customer_conversations call on d.source_kind='phone'
          and call.workspace_id=d.workspace_id and call.provider_call_sid=d.source_id
      where d.workspace_id=${workspaceId} and d.agent_id=${planId}         and d.source_kind in ('schedule','whatsapp','phone')
      union all
      select s.id,s.trigger_id,s.started_at,null,null,null,null,null,
        jsonb_build_object('matched',s.matched,'started',s.started,'skippedLive',s.skipped_live,
          'skippedStop',s.skipped_stop,'skippedReentry',s.skipped_reentry,'capped',s.capped),null
      from agent_trigger_sweeps s where s.workspace_id=${workspaceId} and s.agent_id=${planId}
    ) x join agent_triggers t on t.workspace_id=${workspaceId} and t.id=x.trigger_id
      left join records r on r.workspace_id=${workspaceId} and r.id=coalesce(x.record_id,x.event_id)
    where ${after(tx, tx`x.at`, tx`x.id`, cursor, true)}
    order by x.at desc,x.id desc limit ${limit + 1}`;
  const { items, nextCursor } = page(rows, limit);
  return {
    items: items.map((row) => ({
      id: row.id,
      trigger: { id: row.trigger_id, name: row.trigger_name },
      at: row.at.toISOString(),
      from: row.from,
      record: row.record_id ? { id: row.record_id, label: row.label } : null,
      email: row.event_id ? { eventId: row.event_id, label: row.label } : null,
      result: row.sweep
        ? 'looked'
        : row.disposition === 'started'
          ? 'started'
          : row.disposition === 'delivered'
            ? 'woke'
            : row.disposition
              ? 'ignored'
              : 'waiting',
      assignmentId: row.assignment_id,
      records: row.sweep,
      reason: row.reason ? triggerReason(row.reason) : null,
    })),
    nextCursor,
  };
}

const SWEEP_PAGE = 200;
const SWEEP_PAGES_PER_PASS = 5;
/** The version, the thread's owner or the record moved while the locks were taken. */
export class Moved extends Error {}

type Version = AgentVersionRow & { status: string };
export type Fired = {
  trigger: TriggerRow;
  version: Version;
  at: Date;
  record?: string | null;
  eventId?: string;
  /** The message or call that fired it, which its `start` carries. */
  said?: JobInput;
  cause?: string[];
  depth?: number;
};
type ReceiptKey = Parameters<typeof findReceipt>[2];

/** The email behind an occurrence, by the message and not by one copy of it. */
type IncomingEmail = {
  itemId: string;
  eventId: string;
  body: string | null;
  sourceAccountId: string;
  identity: JobThreadIdentity;
  account: JobAccountBinding;
};

const memberOf = (version: Version) => {
  const userId = version.member_user_id;
  return userId ? { principalUserId: userId, questionRecipientUserId: userId } : undefined;
};

/** What was read before its locks may have moved. A fresh transaction takes the right ones. */
export async function untilStill<T>(sql: Sql, workspaceId: string, start: (tx: Tx) => Promise<T>) {
  for (let attempt = 0; attempt < 3; attempt++)
    try {
      return await inWorkspace(sql, workspaceId, start);
    } catch (error) {
      const moved =
        error instanceof Moved || (error instanceof AppError && error.code === 'job_focus_moved');
      if (!moved) throw error;
    }
  return undefined;
}

export async function triggerRow(tx: Tx, workspaceId: string, id: string) {
  const [row] = await tx<TriggerRow[]>`select id,agent_id,name,status,source_kind,source_spec,
    action,blocked_code,next_tick_at from agent_triggers where workspace_id=${workspaceId}
      and id=${id}`;
  if (!row) throw new Error('missing agent trigger');
  return row;
}

/**
 * The locks every start takes first: the schema, the member of the live
 * version with the mailbox's extension, and the configuration, which keeps
 * the version and the triggers as they are. Nothing while the agent waits.
 */
export async function beginStart(
  tx: Tx,
  workspaceId: string,
  planId: string | null,
  accounts: JobAccountBinding[],
) {
  await lockSchemaShared(tx, workspaceId);
  const planned = planId ? await activeVersion(tx, workspaceId, planId) : undefined;
  const member = planned && memberOf(planned);
  if (member) await lockAuthority(tx, workspaceId, { ...agentAuthority(member), accounts });
  await lockJobConfiguration(tx, workspaceId);
  const version = planId ? await activeVersion(tx, workspaceId, planId) : undefined;
  if (version?.id !== planned?.id || version?.member_user_id !== planned?.member_user_id)
    throw new Moved();
  return version;
}

/** Whether the member can still act, or the reason the trigger is blocked for. */
export async function memberLost(tx: Tx, workspaceId: string, { trigger, version }: Fired) {
  const member = memberOf(version);
  const role = member && (await liveJobMember(tx, workspaceId, member.principalUserId))?.role;
  if (role === 'admin' || role === 'editor') return false;
  await tx`update agent_triggers set status='blocked',blocked_code='member_access_lost',
    updated_at=clock_timestamp() where workspace_id=${workspaceId} and id=${trigger.id}
      and status='enabled'`;
  return true;
}

/** What a trigger asks for. */
export const triggerWork = ({ do: what }: TriggerAction) =>
  'start' in what
    ? { goal: what.start.goal, instructions: what.start.instructions }
    : {
        goal: what.goal ?? `Look after what the routine ${what.routine} started.`,
        instructions: undefined,
      };

/** The `start` event of what a trigger fired for. A test tells its run the same. */
export function triggerEvent({
  trigger,
  at,
  record,
  eventId,
  said,
}: Pick<Fired, 'at' | 'record' | 'said'> & {
  trigger: Pick<TriggerRow, 'id' | 'name' | 'action'>;
  eventId?: string | undefined;
}): JobInput {
  const { do: what } = trigger.action;
  const { goal, instructions } = triggerWork(trigger.action);
  return jsonValue({
    trigger: { id: trigger.id, name: trigger.name },
    // What the core reads to tell a timer's start from a person's or an email's.
    triggerId: trigger.id,
    ...(eventId && { eventId }),
    ...('routine' in what && { routine: what.routine }),
    goal,
    ...(instructions && { instructions }),
    ...(record && { record: { id: record } }),
    ...(eventId && { email: { eventId } }),
    ...said,
    at: at.toISOString(),
  }) as JobInput;
}

/**
 * Creates an assignment, or wakes the one given, and tells it what fired.
 * The caller holds the agent's routing lock. Returns why it started nothing.
 */
export async function startOrWake(
  tx: Tx,
  workspaceId: string,
  { trigger, version, at, record, eventId, said, cause, depth }: Fired,
  key: ReceiptKey,
  hash: string,
  existing: JobView | undefined,
): Promise<JobView | 'stop_rule' | 'plan_capacity'> {
  const { goal, instructions } = triggerWork(trigger.action);
  if (!existing) {
    if (
      !(await jobRules.invalidStop(tx, workspaceId, version.rules, record ?? null)) &&
      (await jobRules.stopMatches(tx, workspaceId, version.rules, record ?? null))
    )
      return 'stop_rule';
    if ((await liveJobCount(tx, workspaceId, trigger.agent_id)) >= JOB_PLAN_LIVE_JOBS_MAX)
      return 'plan_capacity';
  }
  const member = memberOf(version);
  if (!member) throw new Error('a triggered start needs its member');
  const job =
    existing ??
    (await createAssignment(tx, workspaceId, {
      planId: trigger.agent_id,
      version,
      goal,
      instructions,
      focusRecordId: record ?? null,
      keyMode: trigger.action.key === 'record' ? 'record' : 'occurrence',
      input: { triggerId: trigger.id },
      member,
      startedBy: systemActor,
    }));
  const receipt = await saveReceipt(
    tx,
    workspaceId,
    key,
    hash,
    existing ? 'delivered' : 'started',
    job.id,
  );
  await appendJobInbox(
    tx,
    workspaceId,
    job,
    receipt,
    'start',
    triggerEvent({ trigger, at, record, eventId, said }),
    cause,
    depth,
  );
  return job;
}

/** Starts what agents' triggers caught. Jobs has its own, and neither reads the other's rows. */
export class AgentTriggers {
  constructor(
    private readonly sql: Sql,
    private readonly mailboxes: Mailboxes,
  ) {}

  /** One pass over a workspace: captured changes and emails, due schedules, open sweeps. */
  async process(workspaceId: string, limit = 50): Promise<number> {
    const work = await inWorkspace(this.sql, workspaceId, async (tx) => ({
      occurrences: await tx<{ id: string }[]>`select o.id from agent_trigger_occurrences o
        join agents p on p.workspace_id=o.workspace_id and p.id=o.agent_id
        where o.workspace_id=${workspaceId} and o.routed_at is null
          and not ${planWaits(tx, tx`p`)} order by o.captured_at,o.id limit ${limit}`,
      schedules: await tx<{ id: string }[]>`select t.id from agent_triggers t
        join agents p on p.workspace_id=t.workspace_id and p.id=t.agent_id
        where t.workspace_id=${workspaceId} and t.status='enabled' and p.status='active'
           and t.source_kind='schedule' and t.due_at<=clock_timestamp()
        order by t.due_at,t.id limit ${limit}`,
      sweeps: await tx<{ id: string }[]>`select s.id from agent_trigger_sweeps s
        join agents p on p.workspace_id=s.workspace_id and p.id=s.agent_id
        where s.workspace_id=${workspaceId} and s.finished_at is null and p.status='active'
           order by s.started_at,s.id limit ${limit}`,
    }));
    const failures: unknown[] = [];
    let done = 0;
    // One that fails leaves the others to start. It stays, and is tried at the next pass.
    const each = async (start: () => Promise<unknown>) => {
      try {
        if (await start()) done++;
      } catch (error) {
        failures.push(error);
      }
    };
    for (const { id } of work.occurrences)
      await each(() =>
        untilStill(this.sql, workspaceId, (tx) => this.occurrence(tx, workspaceId, id)),
      );
    for (const { id } of work.schedules)
      await each(() => untilStill(this.sql, workspaceId, (tx) => this.tick(tx, workspaceId, id)));
    for (const { id } of work.sweeps)
      await each(async () => {
        for (let page = 0; page < SWEEP_PAGES_PER_PASS; page++) {
          const finished = await untilStill(this.sql, workspaceId, (tx) =>
            this.sweep(tx, workspaceId, id),
          );
          if (finished !== false) return true;
        }
        return true;
      });
    if (failures.length) throw new AggregateError(failures, 'starting triggered work failed');
    return done;
  }

  private async occurrence(tx: Tx, workspaceId: string, id: string) {
    const [seen] = await tx<
      {
        agent_id: string;
        trigger_id: string;
        event_id: string | null;
        about_id: string | null;
      }[]
    >`select agent_id,trigger_id,event_id,about_id from agent_trigger_occurrences
      where workspace_id=${workspaceId} and id=${id} and routed_at is null`;
    if (!seen) return false;
    const email =
      seen.event_id && !seen.about_id
        ? await this.email(tx, workspaceId, seen.trigger_id, seen.event_id)
        : undefined;
    const version = await beginStart(tx, workspaceId, seen.agent_id, email ? [email.account] : []);
    let owner: Awaited<ReturnType<typeof findJobThreadOwner>>;
    if (email) {
      await lockJobThread(tx, workspaceId, email.identity);
      owner = await claimedThreadOwner(tx, workspaceId, email.identity, email.sourceAccountId);
    }
    const record = email
      ? await lockJobFocus(tx, workspaceId, await this.sender(tx, workspaceId, email))
      : await lockJobFocus(tx, workspaceId, seen.about_id);
    await lockPlanRouting(tx, workspaceId, owner?.live ? owner.planId : seen.agent_id);
    const [plan] = await tx<{ status: string }[]>`select status from agents
      where workspace_id=${workspaceId} and id=${seen.agent_id}`;
    if (plan?.status === 'paused') return false;
    const [taken] = await tx<
      { captured_at: Date; cause: string[]; cause_depth: number }[]
    >`update agent_trigger_occurrences set routed_at=clock_timestamp()
      where workspace_id=${workspaceId} and id=${id} and routed_at is null
      returning captured_at,cause,cause_depth`;
    if (!taken) return false;
    const trigger = await triggerRow(tx, workspaceId, seen.trigger_id);
    const key: ReceiptKey = email
      ? {
          planId: seen.agent_id,
          sourceKind: 'email',
          sourceScope: SOURCE_ITEMS,
          sourceId: email.itemId,
        }
      : {
          planId: seen.agent_id,
          sourceKind: 'record_change',
          sourceScope: OCCURRENCES,
          sourceId: id,
        };
    const hash = requestHash({ trigger: trigger.id });
    // The same email a second time, or a start a lost worker committed.
    if (await findReceipt(tx, workspaceId, key, hash)) return true;
    const ignore = async (reason: string) => {
      await saveReceipt(tx, workspaceId, key, hash, 'ignored', null, null, reason);
      return true;
    };

    // Another email of the same new thread came first, or a send took the thread.
    if (email && owner?.live) {
      const live = await lockJob(tx, workspaceId, owner.jobId);
      if (!live || !isLiveJob(live.state)) throw new Moved();
      await routeJobDelivery(tx, workspaceId, {
        planId: owner.planId,
        sourceKind: 'source_message',
        sourceScope: `source/${email.sourceAccountId}`,
        sourceId: email.eventId,
        kind: owner.agent ? 'message' : 'reply',
        payload: owner.agent
          ? { eventId: email.eventId, address: email.identity }
          : {
              eventId: email.eventId,
              connectionId: null,
              threadId: email.identity.providerThreadId,
            },
        jobIds: [owner.jobId],
      });
      await saveReceipt(
        tx,
        workspaceId,
        key,
        hash,
        'delivered',
        owner.planId === seen.agent_id ? owner.jobId : null,
      );
      return true;
    }

    if (trigger.status === 'disabled' || !version) return ignore('trigger_changed');
    if (trigger.status === 'blocked') return ignore(trigger.blocked_code ?? 'trigger_changed');
    const fired: Fired = {
      trigger,
      version,
      at: taken.captured_at,
      record,
      ...(email && { eventId: email.eventId }),
      cause: taken.cause,
      depth: taken.cause_depth,
    };
    if (await memberLost(tx, workspaceId, fired)) return ignore('member_access_lost');
    if (!email) {
      if (!record) return ignore('record_unavailable');
      const refused = await this.filtered(tx, workspaceId, trigger, record);
      if (refused) return ignore(refused);
    }
    const existing =
      trigger.action.key === 'record'
        ? await findLiveRecordJob(tx, workspaceId, trigger.agent_id, record ?? null)
        : undefined;
    const started = await startOrWake(tx, workspaceId, fired, key, hash, existing);
    if (typeof started === 'string') return ignore(started);
    if (email)
      // Taken over from an assignment that ended, if one had it.
      await tx`insert into assignment_threads(workspace_id,provider,account_id,provider_thread_id,assignment_id,
          account_binding)
        values(${workspaceId},${email.identity.provider},${email.identity.accountId},
          ${email.identity.providerThreadId},${started.id},${tx.json(jsonValue(email.account))})
        on conflict (workspace_id,provider,account_id,provider_thread_id) do update
          set assignment_id=excluded.assignment_id,first_action_id=null,account_binding=excluded.account_binding`;
    return true;
  }

  /** Why the record as it is now does not fit the trigger, or nothing. */
  private async filtered(tx: Tx, workspaceId: string, trigger: TriggerRow, record: string) {
    const source = trigger.source_spec;
    if (source.kind !== 'record_change') return undefined;
    try {
      const matches = await recordMatches(
        tx,
        workspaceId,
        await getSchema(tx, workspaceId),
        source.objectTypeId,
        source.filter,
        record,
      );
      return matches ? undefined : 'filter_mismatch';
    } catch (error) {
      if (!isInvalidFilter(error)) throw error;
      await blockTrigger(tx, workspaceId, trigger.id);
      return 'invalid_filter';
    }
  }

  /** The message an occurrence was captured for, as it is now. */
  private async email(
    tx: Tx,
    workspaceId: string,
    triggerId: string,
    eventId: string,
  ): Promise<IncomingEmail> {
    const { source_spec: source } = await triggerRow(tx, workspaceId, triggerId);
    // A corrected copy replaced the event since: the item leads to the current one.
    const [item] = await tx<
      {
        id: string;
        account_id: string;
        thread_id: string;
        registration_id: string;
        event_id: string;
        body: string | null;
      }[]
    >`select i.id,i.account_id,i.thread_id,x.registration_id,c.event_id,b.body
      from source_revisions r join source_items i on i.workspace_id=r.workspace_id and i.id=r.item_id
        join source_revisions c on c.workspace_id=i.workspace_id and c.item_id=i.id and c.is_current
        join extension_installations x on x.workspace_id=i.workspace_id
          and x.id=${source.kind === 'email' ? source.accountId : null}
        left join event_bodies b on b.workspace_id=c.workspace_id and b.event_id=c.event_id
      where r.workspace_id=${workspaceId} and r.event_id=${eventId}`;
    if (!item || source.kind !== 'email') throw new Error('missing captured email');
    const adapter = this.mailboxes[source.provider as keyof Mailboxes];
    const account: JobAccountBinding = {
      provider: adapter?.accountProvider ?? source.provider,
      installationId: source.accountId,
      registrationId: item.registration_id,
      connectionId: null,
      ownerId: null,
      generation: null,
    };
    return {
      itemId: item.id,
      eventId: item.event_id,
      body: item.body,
      sourceAccountId: item.account_id,
      account,
      identity: {
        provider: account.provider,
        accountId: jobThreadAccount(account),
        providerThreadId: item.thread_id,
      },
    };
  }

  /** The person an email is from, when its import matched exactly one record to the address. */
  private async sender(tx: Tx, workspaceId: string, email: IncomingEmail) {
    const adapter = adapterFor(this.mailboxes, email.account);
    const address = email.body && adapter?.sender?.(email.body);
    return address ? emailSender(tx, workspaceId, email.eventId, address) : null;
  }

  private async tick(tx: Tx, workspaceId: string, id: string) {
    const { agent_id: planId } = await triggerRow(tx, workspaceId, id);
    const version = await beginStart(tx, workspaceId, planId, []);
    await lockPlanRouting(tx, workspaceId, planId);
    const [row] = await tx<
      (TriggerRow & { zone: string })[]
    >`select t.id,t.agent_id,t.name,t.status,
        t.source_kind,t.source_spec,t.action,t.blocked_code,t.next_tick_at,
        coalesce(w.settings->>'timeZone','UTC') as zone
      from agent_triggers t join agents p on p.workspace_id=t.workspace_id and p.id=t.agent_id
        join workspaces w on w.id=t.workspace_id
      where t.workspace_id=${workspaceId} and t.id=${id} and t.status='enabled'
        and p.status='active' and t.due_at<=clock_timestamp() for update of t`;
    // Another worker had this tick.
    if (!row?.next_tick_at || !version || row.source_spec.kind !== 'schedule') return false;
    const { cron, records } = row.source_spec;
    const now = await jobClock(tx);
    const at = latestJobScheduleTick(cron, row.zone, row.next_tick_at, now);
    const moveTo = (tick: Date) => tx`update agent_triggers set next_tick_at=${tick},
      due_at=${jobScheduleDueAt(id, tick)} where workspace_id=${workspaceId} and id=${id}`;
    if (jobScheduleDueAt(id, at) > now) {
      await moveTo(at);
      return false;
    }
    await moveTo(nextInZone(cron, at, row.zone));
    const fired: Fired = { trigger: row, version, at };
    const key = { planId, sourceKind: 'schedule', sourceScope: id, sourceId: at.toISOString() };
    const hash = requestHash({ trigger: id });
    if (await findReceipt(tx, workspaceId, key, hash)) return true;
    const ignore = async (reason: string) => {
      await saveReceipt(tx, workspaceId, key, hash, 'ignored', null, null, reason);
      return true;
    };
    if (await memberLost(tx, workspaceId, fired)) return ignore('member_access_lost');
    if (records) {
      await tx`insert into agent_trigger_sweeps(workspace_id,agent_id,trigger_id,tick_at)
        values(${workspaceId},${planId},${id},${at}) on conflict do nothing`;
      return true;
    }
    const standing =
      row.action.key === 'trigger'
        ? await standingAssignment(tx, workspaceId, row, true)
        : undefined;
    const started = await startOrWake(tx, workspaceId, fired, key, hash, standing);
    return typeof started === 'string' ? ignore(started) : true;
  }

  /**
   * One page of a schedule's records: a start for each match that may have one.
   * Returns whether the sweep is finished, or null when another worker has it.
   */
  private async sweep(tx: Tx, workspaceId: string, sweepId: string): Promise<boolean | null> {
    const [seen] = await tx<{ agent_id: string; trigger_id: string }[]>`
      select agent_id,trigger_id from agent_trigger_sweeps where workspace_id=${workspaceId} and id=${sweepId}`;
    if (!seen) return null;
    const version = await beginStart(tx, workspaceId, seen.agent_id, []);
    const [sweep] = await tx<
      { id: string; tick_at: Date; cursor: string | null; started: number }[]
    >`select id,tick_at,cursor,started from agent_trigger_sweeps where workspace_id=${workspaceId}
      and id=${sweepId} and finished_at is null for update skip locked`;
    if (!sweep) return null;
    const counts = {
      matched: 0,
      started: 0,
      skipped_live: 0,
      skipped_stop: 0,
      skipped_reentry: 0,
      capped: 0,
    };
    const save = async (finished: boolean, cursor = sweep.cursor) => {
      await tx`update agent_trigger_sweeps set cursor=${cursor},
        finished_at=${finished ? tx`clock_timestamp()` : null},matched=matched+${counts.matched},
        started=started+${counts.started},skipped_live=skipped_live+${counts.skipped_live},
        skipped_stop=skipped_stop+${counts.skipped_stop},
        skipped_reentry=skipped_reentry+${counts.skipped_reentry},capped=capped+${counts.capped}
        where id=${sweep.id}`;
      return finished;
    };
    if (version?.status === 'paused') return null;
    const trigger = await triggerRow(tx, workspaceId, seen.trigger_id);
    const source = trigger.source_spec;
    const spec = source.kind === 'schedule' ? source.records : undefined;
    if (!version || !spec || trigger.status !== 'enabled') return save(true);
    const fired: Fired = { trigger, version, at: sweep.tick_at };
    if (await memberLost(tx, workspaceId, fired)) return save(true);
    let query: ReturnType<typeof sweepQuery>;
    try {
      query = sweepQuery(tx, workspaceId, await getSchema(tx, workspaceId), spec);
    } catch (error) {
      if (!isInvalidFilter(error)) throw error;
      await blockTrigger(tx, workspaceId, trigger.id);
      return save(true);
    }
    const rows = await tx<{ id: string }[]>`select r.id from records r where ${query.where}
      and (${sweep.cursor}::uuid is null or r.id>${sweep.cursor}::uuid)
      order by r.id limit ${SWEEP_PAGE}`;
    const locked: string[] = [];
    for (const { id } of rows) if (await lockJobFocus(tx, workspaceId, id)) locked.push(id);
    // Read again now that nobody can change them.
    const matching = await tx<{ id: string }[]>`select r.id from records r where ${query.where}
      and r.id=any(${locked}::uuid[]) order by r.id`;
    await lockPlanRouting(tx, workspaceId, trigger.agent_id);
    counts.matched = matching.length;
    const most = spec.maxStarts ?? JOB_SWEEP_DEFAULT_STARTS;
    for (const { id: record } of matching) {
      const key = {
        planId: trigger.agent_id,
        sourceKind: 'schedule',
        sourceScope: trigger.id,
        sourceId: `${sweep.tick_at.toISOString()}/${record}`,
      };
      const hash = requestHash({ trigger: trigger.id, record });
      if (await findReceipt(tx, workspaceId, key, hash)) continue;
      const live =
        trigger.action.key === 'record'
          ? await findLiveRecordJob(tx, workspaceId, trigger.agent_id, record)
          : undefined;
      if (!live && (await this.had(tx, workspaceId, trigger, record, spec.reenter)))
        counts.skipped_reentry++;
      else if (sweep.started + counts.started >= most) counts.capped++;
      else {
        const started = await startOrWake(tx, workspaceId, { ...fired, record }, key, hash, live);
        if (started === 'stop_rule') counts.skipped_stop++;
        else if (started === 'plan_capacity') counts.capped++;
        else counts.started++;
      }
    }
    return save(rows.length < SWEEP_PAGE, rows.at(-1)?.id);
  }

  /**
   * Whether `reenter` keeps out a record this trigger started work on before (§8.2).
   */
  private async had(
    tx: Tx,
    workspaceId: string,
    trigger: Pick<TriggerRow, 'agent_id' | 'name'>,
    record: string,
    reenter: JobReenter,
  ) {
    if (reenter === 'always') return false;
    const days = typeof reenter === 'object' ? reenter.afterDays : 0;
    const [row] = await tx`select 1 from assignments where workspace_id=${workspaceId}
      and agent_id=${trigger.agent_id} and about_id=${record}
      and input->>'triggerId' in ${scheduleIds(tx, workspaceId, trigger)}
      and (ended_at is null or ${reenter === 'never'}
        or ended_at>clock_timestamp()-${days}*interval '24 hours') limit 1`;
    return !!row;
  }
}
