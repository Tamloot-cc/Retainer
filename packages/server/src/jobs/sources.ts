import type { Actor } from '@retainer/shared';
import { retainedFloor } from '../db/change-cursor.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { checkJobAccount, liveJobMember, lockAuthority } from '../job-runtime/authority.js';
import { nextInZone } from '../job-runtime/cron.js';
import {
  appendJobInbox,
  createJob,
  findLiveRecordJob,
  findReceipt,
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
  saveReceipt,
} from '../job-runtime/delivery.js';
import { jobScheduleDueAt, latestJobScheduleTick } from '../job-runtime/schedule.js';
import { jobClock } from '../job-runtime/state.js';
import type { JobAuthority, JobVersion, KeyMode, TriggerSource } from '../job-runtime/types.js';
import { MAX_MERGE_HOPS } from '../records/participant-matches.js';
import { getSchema } from '../schema/compiled.js';

export const systemActor: Actor = { type: 'system', id: 'retainer' };

type StartSource = {
  planId: string;
  versionId: string;
  triggerId: string;
  keyMode: KeyMode;
  recordId: string | null;
  sourceKind: 'record_change' | 'schedule';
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
  cause: string[];
  cause_depth: number;
};

const occurrenceSource = {
  sourceKind: 'record_change',
  sourceScope: 'job_trigger_occurrences',
} as const;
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
    model: version.grant_ceiling.model,
    tools: version.grant_ceiling.tools,
    accounts,
  };
}

export { jobScheduleDueAt as dueWithJitter };

export class JobSources {
  constructor(private readonly sql: Sql) {}

  async discardHeld(tx: Tx, workspaceId: string, planId: string) {
    const occurrences = await tx<
      Pick<Occurrence, 'id' | 'version_id' | 'focus_record_id'>[]
    >`update job_trigger_occurrences set routed_at=clock_timestamp()
      where workspace_id=${workspaceId} and plan_id=${planId} and routed_at is null
      returning id,version_id,focus_record_id`;
    if (occurrences.length) {
      const ids = occurrences.map((row) => row.id);
      const hashes = occurrences.map((row) => startHash(row.focus_record_id, row.version_id));
      // One statement: callers hold the exclusive configuration lock that record writers wait on.
      await tx`insert into job_delivery_receipts(workspace_id,plan_id,source_kind,source_scope,source_id,
        request_hash,disposition)
        select ${workspaceId}::uuid,${planId}::uuid,${occurrenceSource.sourceKind}::text,
          ${occurrenceSource.sourceScope}::text,o.id,o.hash,'ignored'
        from unnest(${ids}::text[],${hashes}::text[]) as o(id,hash)`;
    }
    await tx`update job_plans p set feed_position=c.position from change_counters c
      where p.workspace_id=${workspaceId} and p.id=${planId} and c.workspace_id=p.workspace_id
        and p.feed_error is null and p.feed_position<c.position`;
  }

