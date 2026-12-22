import type { Actor, AssignedItem, AssignedList } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { holdsMember } from '../records/members.js';
import { withRead } from '../records/service.js';
import type { CompiledSchema } from '../schema/compiled.js';

/** How long an assignment is news, and how many are listed. */
export const ASSIGNED_DAYS = 14;
const ASSIGNED_LIMIT = 50;

/**
 * Records someone else assigned to a person lately (member-field spec §8.5),
 * newest first. Worked out from field assertions, so nothing is stored:
 *
 * - The current assignment is the unbroken run of values that hold the person,
 *   up to the winner, among those that won when they were written. It began
 *   with the first of them. So adding someone else to a set is no news for
 *   those already in it, and neither is an older claim that arrives late and
 *   changes nothing.
 * - It leaves the list once the person writes the record after being assigned,
 *   by time written: they have picked it up. What their agents write does not
 *   count, as an agent of theirs may be what assigned them.
 */
export async function assignedTo(
  tx: Tx,
  schema: CompiledSchema,
  userId: string,
): Promise<AssignedList> {
  const fields = schema.visibleObjectIds.flatMap((objectId) => {
    const object = schema.objectsById.get(objectId);
    return object
      ? object.activeFields
          .filter((field) => field.type === 'member')
          .map((field) => ({ object, field, id: field.id as string }))
      : [];
  });
  if (fields.length === 0) return { items: [] };
  const holds = fields
    .map(
      ({ field, object, id }) => tx`(r.object_type_id = ${object.id} and a.field_id = ${id}
        and ${holdsMember(tx, field, tx`${userId}::text`)})`,
    )
    .reduce((a, b) => tx`${a} or ${b}`);
  const holdsReader = tx`coalesce(case jsonb_typeof(h.value)
    when 'array' then h.value ? ${userId} else h.value #>> '{}' = ${userId} end, false)`;
  const rows = await tx<
    {
      record_id: string;
      label: string | null;
      object_type_id: string;
      field_id: string;
      actor: Actor;
      created_at: Date;
    }[]
  >`
    select r.id as record_id, r.label, r.object_type_id, a.field_id, since.actor, since.created_at
    from field_assertions a
    join records r on r.id = a.record_id and r.deleted_at is null
    cross join lateral (
      select s.id, s.actor, s.created_at from (
        select h.id, h.actor, h.created_at, h.observed_at, ${holdsReader} as holds,
          count(*) filter (where not ${holdsReader}) over (
            order by h.observed_at desc, h.created_at desc, h.id desc) as breaks
        from (
          select w.*, max(w.observed_at) over (order by w.created_at, w.id
            rows between unbounded preceding and 1 preceding) as newest_before
          from field_assertions w
          where w.record_id = a.record_id and w.field_id = a.field_id
            and w.status in ('active', 'superseded')
        ) h
        where h.newest_before is null or h.observed_at >= h.newest_before
      ) s
      where s.holds and s.breaks = 0
      order by s.created_at, s.id limit 1
    ) since
    where a.status = 'active' and a.field_id = any(${fields.map(({ id }) => id)}::uuid[])
      and (${holds})
      and a.created_at > now() - make_interval(days => ${ASSIGNED_DAYS})
      and since.created_at > now() - make_interval(days => ${ASSIGNED_DAYS})
      and not (since.actor ->> 'type' = 'user' and since.actor ->> 'id' = ${userId})
      and not exists (
        select 1 from field_assertions w
        where w.record_id = a.record_id and w.created_at > since.created_at
          and w.actor ->> 'type' = 'user' and w.actor ->> 'id' = ${userId})
    order by since.created_at desc, since.id desc
    limit ${ASSIGNED_LIMIT + 1}`;
  const items = rows.slice(0, ASSIGNED_LIMIT).flatMap((row): AssignedItem[] => {
    const entry = fields.find(({ id }) => id === row.field_id);
    if (!entry) return [];
    return [
      {
        record: { id: row.record_id, object: entry.object.name, label: row.label },
        field: { name: entry.field.name, label: entry.field.label },
        assignedBy: row.actor,
        assignedAt: row.created_at.toISOString(),
      },
    ];
  });
  return { items, ...(rows.length > ASSIGNED_LIMIT ? { truncated: true as const } : {}) };
}

/** `GET /v1/assigned`: the list for the person the credential works for. */
export function assignedFor(sql: Sql, caller: Caller): Promise<AssignedList> {
  return withRead(sql, caller, async (tx, schema) => {
    if (!caller.person)
      throw new AppError(
        422,
        'no_person',
        'this credential does not work for a person, so nothing is assigned to it; ' +
          "filter a member field by a member's ID or email instead",
      );
    return assignedTo(tx, schema, caller.person.id);
  });
}
