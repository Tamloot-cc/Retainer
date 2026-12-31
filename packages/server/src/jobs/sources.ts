import {
  type Actor,
  JOB_PLAN_LIVE_JOBS_MAX,
  JOB_SWEEP_DEFAULT_STARTS,
  type JobReenter,
  WHATSAPP_TEMPLATE_CHANNEL,
} from '@retainer/shared';
import { agentHolds, planWaits } from '../db/agent-work.js';
import { retainedFloor } from '../db/change-cursor.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import {
  checkJobAccount,
  jobAccountEffect,
  liveJobMember,
  lockAuthority,
} from '../job-runtime/authority.js';
import { AGENT_CONVERSATION } from '../job-runtime/calls.js';
import { nextInZone } from '../job-runtime/cron.js';
import {
  agentsOn,
  appendJobInbox,
  createJob,
  findLiveRecordJob,
  findReceipt,
  lockJobConfiguration,
  lockPlanRouting,
  saveReceipt,
} from '../job-runtime/delivery.js';
import { routeJobEvent } from '../job-runtime/events.js';
import {
  blockInboundTrigger,
  captureInboundCall,
  type InboundTrigger,
  ignoredInboundCall,
  inboundDispatchProblem,
  inboundLineProblem,
} from '../job-runtime/inbound-calls.js';
import { passAgentSchedules } from '../job-runtime/pause.js';
import { jobScheduleDueAt, latestJobScheduleTick } from '../job-runtime/schedule.js';
import { jobClock } from '../job-runtime/state.js';
import {
  type JobAuthority,
  type JobVersion,
  type KeyMode,
  liveJobStates,
  type TriggerSource,
} from '../job-runtime/types.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import {
  blockTrigger,
  invalidJobFilter,
  isInvalidFilter,
  jobFilterClause,
  jobFilterObject,
  jobRules,
  recordMatches,
} from './rules.js';

export const systemActor: Actor = { type: 'system', id: 'retainer' };

type StartSource = {
  planId: string;
  versionId: string;
  triggerId: string;
  keyMode: KeyMode;
  recordId: string | null;
  eventId?: string | null;
  /** For a captured occurrence: every trigger that could take the record then, `triggerId` first. */
  triggerIds?: string[];
  sourceKind: 'record_change' | 'schedule' | 'inbound_call';
  sourceScope: string;
  sourceId: string;
  cause: string[];
  causeDepth: number;
};

type Occurrence = {
  id: string;
  plan_id: string;
  version_id: string;
  trigger_id: string;
  key_mode: KeyMode;
  focus_record_id: string;
  event_id: string | null;
  trigger_ids: string[];
  source_kind: string;
  cause: string[];
  cause_depth: number;
};

/** A sweep reads matching records in pages of this size (jobs-upgrade §7.2). */
const SWEEP_PAGE = 200;
const SWEEP_PAGES_PER_PASS = 5;

type Sweep = {
  id: string;
  plan_id: string;
  trigger_id: string;
  tick_at: Date;
  cursor: string | null;
  started: number;
};
type SweepCounts = {
  matched: number;
  started: number;
  skipped_live: number;
  skipped_stop: number;
  skipped_reentry: number;
  capped: number;
};
const noSweepCounts: SweepCounts = {
  matched: 0,
  started: 0,
  skipped_live: 0,
  skipped_stop: 0,
  skipped_reentry: 0,
  capped: 0,
};

const occurrenceScope = 'job_trigger_occurrences';
const versionMoved = Symbol('inbound route version moved');
/** Part of an occurrence's receipt key, so discarding and dispatching must agree on it. */
const occurrenceKind = (triggerKind: string) =>
  triggerKind === 'inbound_call' ? 'inbound_call' : 'record_change';
const startHash = (recordId: string | null, versionId: string) =>
  requestHash({ recordId, versionId });

type Schedule = {
  id: string;
  plan_id: string;
  version_id: string;
  next_tick_at: Date;
  due_at: Date;
  source_spec: Extract<TriggerSource, { kind: 'schedule' }>;
  time_zone: string;
};

