import { ROUTINE_LIMITS, type RoutineManifest } from '@retainer/shared';
import { retainedFloor } from '../db/change-cursor.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { nextInZone } from '../job-runtime/cron.js';
import { log } from '../log.js';
import { mapFilter } from '../records/plan-data.js';
import { compileFilter, matchingRecords } from '../records/query.js';
import { wakeableEnrollment } from '../routine-runtime/enrollments.js';
import { type CompiledObject, type CompiledSchema, getSchema } from '../schema/compiled.js';
import { manifestResolves, objectFor } from './manifest.js';
import { hourlyAllowance, NO_RECORD, pauseRoutine, queueRun, usedUp } from './runs.js';

type ChangeRow = {
  position: string;
  record_id: string | null;
  object_type_id: string;
  operation: string;
  field_keys: string[];
  cause: string[];
  cause_depth: number | null;
  merged_from_id?: string | null;
};

/** Whether a change concerns a `record` trigger: object, operation, watched fields (§6.1). */
export function triggerMatches(
  when: Extract<RoutineManifest['when'], { kind: 'record' }>,
  objectId: string,
  change: Pick<ChangeRow, 'object_type_id' | 'operation' | 'field_keys'>,
) {
  if (change.object_type_id !== objectId) return false;
  if (change.operation === 'create') return when.on.includes('created');
  if (change.operation === 'links') return when.on.includes('links');
  if (change.operation === 'update' || change.operation === 'supersede')
    return (
      when.on.includes('updated') &&
      (!when.fields?.length || when.fields.some((key) => change.field_keys.includes(key)))
    );
  return false;
}

/** The trigger as SQL (`triggerMatches`), excluding changes caused by merges. */
function recentChanges(
  tx: Tx,
  object: CompiledObject,
  when: Extract<RoutineManifest['when'], { kind: 'record' }>,
) {
  return tx`c.object_type_id=${object.id} and c.created_at>statement_timestamp()-interval '30 days'
    and c.merged_from_id is null and (
      ${when.on.includes('created') ? tx`c.operation='create'` : tx`false`}
      or ${when.on.includes('links') ? tx`c.operation='links'` : tx`false`}
      or ${
        when.on.includes('updated')
          ? tx`(c.operation in ('update','supersede') ${when.fields?.length ? tx`and c.field_keys ?| ${when.fields}::text[]` : tx``})`
          : tx`false`
      })`;
}

/** The draft card's pre-condition count of changes, before coalescing records. */
export async function recentTriggerCount(
  tx: Tx,
  schema: CompiledSchema,
  manifest: RoutineManifest,
) {
  const when = manifest.when;
  if (when.kind !== 'record') return 0;
  const object = objectFor(schema, when.object);
  if (!object) return 0;
  const [row] = await tx<{ count: number }[]>`
    select count(*)::int as count from record_changes c where ${recentChanges(tx, object, when)}`;
  return row?.count ?? 0;
}

export async function previewTargets(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  manifest: RoutineManifest,
) {
  const when = manifest.when;
  if (when.kind === 'schedule' && !when.object) return { matched: 1, records: [] };
  const object = when.object ? objectFor(schema, when.object) : undefined;
  if (!object) return { matched: 0, records: [] };
  const filter = manifest.if ? mapFilter(object, manifest.if, 'name') : undefined;
  const eligible = matchingRecords(tx, workspace, schema, object, { filter }, 'source');
  const where =
    when.kind === 'schedule' && when.filter
      ? tx`${eligible} and ${compileFilter(tx, object, mapFilter(object, when.filter, 'name'))}`
      : eligible;
  // Changes identify candidates. Collapse them to surviving records before
  // checking today's condition, and order the sample by latest matching change.
  const rows =
    when.kind === 'record'
      ? await tx<{ id: string; matched: number }[]>`
      with candidates as (
        select coalesce(original.merged_into_id,original.id) as id,max(c.position) as position
        from record_changes c join records original on original.id=c.record_id
        where ${recentChanges(tx, object, when)}
        group by coalesce(original.merged_into_id,original.id)
      )
      select r.id,count(*) over ()::int as matched from candidates
      join records r on r.id=candidates.id where ${where} and r.merged_into_id is null
      order by candidates.position desc,r.id limit 5`
      : await tx<{ id: string; matched: number }[]>`
      select r.id,count(*) over ()::int as matched from records r
      where ${where} and r.merged_into_id is null order by r.updated_at desc,r.id limit 5`;
  return { matched: rows[0]?.matched ?? 0, records: rows.map((row) => row.id) };
}

