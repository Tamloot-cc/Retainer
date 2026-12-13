import {
  type ActivityJob,
  type Actor,
  type JobState,
  RECORD_ACTIVITY_KINDS,
  type RecordActivityItem,
  type RecordActivityPage,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import { z } from 'zod';
import { calendarAttachments, calendarReference, entryColumns } from '../calendars/attachments.js';
import type { Caller } from '../caller.js';
import { after, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { eventDetails } from '../memory/event-links.js';
import { eventHistory, eventReferences, viaOf } from '../memory/events.js';
import { jobRows } from '../reads/jobs.js';
import { findLiveRecord } from '../records/read.js';
import { referenceRows } from '../records/references.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { presentValues, resolveFields } from './timeline.js';

export const activityInput = z.strictObject({
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.string().max(256).optional(),
  types: z.array(z.enum(RECORD_ACTIVITY_KINDS)).min(1).optional(),
  fields: z.array(z.string().min(1)).min(1).max(100).optional(),
  channel: z.string().min(1).max(100).optional(),
  q: z.string().trim().max(200).optional(),
});

type Row = { id: string; at: Date; stamp: string } & (
  | {
      kind: 'event';
      meta: {
        rank: number;
        field_id: string | null;
        via_record_id: string | null;
        job: ActivityJob | null;
      };
    }
  | { kind: 'field_change'; meta: null }
  | { kind: 'entry'; meta: { rank: number; through: string | null } }
  | { kind: 'comment'; meta: { body: string; author: Actor } }
  | { kind: 'job'; meta: { job: ActivityJob; summary: string; state: JobState } }
);

/** Match schema labels and values without indexing the keys of composite values. */
function assertionSearchText(tx: Tx, schema: CompiledSchema) {
  const values = tx`jsonb_array_elements_text(case when jsonb_typeof(a.value)='array'
    then a.value else jsonb_build_array(a.value) end)`;
  const targets = referenceRows(tx, schema, tx`array(select value::uuid from ${values})`);
  return tx`concat_ws(' ',f.label,a.actor->>'name',case f.type
    when 'relation' then (select string_agg(label,' ') from (${targets}) target)
    when 'select' then coalesce((select option->>'label'
      from jsonb_array_elements(f.settings->'options') option where option->>'value'=a.value#>>'{}'),
      a.value#>>'{}')
    when 'multi_select' then (select string_agg(coalesce(option->>'label',v.value),' ')
      from ${values} v left join jsonb_array_elements(f.settings->'options') option on option->>'value'=v.value)
    when 'money' then concat_ws(' ',a.value->>'currency',
      trim_scale((a.value->>'amountMicros')::numeric/1000000)::text)
    else (select string_agg(value#>>'{}',' ') from jsonb_path_query(a.value,
      'strict $.** ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean")') value)
    end)`;
}

/**
 * The record page includes private job outcomes and internal comments. Keep this
 * projection separate from the evidence timeline used by agents. Apply filters
 * before taking a single chronological page across all selected kinds.
 */
export async function recordActivity(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  id: string,
  input: z.infer<typeof activityInput>,
  jobsAvailable: boolean,
): Promise<RecordActivityPage> {
  const ws = caller.workspaceId;
  const record = await findLiveRecord(tx, ws, schema, id);
  const rid = record.id;
  const { limit, channel, q, cursor } = input;
  const kinds = new Set(input.types ?? RECORD_ACTIVITY_KINDS);
  const jobs = jobsAvailable && kinds.has('job');
  const branches: Fragment[] = [];
  const matches = (text: Fragment) =>
    q ? tx`strpos(lower(${text}),lower(${q}::text))>0` : tx`true`;
  const older = (at: Fragment, key: Fragment) => after(tx, at, key, cursor, true);
  // Keep only a visible job's public label. Never infer access from the contact or call.
  const jobRef = tx`jsonb_build_object('id',j.id,'name',j.name)`;
  if (kinds.has('event') || jobs) {
    const history = eventHistory(tx, schema, ws, rid, {
      where: (at, key) =>
        tx`${older(at, key)} and ${channel ? tx`e.channel=${channel}` : tx`true`}`,
      ...(!q && kinds.has('event') ? { limit: limit + 1 } : {}),
    });
    const calls = jobsAvailable
      ? tx`left join customer_conversations c on c.workspace_id=${ws} and c.event_id=h.event_id
      left join (${jobRows(tx, caller)}) j on j.id=c.job_id`
      : tx``;
    // Search only the rendered title and summary, whose field keys are schema-defined.
    const core = (key: 'title' | 'summary') =>
      tx`case r.object_type_id ${schema.eventTypeIds
        .map((type) => {
          const field = schema.objectsById.get(type)?.core?.[key];
          return tx`when ${type}::uuid then r.data->>${field?.key ?? ''}::text`;
        })
        .reduce((a, b) => tx`${a} ${b}`, tx`when null::uuid then null::text`)} end`;
    branches.push(tx`select 'event' as kind,h.event_id as id,h.occurred_at as at,
      jsonb_build_object('rank',h.rank,'field_id',h.field_id,'via_record_id',h.via_record_id,
       'job',${jobsAvailable ? tx`case when j.id is not null then ${jobRef} end` : tx`null::jsonb`}) as meta
      from ${history} h ${calls}
      ${q ? tx`join records r on r.id=h.event_id join event_records ev on ev.record_id=h.event_id` : tx``}
      where ${kinds.has('event') ? tx`true` : tx`j.id is not null`}
      and ${matches(tx`concat_ws(' ',${core('title')},${core('summary')},replace(ev.channel,'_',' '),${jobsAvailable ? tx`j.name` : tx`null`})`)}`);
  }
  if (!channel && kinds.has('entry')) {
    branches.push(tx`select 'entry' as kind,e.record_id as id,e.starts_at as at,
      jsonb_build_object('rank',h.rank,'through',h.through) as meta
      from ${calendarAttachments(tx, schema, ws, rid)} h join calendar_entries e on e.record_id=h.event_id
      join records r on r.id=e.record_id where e.starts_at<=statement_timestamp()
      and ${older(tx`e.starts_at`, tx`e.record_id`)} and ${matches(tx`r.label`)}`);
  }
  if (!channel && kinds.has('field_change')) {
    const object = schema.objectsById.get(record.object_type_id);
    const fields = object ? resolveFields(object, input.fields) : [];
    branches.push(tx`select 'field_change' as kind,a.id,a.observed_at as at,null::jsonb as meta
      from field_assertions a join fields f on f.id=a.field_id
      where a.workspace_id=${ws} and a.record_id=${rid} and a.field_id=any(${fields}::uuid[])
      and a.status in ('active','superseded') and ${older(tx`a.observed_at`, tx`a.id`)}
      and ${matches(assertionSearchText(tx, schema))}`);
  }
  if (!channel && kinds.has('comment')) {
    branches.push(tx`select 'comment' as kind,c.id,c.created_at as at,
      jsonb_build_object('body',c.body,'author',c.author) as meta from comments c
      where c.workspace_id=${ws} and c.record_id=${rid} and c.deleted_at is null
      and ${older(tx`c.created_at`, tx`c.id`)} and ${matches(tx`concat_ws(' ',c.body,c.author->>'name')`)}`);
  }
  if (!channel && jobs) {
    // A wait that only placed a call is represented by the call. A subsequent
    // decision (completion, request for help) is a distinct result.
    const summary = tx`coalesce(nullif(u.reported_ending->>'outcome',''),nullif(u.reported_ending->>'question',''),nullif(u.reported_ending#>>'{next,reason}',''),'')`;
    branches.push(tx`select 'job' as kind,u.id,u.finished_at as at,
      jsonb_build_object('job',${jobRef},'summary',${summary},'state',coalesce(u.settlement_result->>'state',j.state)) as meta
      from (${jobRows(tx, caller)}) j join job_runs u on u.workspace_id=${ws} and u.job_id=j.id
      join records focus on focus.workspace_id=${ws} and focus.id=j.focus_record_id
      where coalesce(focus.merged_into_id,focus.id)=${rid} and u.state='settled' and u.finished_at is not null
      and ${older(tx`u.finished_at`, tx`u.id`)} and ${matches(tx`concat_ws(' ',j.name,${summary})`)}
      and (u.reported_ending->>'kind' in ('finish','ask') or
        (u.changed and not exists (select 1 from job_actions a join customer_conversations c
          on c.workspace_id=a.workspace_id and c.job_action_id=a.id
          where a.workspace_id=u.workspace_id and a.first_run_id=u.id and c.event_id is not null)))`);
  }
  const rows = branches.length
    ? await tx<Row[]>`
    select t.*,t.at::text as stamp from (${branches.map((b) => tx`(${b} order by at desc,id desc limit ${limit + 1})`).reduce((a, b) => tx`${a} union all ${b}`)}) t
    order by t.at desc,t.id desc limit ${limit + 1}`
    : [];
  const result = page(rows, limit);
  const ids = (kind: Row['kind']) =>
    result.items.filter((row) => row.kind === kind).map((row) => row.id);
  const eventIds = ids('event'),
    entryIds = ids('entry');
  const events = eventIds.length
    ? await tx<{ id: string; object_type_id: string; data: Record<string, unknown> }[]>`
    select id,object_type_id,data from records where workspace_id=${ws} and id=any(${eventIds}::uuid[]) and deleted_at is null`
    : [];
  const details = await eventDetails(tx, ws, schema, events);
  const eventTypes = new Map(
    events.map((e) => [e.id, schema.objectsById.get(e.object_type_id)?.name]),
  );
  const entries = entryIds.length
    ? await tx<Parameters<typeof calendarReference>[0][]>`
    select r.id,e.starts_at,e.ends_at,e.status,${entryColumns(tx)}
    from calendar_entries e join records r on r.id=e.record_id where e.record_id=any(${entryIds}::uuid[]) and r.deleted_at is null`
    : [];
  const values = await presentValues(tx, schema, ids('field_change'));
  const attached: Extract<RecordActivityItem, { kind: 'event' }>[] = [];
  const items: RecordActivityItem[] = [];
  for (const row of result.items) {
    const at = row.at.toISOString();
    if (row.kind === 'event') {
      const event = details.get(row.id),
        object = eventTypes.get(row.id);
      if (!event || !object) continue;
      const item = {
        id: row.id,
        object,
        event,
        via: viaOf(schema, row.meta),
        kind: 'event' as const,
        at,
        ...(row.meta.job ? { job: row.meta.job } : {}),
      };
      attached.push(item);
      items.push(item);
    } else if (row.kind === 'entry') {
      const entry = entries.find((e) => e.id === row.id);
      if (entry) items.push({ kind: 'entry', at, ...calendarReference({ ...entry, ...row.meta }) });
    } else if (row.kind === 'field_change') {
      const value = values.get(row.id);
      if (value?.kind === 'field_change') items.push(value);
    } else if (row.kind === 'job') {
      items.push({ kind: 'job', id: row.id, at, ...row.meta });
    } else {
      items.push({ kind: 'comment', id: row.id, at, ...row.meta });
    }
  }
  const channels = cursor
    ? undefined
    : (
        await tx<{ channel: string }[]>`
    select distinct e.channel from ${eventHistory(tx, schema, ws, rid)} h join event_records e on e.record_id=h.event_id
    where e.channel is not null order by e.channel`
      ).map((r) => r.channel);
  return {
    items,
    channels,
    nextCursor: result.nextCursor,
    references: await eventReferences(tx, schema, attached),
  };
}