/** Capture already runs under the record locks. These locks linearize a later Start with merge or deletion. */
export async function lockJobFocus(tx: Tx, workspaceId: string, recordId: string | null) {
  if (!recordId) return null;
  let id = recordId;
  const seen = new Set<string>();
  while (!seen.has(id)) {
    seen.add(id);
    const [row] = await tx<
      {
        id: string;
        merged_into_id: string | null;
        deleted_at: Date | null;
        object_type_id: string;
      }[]
    >`
      select id,merged_into_id,deleted_at,object_type_id from records where workspace_id=${workspaceId} and id=${id}
      and private_to_user is null`;
    if (!row) return null;
    if (row.merged_into_id) {
      id = row.merged_into_id;
      continue;
    }
    const [locked] = await tx<
      (typeof row)[]
    >`select id,merged_into_id,deleted_at,object_type_id from records
      where workspace_id=${workspaceId} and id=${id} and private_to_user is null for share`;
    if (!locked || locked.deleted_at || locked.merged_into_id) {
      if (locked?.merged_into_id)
        throw new AppError(409, 'job_focus_moved', 'the focus merged while admitting work');
      return null;
    }
    return (await getSchema(tx, workspaceId)).visibleObjectIds.includes(locked.object_type_id)
      ? id
      : null;
  }
  return null;
}

export function authorityFor(
  version: JobVersion,
  userId: string,
  trigger: boolean,
  accounts: JobAuthority['accounts'],
  write = true,
): JobAuthority {
  return {
    basis: trigger ? 'shared_plan' : 'member',
    principalUserId: userId,
    questionRecipientUserId: userId,
    trigger,
    scopes: write ? ['read', 'write'] : ['read'],
    records: version.grant_ceiling.records,
    ...(version.grant_ceiling.fence ? { fence: version.grant_ceiling.fence } : {}),
    model: version.grant_ceiling.model,
    ...(version.grant_ceiling.calendar ? { calendar: true as const } : {}),
    ...(version.grant_ceiling.calls ? { calls: version.grant_ceiling.calls } : {}),
    ...(version.grant_ceiling.messages ? { messages: version.grant_ceiling.messages } : {}),
    ...(version.grant_ceiling.pages ? { pages: version.grant_ceiling.pages } : {}),
    tools: version.grant_ceiling.tools,
    accounts,
  };
}

export { jobScheduleDueAt as dueWithJitter };

/** Live jobs of a plan. A trigger starts no job past JOB_PLAN_LIVE_JOBS_MAX. */
export async function liveJobCount(tx: Tx, workspaceId: string, planId: string) {
  // Counting stops at the cap: past it, the exact number changes nothing.
  const [row] = await tx<{ n: number }[]>`select count(*)::integer as n from (select 1 from jobs
    where workspace_id=${workspaceId} and plan_id=${planId} and test is null
      and state=any(${[...liveJobStates]}::text[]) limit ${JOB_PLAN_LIVE_JOBS_MAX}) live`;
  return row?.n ?? 0;
}

/** Whether `reenter` keeps a record that had a job of this plan out (jobs-upgrade §7.1). */
async function reentryBlocks(
  tx: Tx,
  workspaceId: string,
  planId: string,
  focus: string,
  reenter: JobReenter,
) {
  if (reenter === 'always') return false;
  const [row] = await tx`select 1 from jobs where workspace_id=${workspaceId} and plan_id=${planId}
    and focus_record_id=${focus} and ended_at is not null
    and (${reenter === 'never'} or ended_at>clock_timestamp()-${typeof reenter === 'object' ? reenter.afterDays : 0}*interval '24 hours')
    limit 1`;
  return !!row;
}

/** Whether the named member can still start jobs of this version, with every bound account. */
export async function triggerAvailable(tx: Tx, workspaceId: string, version: JobVersion) {
  const member = version.grant_ceiling.triggerMember;
  if (!member) return false;
  const role = (await liveJobMember(tx, workspaceId, member.userId))?.role;
  if (
    version.consented_by !== member.userId ||
    version.consent_withdrawn_at ||
    (role !== 'admin' && role !== 'editor')
  )
    return false;
  for (const binding of member.accounts) {
    if (
      !(await checkJobAccount(
        tx,
        workspaceId,
        binding,
        jobAccountEffect(version.grant_ceiling.tools, binding),
      ))
    )
      return false;
  }
  return true;
}

/** The `where` clause and focus expression of a sweep, or `invalid_filter`. */
export function sweepQuery(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  spec: NonNullable<Extract<TriggerSource, { kind: 'schedule' }>['records']>,
) {
  const object = jobFilterObject(schema, spec.objectTypeId);
  const where = jobFilterClause(tx, workspaceId, schema, object, spec.filter);
  if (!spec.focusField) return { object, where, focus: tx`r.id` };
  const field = object.activeFields.find((candidate) => candidate.key === spec.focusField);
  const target = field?.settings.targetObjectId
    ? schema.objectsByUniversalId.get(field.settings.targetObjectId)
    : undefined;
  if (
    field?.type !== 'relation' ||
    field.settings.relationCardinality !== 'many_to_one' ||
    !target ||
    !schema.visibleObjectIds.includes(target.id)
  )
    throw invalidJobFilter(
      `focusField must be a single relation of ${object.name} to a visible record type`,
    );
  return {
    object,
    where,
    focus: tx`(select l.target_record_id from record_links l join records t
      on t.id=l.target_record_id and t.deleted_at is null
      where l.source_record_id=r.id and l.field_id=${field.id as string} order by l.target_record_id limit 1)`,
  };
}