/** The records a schedule tick would fan out to, and how many there are. */
export async function scheduleTargets(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  manifest: RoutineManifest,
  limit: number,
) {
  const when = manifest.when;
  if (when.kind !== 'schedule' || !when.object) return { matched: 1, records: [] as string[] };
  const object = objectFor(schema, when.object);
  if (!object) return { matched: 0, records: [] as string[] };
  const filter = when.filter ? mapFilter(object, when.filter, 'name') : undefined;
  const where = matchingRecords(tx, workspace, schema, object, { filter }, 'source');
  const [count] = await tx<
    { count: number }[]
  >`select count(*)::int as count from records r where ${where}`;
  if (limit <= 0) return { matched: count?.count ?? 0, records: [] as string[] };
  const rows = await tx<{ id: string }[]>`
    select r.id from records r where ${where} order by r.updated_at desc,r.id limit ${limit}`;
  return { matched: count?.count ?? 0, records: rows.map((row) => row.id) };
}

type ActiveRoutine = {
  id: string;
  feed_position: string;
  version_id: string;
  source_id: string;
  manifest: RoutineManifest;
};

/**
 * Matches one workspace's new changes against its active `record` routines
 * (§6.1), each from its own cursor, and queues runs. Each routine's runs and
 * its cursor commit together. The `if` is not checked here; the run checks
 * it when it starts.
 */
export async function dispatchRoutines(
  sql: Sql,
  workspace: string,
  limit = 500,
  deadline = Number.POSITIVE_INFINITY,
) {
  const routines = await inWorkspace(
    sql,
    workspace,
    (tx) => tx<{ id: string }[]>`
    select id from routines where status='active' and feed_position is not null
      and feed_position<(select position from change_counters where workspace_id=${workspace})
    order by feed_position,id`,
  );
  const result = { queued: 0, held: 0, blocked: 0, failed: 0 };
  for (const { id } of routines) {
    if (Date.now() >= deadline) break;
    try {
      // Enrollment pages commit separately so a backlog does not hold the
      // routine lock for the entire pass. A skipped lock leaves work for later.
      do {
        const dispatched = await dispatchRoutine(sql, workspace, id, limit, deadline);
        if (!dispatched) break;
        result.queued += dispatched.queued;
        result.held += dispatched.held;
        result.blocked += dispatched.blocked;
        if (dispatched.cursorExpired)
          log.warn('Routine change cursor expired; resumed at the retained floor', {
            workspace,
            routineId: id,
          });
        if (!('more' in dispatched) || !dispatched.more) break;
      } while (Date.now() < deadline);
    } catch {
      result.failed++;
      log.error('Routine change dispatch failed', { workspace, routineId: id });
      // A broken routine keeps its cursor, but gives other workspaces their turn.
      await inWorkspace(
        sql,
        workspace,
        (tx) => tx`update routines set updated_at=clock_timestamp() where id=${id}`,
      ).catch(() => {});
    }
  }
  return result;
}