  async process(workspaceId: string, limit = 50) {
    const count = Math.min(500, Math.max(1, limit));
    const work = await inWorkspace(this.sql, workspaceId, async (tx) => ({
      occurrences: await tx<Occurrence[]>`select o.* from job_trigger_occurrences o join job_plans p
        on p.workspace_id=o.workspace_id and p.id=o.plan_id
        where o.workspace_id=${workspaceId} and o.routed_at is null and p.status<>'paused'
        order by o.captured_at,o.id limit ${count}`,
      schedules: await tx<
        Schedule[]
      >`select t.*,p.active_version_id as version_id,coalesce(w.settings->>'timeZone','UTC') as time_zone
        from job_triggers t join job_plans p on p.id=t.plan_id join workspaces w on w.id=t.workspace_id
        where t.workspace_id=${workspaceId} and t.status='enabled' and p.status='active'
        and t.source_kind='schedule' and t.due_at<=clock_timestamp() order by t.due_at,t.id limit ${count}`,
      feeds: await tx<
        { id: string }[]
      >`select p.id from job_plans p where p.workspace_id=${workspaceId} and p.status in ('active','paused')
        and p.feed_error is null and p.feed_position<(select position from change_counters where workspace_id=${workspaceId})
        and exists(select 1 from job_triggers t where t.plan_id=p.id and t.status='enabled' and t.source_kind='record_event')
        order by p.feed_position,p.id limit ${count}`,
    }));
    let processed = 0;
    for (const occurrence of work.occurrences) {
      processed += await this.runSource(workspaceId, {
        planId: occurrence.plan_id,
        versionId: occurrence.version_id,
        triggerId: occurrence.trigger_id,
        keyMode: occurrence.key_mode,
        recordId: occurrence.focus_record_id,
        ...occurrenceSource,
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
    return processed;
  }

  private async routeFeed(tx: Tx, workspaceId: string, planId: string, batch: number) {
    await lockSchemaShared(tx, workspaceId);
    await lockJobConfiguration(tx, workspaceId);
    await lockPlanRouting(tx, workspaceId, planId);
    const [plan] = await tx<
      { position: string; feed_error: string | null }[]
    >`select feed_position::text as position,feed_error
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
        where plan_id=${planId} and status='enabled' and source_kind='record_event'`;
      return 1;
    }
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
      where e.channel is distinct from 'gmail' and c.workspace_id=${workspaceId} and c.position>${plan.position}::bigint and c.position<=${head.position}::bigint
      and c.operation='create' and c.merged_from_id is null and exists(select 1 from job_triggers t where t.workspace_id=c.workspace_id
        and t.plan_id=${planId} and t.status='enabled' and t.source_kind='record_event'
        and t.after_position<c.position and t.source_spec->>'objectTypeId'=c.object_type_id::text)
      and not exists(select 1 from gmail_deliveries g where g.workspace_id=c.workspace_id and g.message_id=c.record_id)
      order by c.position limit ${batch}`;
    for (const event of events) {
      const recipients = await tx<{ id: string }[]>`
        with recursive focus as (
          select id,merged_into_id,deleted_at,0 as hops from records where workspace_id=${workspaceId}
            and id=any(${event.related_record_ids}::uuid[]) and private_to_user is null
          union all
          select r.id,r.merged_into_id,r.deleted_at,focus.hops+1 from focus
          join records r on r.workspace_id=${workspaceId} and r.id=focus.merged_into_id
          where focus.hops<${MAX_MERGE_HOPS} and r.private_to_user is null
        )
        select id from jobs where workspace_id=${workspaceId} and plan_id=${planId}
          and focus_record_id in (select id from focus where merged_into_id is null and deleted_at is null)
          and state in ('running','waiting','needs_you','stuck') order by id`;
      await routeJobDelivery(tx, workspaceId, {
        planId,
        sourceKind: 'record_event',
        sourceScope: 'record_changes',
        sourceId: event.position,
        kind: 'event',
        payload: { recordId: event.record_id },
        jobIds: recipients.map(({ id }) => id),
        cause: event.cause,
        causeDepth: event.cause_depth,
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
      return await inWorkspace(this.sql, workspaceId, (tx) =>
        this.routeStart(tx, workspaceId, source),
      );
    } catch (error) {
      if (error instanceof AppError && error.code === 'job_focus_moved') return 0;
      throw error;
    }
  }

  private async routeStart(tx: Tx, workspaceId: string, source: StartSource) {
    await lockSchemaShared(tx, workspaceId);
    const [version] = await tx<
      JobVersion[]
    >`select * from job_plan_versions where workspace_id=${workspaceId}
      and plan_id=${source.planId} and id=${source.versionId}`;
    if (!version) return 0;
    const member = version.grant_ceiling.triggerMember;
    const authority = member && authorityFor(version, member.userId, true, member.accounts);
    if (authority) await lockAuthority(tx, workspaceId, authority);
    await lockJobConfiguration(tx, workspaceId);
    const [plan] = await tx<{ status: string }[]>`
      select status from job_plans where workspace_id=${workspaceId} and id=${source.planId}`;
    if (!plan || plan.status === 'paused') return 0;
    const focus = await lockJobFocus(tx, workspaceId, source.recordId);
    await lockPlanRouting(tx, workspaceId, source.planId);
    const [current] = await tx<
      (JobVersion & { plan_status: string })[]
    >`select v.*,p.status as plan_status from job_plan_versions v join job_plans p
      on p.workspace_id=v.workspace_id and p.id=v.plan_id
      where v.workspace_id=${workspaceId} and v.id=${version.id} for share of v`;
    if (!current) return 0;
    if (source.sourceKind === 'record_change') {
      const [locked] =
        await tx`select 1 from job_trigger_occurrences where workspace_id=${workspaceId} and id=${source.sourceId} and routed_at is null for update`;
      if (!locked) return 0;
      await tx`update job_trigger_occurrences set routed_at=clock_timestamp() where id=${source.sourceId}`;
    } else {
      const [schedule] = await tx<
        Schedule[]
      >`select t.*,p.active_version_id as version_id,coalesce(w.settings->>'timeZone','UTC') as time_zone
        from job_triggers t join job_plans p on p.id=t.plan_id join workspaces w on w.id=t.workspace_id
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
    }
    const hash = startHash(source.recordId, source.versionId);
    if (await findReceipt(tx, workspaceId, source, hash)) return 0;
    if (
      plan.status === 'archived' ||
      !authority ||
      !member ||
      current.withdrawn_at ||
      (source.recordId && !focus)
    ) {
      await saveReceipt(tx, workspaceId, source, hash, 'ignored');
      return 1;
    }
    const old =
      source.keyMode === 'record'
        ? await findLiveRecordJob(tx, workspaceId, source.planId, focus)
        : undefined;
    if (current.plan_status === 'archived' && !old) {
      await saveReceipt(tx, workspaceId, source, hash, 'ignored');
      return 1;
    }
    const role = (await liveJobMember(tx, workspaceId, member.userId))?.role;
    let available =
      current.consented_by === member.userId &&
      !current.consent_withdrawn_at &&
      (role === 'admin' || role === 'editor');
    for (const binding of member.accounts) {
      const send = version.grant_ceiling.tools.some(
        (tool) => tool.registrationId === binding.registrationId && tool.effectClass === 'send',
      );
      if (!(await checkJobAccount(tx, workspaceId, binding, send))) available = false;
    }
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
    await appendJobInbox(
      tx,
      workspaceId,
      job,
      accepted,
      'start',
      { triggerId: source.triggerId, focusRecordId: focus },
      source.cause,
      source.causeDepth,
    );
    return 1;
  }
}