export class JobSources {
  constructor(private readonly sql: Sql) {}

  async discardHeld(tx: Tx, workspaceId: string, planId: string, triggerId?: string) {
    const occurrences = await tx<
      Pick<Occurrence, 'id' | 'version_id' | 'focus_record_id' | 'source_kind'>[]
    >`update job_trigger_occurrences o set routed_at=clock_timestamp() from job_triggers t
      where o.workspace_id=${workspaceId} and o.plan_id=${planId} and o.routed_at is null
        and (${triggerId ?? null}::uuid is null or o.trigger_id=${triggerId ?? null}::uuid)
        and t.workspace_id=o.workspace_id and t.id=o.trigger_id
      returning o.id,o.version_id,o.focus_record_id,t.source_kind`;
    if (occurrences.length) {
      const ids = occurrences.map((row) => row.id);
      const hashes = occurrences.map((row) => startHash(row.focus_record_id, row.version_id));
      const kinds = occurrences.map((row) => occurrenceKind(row.source_kind));
      // One statement: callers hold the exclusive configuration lock that record writers wait on.
      await tx`insert into job_delivery_receipts(workspace_id,plan_id,source_kind,source_scope,source_id,
        request_hash,disposition,ignored_reason)
        select ${workspaceId}::uuid,${planId}::uuid,o.kind,
          ${occurrenceScope}::text,o.id,o.hash,'ignored',
          case when o.kind='inbound_call' then ${triggerId ? 'trigger_inactive' : 'discarded_by_admin'} end
        from unnest(${ids}::text[],${hashes}::text[],${kinds}::text[]) as o(id,hash,kind)`;
    }
    if (!triggerId)
      await tx`update job_plans p set feed_position=c.position from change_counters c
      where p.workspace_id=${workspaceId} and p.id=${planId} and c.workspace_id=p.workspace_id
        and p.feed_error is null and p.feed_position<c.position`;
    // A held sweep is discarded too. Pages take the configuration lock before the sweep row.
    await tx`update job_sweeps set finished_at=clock_timestamp()
      where workspace_id=${workspaceId} and plan_id=${planId} and finished_at is null
        and (${triggerId ?? null}::uuid is null or trigger_id=${triggerId ?? null}::uuid)`;
    return occurrences.length;
  }