async function dispatchRoutine(
  sql: Sql,
  workspace: string,
  id: string,
  limit: number,
  deadline: number,
) {
  return inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    const [routine] = await tx<ActiveRoutine[]>`
      select r.id,r.feed_position::text,v.id as version_id,v.source_id,s.manifest
      from routines r join routine_versions v on v.id=r.active_version_id
      join routine_sources s on s.id=v.source_id
      where r.id=${id} and r.status='active' and r.feed_position is not null
      for no key update of r skip locked`;
    if (!routine) return;
    // Workspace discovery serves the least recently dispatched routines first.
    await tx`update routines set updated_at=clock_timestamp() where id=${id}`;
    const schema = await getSchema(tx, workspace);
    const [counter] = await tx<{ position: string; retained_after: string }[]>`
      select position::text,retained_after::text from change_counters where workspace_id=${workspace}`;
    const head = counter?.position ?? '0';
    const floor = await retainedFloor(tx, workspace, head, counter?.retained_after ?? '0');
    let queued = 0,
      held = 0,
      blocked = 0;
    const when = routine.manifest.when;
    if (when.kind === 'enrollment') {
      if (!manifestResolves(tx, schema, routine.manifest)) {
        await pauseRoutine(tx, routine.id, 'needs_attention', 'check_failed');
        return { queued, held, blocked, cursorExpired: false };
      }
      const eventIds = (when.events ?? []).flatMap((ref) => {
        const event = objectFor(schema, ref);
        return event ? [event.id] : [];
      });
      const cursorExpired = BigInt(routine.feed_position) < BigInt(floor);
      const from = cursorExpired ? floor : routine.feed_position;
      const changes = await tx<ChangeRow[]>`
        select position::text,record_id,object_type_id,operation,field_keys,cause,cause_depth,merged_from_id
        from record_changes where position>${from}::bigint and position<=${head}::bigint and object_type_id=any(${eventIds}::uuid[])
          and merged_from_id is null and operation in ('create','update','links','supersede')
        order by record_changes.position limit ${limit}`;
      const events = [];
      for (const change of changes) {
        const depth = change.cause_depth ?? change.cause.length;
        if (change.cause.includes(routine.id) || depth >= ROUTINE_LIMITS.chainDepth) {
          blocked++;
          continue;
        }
        if (change.record_id)
          events.push({
            position: change.position,
            event_id: change.record_id,
            cause: change.cause,
            depth,
          });
      }
      if (events.length) {
        // A page can contain many changes for the same enrollment. Keep its
        // newest matching event and apply one wake-up per enrollment.
        await tx`
          with newest as (
            select distinct on (e.id) e.id,c.event_id,c.cause,c.depth
            from jsonb_to_recordset(${tx.json(jsonValue(events))}) as c(position bigint,event_id uuid,cause jsonb,depth integer)
            join records r on r.id=c.event_id and r.deleted_at is null
            join event_links l on l.event_id=r.id
            join routine_enrollments e on e.record_id=l.record_id and e.feed_position<c.position
            where e.routine_id=${routine.id} and e.status ${wakeableEnrollment(tx)} and e.expires_at>statement_timestamp()
            order by e.id,c.position desc
          )
          update routine_enrollments e
          set wake_at=least(e.wake_at,statement_timestamp()),
            wake=case when e.wake->>'reason' in ('start','answer') then e.wake
              else jsonb_build_object('kind','enrollment','reason','event','event',n.event_id,'cause',n.cause,'depth',n.depth) end
          from newest n where e.id=n.id`;
      }
      const last = changes.length < limit ? head : (changes.at(-1)?.position ?? head);
      await tx`update routines set feed_position=${last}::bigint where id=${routine.id}`;
      return { queued, held, blocked, cursorExpired, more: BigInt(last) < BigInt(head) };
    }
    if (when.kind !== 'record') {
      await tx`update routines set feed_position=null where id=${routine.id}`;
      return { queued, held, blocked, cursorExpired: false };
    }
    const cursorExpired = BigInt(routine.feed_position) < BigInt(floor);
    if (cursorExpired) {
      await tx`update routines set feed_position=${floor}::bigint where id=${routine.id}`;
    }
    const object = objectFor(schema, when.object);
    // Its object or a watched field is gone: the routine needs repair, not silence (§5.3).
    if (!object || !manifestResolves(tx, schema, routine.manifest)) {
      await pauseRoutine(tx, routine.id, 'needs_attention', 'check_failed');
      return { queued, held, blocked, cursorExpired };
    }
    let paused = false,
      from = cursorExpired ? floor : routine.feed_position;
    const [outstanding] = await tx<{ count: number }[]>`
      select count(*)::int as count from routine_runs where routine_id=${routine.id}
        and mode='run' and status in ('queued','held')`;
    let remaining = ROUTINE_LIMITS.recordHeldMax - (outstanding?.count ?? 0);
    let scannedAfterPause = 0;
    // Once paused, keep collecting the burst up to the held and scan limits.
    // Resuming starts from the head.
    pages: for (;;) {
      const rows = await tx<ChangeRow[]>`
      select position::text,record_id,object_type_id,operation,field_keys,cause,cause_depth,merged_from_id
      from record_changes where position>${from}::bigint and position<=${head}::bigint
      order by record_changes.position limit ${limit}`;
      for (const row of rows) {
        if (
          Date.now() >= deadline ||
          (paused && scannedAfterPause++ >= ROUTINE_LIMITS.recordHeldMax)
        ) {
          await tx`update routines set
            paused_reason=case when ${paused} then 'record_backlog_over_limit' else paused_reason end,
            feed_position=${from}::bigint where id=${routine.id}`;
          break pages;
        }
        const previousPosition = from;
        from = row.position;
        // A merge is not a trigger (§6.1), whatever records it changed.
        if (row.merged_from_id) continue;
        if (!object || !row.record_id || !triggerMatches(when, object.id, row)) continue;
        // A routine is never triggered by a change it caused; chains stop at 8 hops (§6.5).
        if (
          row.cause.includes(routine.id) ||
          (row.cause_depth ?? row.cause.length) >= ROUTINE_LIMITS.chainDepth
        ) {
          blocked++;
          continue;
        }
        // A change made before a merge runs on the survivor, as every run does (§6.1).
        const [record] = await tx<{ id: string }[]>`
        select coalesce(merged_into_id,id) as id from records where id=${row.record_id}`;
        const recordId = record?.id ?? row.record_id;
        if (when.oncePerRecord && (await usedUp(tx, routine.id, recordId))) continue;
        // Rapid edits fold into the queued, unstarted run for the same record (§6.1).
        const [pending] = await tx<{ id: string; cause: string[]; cause_depth: number }[]>`
        select id,cause,cause_depth from routine_runs where routine_id=${routine.id} and record_id=${recordId}
          and mode='run' and status in ('queued','held') and attempt=0 and version_id=${routine.version_id}
        order by created_at desc limit 1 for update`;
        if (pending) {
          await tx`update routine_runs set change_position=${row.position}::bigint,
          cause=${tx.json([...new Set([...pending.cause, ...row.cause])])},
          cause_depth=greatest(cause_depth,${row.cause_depth ?? row.cause.length}),run_at=clock_timestamp()
          where id=${pending.id}`;
          continue;
        }
        if (remaining <= 0) {
          if (!paused)
            await pauseRoutine(tx, routine.id, 'needs_attention', 'record_backlog_over_limit');
          await tx`update routines set paused_reason='record_backlog_over_limit',
            feed_position=${previousPosition}::bigint where id=${routine.id}`;
          break pages;
        }
        if (!paused && !(await hourlyAllowance(tx, routine.id))) {
          await pauseRoutine(tx, routine.id, 'needs_attention', 'runs_held');
          paused = true;
        }
        await queueRun(tx, workspace, {
          mode: 'run',
          triggerKind: 'record',
          routineId: routine.id,
          versionId: routine.version_id,
          sourceId: routine.source_id,
          recordId,
          changePosition: row.position,
          cause: row.cause,
          causeDepth: row.cause_depth ?? row.cause.length,
          held: paused,
        });
        remaining--;
        if (paused) held++;
        else queued++;
      }
      const last = rows.at(-1)?.position;
      if (last) {
        await tx`update routines set feed_position=${last}::bigint where id=${routine.id}`;
        from = last;
      }
      if (!paused || rows.length < limit) break;
    }
    return { queued, held, blocked, cursorExpired };
  });
}

/**
 * Fires one routine's due schedule tick (§4.2, §6.5): each record matching
 * its filter gets a run, up to 200; above that the tick queues nothing and
 * the routine pauses until an admin decides. Above 2,000 it holds nothing
 * either, rather than some of them: the filter must be narrowed. Each tick
 * fires once.
 */
export async function fireSchedule(sql: Sql, workspace: string, routineId: string) {
  return inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    const [routine] = await tx<(ActiveRoutine & { next_fire_at: Date })[]>`
      select r.id,r.next_fire_at,v.id as version_id,v.source_id,s.manifest from routines r
      join routine_versions v on v.id=r.active_version_id join routine_sources s on s.id=v.source_id
      where r.id=${routineId} and r.status='active' and r.next_fire_at<=clock_timestamp() for no key update of r skip locked`;
    if (!routine) return { queued: 0 };
    const when = routine.manifest.when;
    if (when.kind !== 'schedule') {
      await tx`update routines set next_fire_at=null where id=${routineId}`;
      return { queued: 0 };
    }
    const [zoneRow] = await tx<{ zone: string | null }[]>`
      select settings->>'timeZone' as zone from workspaces where id=${workspace}`;
    const due = routine.next_fire_at;
    await tx`update routines set next_fire_at=${nextInZone(when.cron, new Date(Math.max(Date.now(), due.getTime())), zoneRow?.zone ?? 'UTC')}
      where id=${routineId}`;
    return fireTick(tx, workspace, routine, due);
  });
}