  async process(workspaceId: string, limit = 50) {
    const count = Math.min(500, Math.max(1, limit));
    if (!agentsOn())
      await inWorkspace(this.sql, workspaceId, (tx) => passAgentSchedules(tx, workspaceId));
    const work = await inWorkspace(this.sql, workspaceId, async (tx) => ({
      occurrences: await tx<Occurrence[]>`select o.*,t.source_kind from job_trigger_occurrences o
        join job_triggers t on t.workspace_id=o.workspace_id and t.id=o.trigger_id
        join job_plans p on p.workspace_id=o.workspace_id and p.id=o.plan_id
        where o.workspace_id=${workspaceId} and o.routed_at is null and p.kind<>'agent' and not ${planWaits(tx, tx`p`)}
        order by o.captured_at,o.id limit ${count}`,
      schedules: await tx<
        Schedule[]
      >`select t.*,p.active_version_id as version_id,coalesce(v.consent_scope->>'zone',w.settings->>'timeZone','UTC') as time_zone
        from job_triggers t join job_plans p on p.id=t.plan_id join workspaces w on w.id=t.workspace_id
        left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
        where t.workspace_id=${workspaceId} and t.status='enabled' and p.status='active' and p.kind<>'agent' and not ${agentHolds(tx, tx`p`)}
        and t.source_kind='schedule' and t.due_at<=clock_timestamp() order by t.due_at,t.id limit ${count}`,
      feeds: await tx<
        { id: string }[]
      >`select p.id from job_plans p where p.workspace_id=${workspaceId} and p.status in ('active','paused')
        and p.feed_error is null and p.feed_position<(select position from change_counters where workspace_id=${workspaceId})
        and exists(select 1 from job_triggers t where t.plan_id=p.id and t.status='enabled' and t.source_kind in ('record_event','inbound_call'))
        order by p.feed_position,p.id limit ${count}`,
      sweeps: await tx<{ id: string }[]>`select s.id from job_sweeps s join job_plans p
        on p.workspace_id=s.workspace_id and p.id=s.plan_id
        where s.workspace_id=${workspaceId} and s.finished_at is null and p.status='active' and p.kind<>'agent' and not ${agentHolds(tx, tx`p`)}
        order by s.started_at,s.id limit ${count}`,
    }));
    let processed = 0;
    for (const occurrence of work.occurrences) {
      processed += await this.runSource(workspaceId, {
        planId: occurrence.plan_id,
        versionId: occurrence.version_id,
        triggerId: occurrence.trigger_id,
        keyMode: occurrence.key_mode,
        recordId: occurrence.focus_record_id,
        eventId: occurrence.event_id,
        triggerIds: occurrence.trigger_ids,
        sourceKind: occurrenceKind(occurrence.source_kind),
        sourceScope: occurrenceScope,
        sourceId: occurrence.id,
        cause: occurrence.cause,
        causeDepth: occurrence.cause_depth,
      });
    }
    for (const schedule of work.schedules) {
      processed += await this.runSource(workspaceId, {
        planId: schedule.plan_id,
        versionId: schedule.version_id,
        triggerId: schedule.id,
        keyMode: 'occurrence',
        recordId: null,
        sourceKind: 'schedule',
        sourceScope: schedule.id,
        sourceId: schedule.next_tick_at.toISOString(),
        cause: [],
        causeDepth: 0,
      });
    }
    for (const { id } of work.feeds)
      processed += await inWorkspace(this.sql, workspaceId, (tx) =>
        this.routeFeed(tx, workspaceId, id, count),
      );
    for (const { id } of work.sweeps) {
      for (let page = 0; page < SWEEP_PAGES_PER_PASS; page++) {
        const done = await inWorkspace(this.sql, workspaceId, (tx) =>
          this.sweepPage(tx, workspaceId, id),
        );
        if (done === null) break;
        processed += 1;
        if (done) break;
      }
    }
    return processed;
  }

  /**
   * One page of a sweep (jobs-upgrade §7.2), in one transaction: up to 200
   * matching records after the cursor, one start for each focus that has no
   * live job of the plan, is not stopped by the rule, may enter again and fits
   * under the caps. Returns whether the sweep finished, or null when another
   * worker holds it or it is not due.
   */
  private async sweepPage(tx: Tx, workspaceId: string, sweepId: string): Promise<boolean | null> {
    await lockSchemaShared(tx, workspaceId);
    const state = () => tx<
      {
        status: string;
        source_spec: Extract<TriggerSource, { kind: 'schedule' }>;
        plan_status: string;
        version_id: string | null;
      }[]
    >`select t.status,t.source_spec,case when ${agentHolds(tx, tx`p`)} and p.status='active' then 'paused' else p.status end as plan_status,p.active_version_id as version_id
      from job_sweeps s join job_triggers t on t.workspace_id=s.workspace_id and t.id=s.trigger_id
      join job_plans p on p.workspace_id=t.workspace_id and p.id=t.plan_id
      where s.workspace_id=${workspaceId} and s.id=${sweepId}`;
    // The first read only chooses the grant to lock. Everything is read again
    // under the configuration lock, so a Disable, a pause or an approval that
    // commits meanwhile is seen.
    const [planned] = await state();
    const [plannedVersion] = planned?.version_id
      ? await tx<JobVersion[]>`select * from job_plan_versions
          where workspace_id=${workspaceId} and id=${planned.version_id}`
      : [];
    const plannedMember = plannedVersion?.grant_ceiling.triggerMember;
    if (plannedVersion && plannedMember)
      await lockAuthority(
        tx,
        workspaceId,
        authorityFor(plannedVersion, plannedMember.userId, true, plannedMember.accounts),
      );
    await lockJobConfiguration(tx, workspaceId);
    const [sweep] = await tx<Sweep[]>`select * from job_sweeps where workspace_id=${workspaceId}
      and id=${sweepId} and finished_at is null for update skip locked`;
    if (!sweep) return null;
    const save = async (counts: SweepCounts, cursor: string | null, finished: boolean) => {
      await tx`update job_sweeps set finished_at=${finished ? tx`clock_timestamp()` : null},cursor=${cursor},
        matched=matched+${counts.matched},started=started+${counts.started},
        skipped_live=skipped_live+${counts.skipped_live},skipped_stop=skipped_stop+${counts.skipped_stop},
        skipped_reentry=skipped_reentry+${counts.skipped_reentry},capped=capped+${counts.capped}
        where id=${sweep.id}`;
      return finished;
    };
    const close = (counts = noSweepCounts, cursor = sweep.cursor) => save(counts, cursor, true);
    const [trigger] = await state();
    if (trigger?.plan_status === 'paused') return null;
    const spec = trigger?.source_spec.records;
    if (!trigger || !spec || trigger.status !== 'enabled' || trigger.plan_status !== 'active')
      return close();
    // A version approved after the first read needs its own grant locked: the next pass does it.
    if (trigger.version_id !== planned?.version_id) return null;
    const [version] = await tx<JobVersion[]>`select * from job_plan_versions
      where workspace_id=${workspaceId} and id=${trigger.version_id}
        and approved_at is not null and withdrawn_at is null`;
    const member = version?.grant_ceiling.triggerMember;
    if (!version || !member) return close();
    const authority = authorityFor(version, member.userId, true, member.accounts);
    // A member or account that cannot act starts nothing, rather than a job with an error per record.
    if (!(await triggerAvailable(tx, workspaceId, version))) return close();
    const schema = await getSchema(tx, workspaceId);
    let query: ReturnType<typeof sweepQuery>;
    try {
      query = sweepQuery(tx, workspaceId, schema, spec);
    } catch (error) {
      if (!isInvalidFilter(error)) throw error;
      await blockTrigger(tx, workspaceId, sweep.trigger_id);
      return close();
    }
    const rows = await tx<{ id: string; focus: string | null }[]>`
      select r.id,${query.focus} as focus from records r where ${query.where}
        and (${sweep.cursor}::uuid is null or r.id>${sweep.cursor}::uuid)
      order by r.id limit ${SWEEP_PAGE}`;
    // Record locks first, then the plan's routing lock: the order every start takes.
    const resolved = new Map<string, string | null>();
    for (const candidate of [
      ...new Set(rows.flatMap((row) => (row.focus ? [row.focus] : []))),
    ].sort()) {
      try {
        resolved.set(candidate, await lockJobFocus(tx, workspaceId, candidate));
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'job_focus_moved') throw error;
        resolved.set(candidate, null);
      }
    }
    await lockPlanRouting(tx, workspaceId, sweep.plan_id);
    const counts: SweepCounts = { ...noSweepCounts, matched: rows.length };
    const maxStarts = spec.maxStarts ?? JOB_SWEEP_DEFAULT_STARTS;
    let live = await liveJobCount(tx, workspaceId, sweep.plan_id);
    const seen = new Set<string>();
    for (const row of rows) {
      const focus = row.focus ? resolved.get(row.focus) : null;
      if (!focus || seen.has(focus)) continue;
      seen.add(focus);
      const key = {
        planId: sweep.plan_id,
        sourceKind: 'schedule',
        sourceScope: sweep.trigger_id,
        sourceId: `${sweep.tick_at.toISOString()}/${focus}`,
      };
      const hash = requestHash({ sweep: sweep.id, focus });
      // A start a crashed pass committed is not started or counted again.
      if (await findReceipt(tx, workspaceId, key, hash)) continue;
      const [current] = await tx`select 1 from jobs where workspace_id=${workspaceId}
        and plan_id=${sweep.plan_id} and focus_record_id=${focus} and key_mode='record'
        and state=any(${[...liveJobStates]}::text[])`;
      if (current) counts.skipped_live++;
      else if (await jobRules.stopMatches(tx, workspaceId, version.rules, focus))
        counts.skipped_stop++;
      else if (await reentryBlocks(tx, workspaceId, sweep.plan_id, focus, spec.reenter))
        counts.skipped_reentry++;
      else if (sweep.started + counts.started >= maxStarts || live >= JOB_PLAN_LIVE_JOBS_MAX)
        counts.capped++;
      else {
        const job = await createJob(tx, workspaceId, {
          planId: sweep.plan_id,
          planKind: 'shared',
          versionId: version.id,
          keyMode: 'record',
          focusRecordId: focus,
          input: {},
          authority,
          limits: version.limits,
          startedBy: systemActor,
        });
        const accepted = await saveReceipt(tx, workspaceId, key, hash, 'started', job.id);
        await appendJobInbox(tx, workspaceId, job, accepted, 'start', {
          triggerId: sweep.trigger_id,
          focusRecordId: focus,
        });
        counts.started++;
        live++;
      }
    }
    const cursor = rows.at(-1)?.id ?? sweep.cursor;
    if (rows.length < SWEEP_PAGE) return close(counts, cursor);
    return save(counts, cursor, false);
  }

  private async routeFeed(tx: Tx, workspaceId: string, planId: string, batch: number) {
    await lockSchemaShared(tx, workspaceId);
    await lockJobConfiguration(tx, workspaceId);
    await lockPlanRouting(tx, workspaceId, planId);
    const [plan] = await tx<
      { position: string; feed_error: string | null; active_version_id: string }[]
    >`select feed_position::text as position,feed_error,active_version_id
      from job_plans where workspace_id=${workspaceId} and id=${planId}
      and status in ('active','paused') for update`;
    if (!plan || plan.feed_error) return 0;
    const [head] = await tx<
      { position: string; retained_after: string }[]
    >`select position::text,retained_after::text
      from change_counters where workspace_id=${workspaceId}`;
    if (!head || !plan.position) return 0;
    const floor = await retainedFloor(tx, workspaceId, head.position, head.retained_after);
    if (BigInt(plan.position) < BigInt(floor)) {
      await tx`update job_plans set feed_error='cursor_expired' where id=${planId}`;
      await tx`update job_triggers set status='blocked',blocked_code='cursor_expired'
        where plan_id=${planId} and status='enabled' and source_kind in ('record_event','inbound_call')`;
      return 1;
    }
    const [inbound] = await tx<
      (InboundTrigger & { after_position: string })[]
    >`select id,source_spec,after_position::text
      from job_triggers where workspace_id=${workspaceId} and plan_id=${planId}
        and source_kind='inbound_call' and status='enabled'`;
    const invalid = inbound && (await inboundLineProblem(tx, workspaceId, inbound.source_spec));
    if (invalid) await blockInboundTrigger(tx, workspaceId, inbound.id, invalid);
    // This plan's assignments already heard about the conversation (deliverToAssignments).
    const told = tx`exists(select 1 from job_delivery_receipts d where d.workspace_id=v.workspace_id
      and d.plan_id=${planId} and d.source_kind='record_event' and d.source_scope=${AGENT_CONVERSATION}
      and d.source_id=v.id::text)`;
    const sourceFilter = inbound
      ? invalid
        ? tx`false`
        : tx`c.position>${inbound.after_position}::bigint
            and c.object_type_id=${inbound.source_spec.objectTypeId}
            and exists(select 1 from customer_conversations v where v.workspace_id=c.workspace_id
              and v.event_id=c.record_id and v.agent_id=${inbound.source_spec.agentId}
              and v.line_id=${inbound.source_spec.lineId} and not ${told})`
      : tx`e.channel is distinct from 'gmail' and e.channel is distinct from ${WHATSAPP_TEMPLATE_CHANNEL}
        and exists(select 1 from job_triggers t where t.workspace_id=c.workspace_id
          and t.plan_id=${planId} and t.status='enabled' and t.source_kind='record_event'
          and t.after_position<c.position and t.source_spec->>'objectTypeId'=c.object_type_id::text)
        and not exists(select 1 from gmail_deliveries g where g.workspace_id=c.workspace_id and g.message_id=c.record_id)
        and not exists(select 1 from source_revisions s where s.workspace_id=c.workspace_id and s.event_id=c.record_id
          and s.settled_for_jobs)
        and not exists(select 1 from customer_conversations v where v.workspace_id=c.workspace_id and v.event_id=c.record_id
          and (v.settled_for_jobs or ${told}))`;
    const events = await tx<
      {
        position: string;
        record_id: string;
        object_type_id: string;
        related_record_ids: string[];
        cause: string[];
        cause_depth: number;
      }[]
    >`
      select c.position::text,c.record_id,c.object_type_id,c.related_record_ids,c.cause,coalesce(c.cause_depth,0) as cause_depth
      from record_changes c join event_records e on e.workspace_id=c.workspace_id and e.record_id=c.record_id
      where c.workspace_id=${workspaceId} and c.position>${plan.position}::bigint and c.position<=${head.position}::bigint
        and c.operation='create' and c.merged_from_id is null and ${sourceFilter}
      order by c.position limit ${batch}`;
    for (const event of events) {
      if (inbound) {
        await captureInboundCall(tx, workspaceId, planId, plan.active_version_id, inbound, event);
        continue;
      }
      await routeJobEvent(tx, workspaceId, {
        planId,
        source: {
          sourceKind: 'record_event',
          sourceScope: 'record_changes',
          sourceId: event.position,
        },
        eventId: event.record_id,
        objectTypeId: event.object_type_id,
        linkedRecordIds: event.related_record_ids,
        cause: event.cause,
        causeDepth: event.cause_depth,
        position: event.position,
      });
    }
    const position =
      events.length === batch ? (events.at(-1)?.position ?? head.position) : head.position;
    const [current] = await tx<
      { retained_after: string }[]
    >`select retained_after::text from change_counters where workspace_id=${workspaceId}`;
    if (current && BigInt(plan.position) < BigInt(current.retained_after)) {
      // Rollback includes routing rows if pruning raced the unlocked feed read.
      throw new AppError(409, 'job_feed_changed', 'retry the jobs feed after concurrent pruning');
    }
    await tx`update job_plans set feed_position=${position}::bigint where id=${planId}`;
    return events.length;
  }

  private async runSource(workspaceId: string, source: StartSource) {
    try {
      // A fresh transaction takes the new grant's locks in order. Leave
      // the occurrence queued for the next pass if edits keep winning.
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await inWorkspace(this.sql, workspaceId, (tx) =>
          this.routeStart(tx, workspaceId, source),
        );
        if (result !== versionMoved) return result;
      }
      return 0;
    } catch (error) {
      if (error instanceof AppError && error.code === 'job_focus_moved') return 0;
      throw error;
    }
  }

  private async routeStart(tx: Tx, workspaceId: string, source: StartSource) {
    await lockSchemaShared(tx, workspaceId);
    const inbound = source.sourceKind === 'inbound_call';
    const [version] = await tx<JobVersion[]>`select v.* from job_plans p join job_plan_versions v
      on v.workspace_id=p.workspace_id and v.plan_id=p.id
      and v.id=case when ${inbound} then coalesce(p.active_version_id,${source.versionId}::uuid)
        else ${source.versionId}::uuid end
      where p.workspace_id=${workspaceId} and p.id=${source.planId}`;
    if (!version) return 0;
    const member = version.grant_ceiling.triggerMember;
    const authority = member && authorityFor(version, member.userId, true, member.accounts);
    if (authority) await lockAuthority(tx, workspaceId, authority);
    await lockJobConfiguration(tx, workspaceId);
    const focus = await lockJobFocus(tx, workspaceId, source.recordId);
    await lockPlanRouting(tx, workspaceId, source.planId);
    const [current] = await tx<
      (JobVersion & { plan_status: string; active_version_id: string | null })[]
    >`select v.*,case when ${agentHolds(tx, tx`p`)} and p.status='active' then 'paused' else p.status end as plan_status,p.active_version_id from job_plan_versions v join job_plans p
      on p.workspace_id=v.workspace_id and p.id=v.plan_id
      where v.workspace_id=${workspaceId} and v.id=${version.id} for share of v`;
    if (!current || current.plan_status === 'paused') return 0;
    if (inbound && current.active_version_id && current.active_version_id !== version.id)
      return versionMoved;
    if (source.sourceKind !== 'schedule') {
      const [locked] =
        await tx`select 1 from job_trigger_occurrences where workspace_id=${workspaceId} and id=${source.sourceId} and routed_at is null for update`;
      if (!locked) return 0;
      await tx`update job_trigger_occurrences set routed_at=clock_timestamp() where id=${source.sourceId}`;
    } else {
      const [schedule] = await tx<
        Schedule[]
      >`select t.*,p.active_version_id as version_id,coalesce(v.consent_scope->>'zone',w.settings->>'timeZone','UTC') as time_zone
        from job_triggers t join job_plans p on p.id=t.plan_id join workspaces w on w.id=t.workspace_id
        left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
        where t.workspace_id=${workspaceId} and t.id=${source.triggerId} and t.status='enabled' and p.status='active'
        and p.active_version_id=${source.versionId} and t.due_at<=clock_timestamp() for update of t`;
      if (!schedule) return 0;
      const now = await jobClock(tx);
      const tick = latestJobScheduleTick(
        schedule.source_spec.cron,
        schedule.time_zone,
        schedule.next_tick_at,
        now,
      );
      const dueAt = jobScheduleDueAt(schedule.id, tick);
      if (dueAt > now) {
        await tx`update job_triggers set next_tick_at=${tick},due_at=${dueAt} where id=${schedule.id}`;
        return 0;
      }
      source = { ...source, sourceId: tick.toISOString() };
      const next = nextInZone(schedule.source_spec.cron, tick, schedule.time_zone);
      await tx`update job_triggers set next_tick_at=${next},due_at=${jobScheduleDueAt(schedule.id, next)} where id=${schedule.id}`;
      // A sweep's tick opens a sweep; its pages start the jobs (jobs-upgrade §7.2).
      if (schedule.source_spec.records) {
        await tx`insert into job_sweeps(workspace_id,plan_id,trigger_id,tick_at)
          values(${workspaceId},${source.planId},${schedule.id},${tick}) on conflict do nothing`;
        return 1;
      }
    }
    const hash = startHash(source.recordId, source.versionId);
    if (await findReceipt(tx, workspaceId, source, hash)) return 0;
    const ignore = async (reason: string) => {
      if (inbound) await ignoredInboundCall(tx, workspaceId, source, hash, reason);
      else await saveReceipt(tx, workspaceId, source, hash, 'ignored');
      return 1;
    };
    if (!authority || !member || current.withdrawn_at) return ignore('authority_unavailable');
    if (source.recordId && !focus) return ignore('customer_unresolved');
    if (inbound) {
      const [trigger] = await tx<InboundTrigger[]>`select id,source_spec from job_triggers
        where workspace_id=${workspaceId} and id=${source.triggerId} and plan_id=${source.planId}
          and source_kind='inbound_call' and status='enabled'`;
      if (!trigger || current.plan_status !== 'active') return ignore('trigger_inactive');
      const reason = await inboundDispatchProblem(tx, workspaceId, trigger, source.eventId, focus);
      if (reason) return ignore(reason);
    }
    if (current.grant_ceiling.fence && !focus) return ignore('focus_unavailable');
    // A trigger's filter is checked against the record as it is now (§7.1, §8.1).
    // An inbound call trigger has none.
    if (
      !inbound &&
      focus &&
      !(await this.passesFilter(
        tx,
        workspaceId,
        source.triggerIds?.length ? source.triggerIds : [source.triggerId],
        focus,
      ))
    )
      return ignore('filter_mismatch');
    const old =
      source.keyMode === 'record'
        ? await findLiveRecordJob(tx, workspaceId, source.planId, focus)
        : undefined;
    if (current.plan_status === 'archived' && !old) return ignore('plan_archived');
    if ((!old || inbound) && (await jobRules.stopMatches(tx, workspaceId, current.rules, focus)))
      return ignore('stop_rule');
    if (!old && (await liveJobCount(tx, workspaceId, source.planId)) >= JOB_PLAN_LIVE_JOBS_MAX)
      return ignore('plan_capacity');
    const available = await triggerAvailable(tx, workspaceId, current);
    if (inbound && !available) return ignore('authority_unavailable');
    const job =
      old ??
      (await createJob(tx, workspaceId, {
        planId: source.planId,
        planKind: 'shared',
        versionId: version.id,
        keyMode: source.keyMode,
        focusRecordId: focus,
        input: {},
        authority,
        limits: version.limits,
        startedBy: systemActor,
        ...(available ? {} : { unavailable: 'job_authority_lost' }),
      }));
    const accepted = await saveReceipt(
      tx,
      workspaceId,
      source,
      hash,
      old ? 'delivered' : 'started',
      job.id,
    );
    const followUp = inbound && old && source.eventId ? { recordId: source.eventId } : undefined;
    await appendJobInbox(
      tx,
      workspaceId,
      job,
      accepted,
      followUp ? 'event' : 'start',
      followUp ?? {
        triggerId: source.triggerId,
        focusRecordId: focus,
        ...(source.eventId ? { eventId: source.eventId } : {}),
      },
      source.cause,
      source.causeDepth,
    );
    return 1;
  }

  /**
   * Whether a captured record passes its trigger's filter: a record change's
   * filter on the changed record, an event start's on its focus. A filter
   * that no longer fits the schema blocks the trigger.
   */
  /**
   * Whether the record passes the filter of any trigger that could take it
   * when it was captured: the captured trigger first, then the others that
   * are still enabled (§7.1, §8.1). The record is checked as it is now.
   */
  private async passesFilter(
    tx: Tx,
    workspaceId: string,
    [captured, ...others]: string[],
    focus: string,
  ) {
    const candidates = await tx<{ id: string; source_spec: TriggerSource }[]>`
      select id,source_spec from job_triggers where workspace_id=${workspaceId}
        and (id=${captured ?? null}::uuid or (id=any(${others}::uuid[]) and status='enabled'))
      order by id=${captured ?? null}::uuid desc,array_position(${others}::uuid[],id)`;
    if (!candidates.length) return true;
    const schema = await getSchema(tx, workspaceId);
    for (const candidate of candidates) {
      const source = candidate.source_spec;
      const condition =
        source.kind === 'record_change'
          ? source.filter && { objectTypeId: source.objectTypeId, filter: source.filter }
          : source.kind === 'record_event'
            ? source.focus
            : undefined;
      if (!condition) return true;
      try {
        if (
          await recordMatches(
            tx,
            workspaceId,
            schema,
            condition.objectTypeId,
            condition.filter,
            focus,
          )
        )
          return true;
      } catch (error) {
        if (!isInvalidFilter(error)) throw error;
        await blockTrigger(tx, workspaceId, candidate.id);
      }
    }
    return false;
  }
}