/**
 * Fires one tick of a schedule routine the caller holds locked, due at
 * `due`: a regular tick, or one an admin runs now. Every rule of a tick
 * applies; the routine's next regular time is the caller's to set.
 */
export async function fireTick(
  tx: Tx,
  workspace: string,
  routine: Pick<ActiveRoutine, 'id' | 'version_id' | 'source_id' | 'manifest'>,
  due: Date,
): Promise<{ queued: number; held?: number; matched?: number }> {
  const routineId = routine.id;
  const when = routine.manifest.when;
  if (when.kind !== 'schedule') return { queued: 0 };
  const schema = await getSchema(tx, workspace);
  // A schedule whose object or filter no longer resolves needs repair, as
  // code that no longer type-checks does (§5.3).
  if (!manifestResolves(tx, schema, routine.manifest)) {
    await pauseRoutine(tx, routineId, 'needs_attention', 'check_failed');
    return { queued: 0 };
  }
  const { matched, records } = await scheduleTargets(
    tx,
    workspace,
    schema,
    routine.manifest,
    ROUTINE_LIMITS.scheduleFanOut + 1,
  );
  // Over the cap the tick starts nothing: its runs are held and the routine
  // pauses, so an admin runs the tick once, over the cap, or discards it.
  const over = !!when.object && matched > ROUTINE_LIMITS.scheduleFanOut;
  if (over && matched > ROUTINE_LIMITS.scheduleHeldMax) {
    await pauseRoutine(tx, routineId, 'needs_attention', 'schedule_too_large');
    return { queued: 0, held: 0, matched };
  }
  const targets = !when.object
    ? [NO_RECORD]
    : over
      ? (
          await scheduleTargets(
            tx,
            workspace,
            schema,
            routine.manifest,
            ROUTINE_LIMITS.scheduleHeldMax,
          )
        ).records
      : records;
  if (over) await pauseRoutine(tx, routineId, 'needs_attention', 'schedule_over_limit');
  let queued = 0,
    held = 0,
    paused = over;
  const ran: string[] = [];
  for (const recordId of targets) {
    const real = recordId === NO_RECORD ? null : recordId;
    if (real && when.oncePerRecord && (await usedUp(tx, routineId, real))) continue;
    const [fresh] =
      await tx`insert into routine_firings(workspace_id,routine_id,kind,record_id,due_at)
        values(${workspace},${routineId},'schedule',${recordId},${due}) on conflict do nothing returning 1`;
    if (!fresh) continue;
    // The hourly cap counts scheduled runs too (§4.6): past it the rest are held.
    const allowed = !paused && (await hourlyAllowance(tx, routineId));
    const runId = await queueRun(tx, workspace, {
      mode: 'run',
      triggerKind: 'schedule',
      routineId,
      versionId: routine.version_id,
      sourceId: routine.source_id,
      recordId: real,
      runAt: due,
      held: !allowed,
    });
    ran.push(runId);
    if (allowed) queued++;
    else {
      held++;
      if (!paused) await pauseRoutine(tx, routineId, 'needs_attention', 'runs_held');
      paused = true;
    }
  }
  if (!held) return { queued, matched };
  // The pause held this tick's earlier runs too: count them as they ended up.
  const [count] = await tx<{ queued: number }[]>`
    select count(*) filter (where status='queued')::int as queued from routine_runs
    where id=any(${ran}::uuid[])`;
  const still = count?.queued ?? 0;
  return { queued: still, held: ran.length - still, matched };
}
