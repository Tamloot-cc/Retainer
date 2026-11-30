import type { CalendarSourceMode, MemberCalendarSources } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { withRead, withWrite } from '../records/service.js';
import { loadSources, toSources, withdrawCopies } from './provider.js';

type Row = {
  id: string;
  name: string;
  installation_id: string;
  connection_id: string;
  sources_listed: boolean;
  sources_revision: number;
  observation: string;
  state: string;
};

/** Only the person whose calendar it is chooses its sources (calendars spec 5.7). */
function owner(caller: Caller) {
  if (caller.actor.type !== 'user' || caller.installation || caller.run)
    throw forbidden('only the calendar owner can choose its calendars');
  return caller.actor.id;
}

/** The caller's own member calendars and their sources. */
export async function memberSources(sql: Sql, caller: Caller): Promise<MemberCalendarSources> {
  const me = owner(caller);
  return withRead(sql, caller, async (tx) => {
    const rows = await tx<Row[]>`
      select id,name,installation_id,connection_id,sources_listed,sources_revision,observation,state
      from calendars where workspace_id=${caller.workspaceId} and kind='member'
        and owner_id=${me} and state<>'disconnected' order by name,id`;
    return {
      calendars: await Promise.all(
        rows.map(async (row) => ({
          id: row.id,
          name: row.name,
          installation: row.installation_id,
          connection: row.connection_id,
          listed: row.sources_listed,
          revision: row.sources_revision,
          sources: toSources(await loadSources(tx, row.id)),
        })),
      ),
    };
  });
}

/**
 * Saves the owner's choices. A source switched off, or from import to busy,
 * is withdrawn at once; a source switched on makes the calendar sync again
 * before its free time is trusted.
 */
export async function saveSources(
  sql: Sql,
  caller: Caller,
  id: string,
  input: { revision: number; modes: Record<string, CalendarSourceMode> },
) {
  const me = owner(caller);
  return withWrite(sql, caller, async (tx, context) => {
    const [calendar] = await tx<Row[]>`
      select id,name,installation_id,connection_id,sources_listed,sources_revision,observation,state
      from calendars where id=${id} and workspace_id=${caller.workspaceId} and kind='member'
        and owner_id=${me} and state<>'disconnected' for update`;
    if (!calendar) throw notFound('calendar');
    if (calendar.sources_revision !== input.revision)
      throw new AppError(409, 'revision_conflict', 'the calendar list changed; reload it');
    const rows = await loadSources(tx, id);
    if (!rows.length)
      throw new AppError(
        409,
        'sources_not_listed',
        'this calendar has not listed its calendars yet',
      );
    const unknown = Object.keys(input.modes).filter((key) => !rows.some((row) => row.key === key));
    if (unknown.length)
      throw new AppError(422, 'unknown_source', 'choose only calendars on this list', { unknown });
    const changes = rows.flatMap((row) => {
      const mode = input.modes[row.key] ?? row.mode;
      return mode === row.mode ? [] : [{ row, mode }];
    });
    if (!changes.length) return { revision: calendar.sources_revision, sources: toSources(rows) };
    const rank = { off: 0, busy: 1, import: 2 } as const;
    const shrunk = changes.filter(({ row, mode }) => rank[mode] < rank[row.mode]);
    for (const { row } of shrunk)
      await withdrawCopies(
        tx,
        context,
        id,
        Number(calendar.observation),
        row.is_primary ? tx`source is null` : tx`source=${row.key}`,
      );
    await tx`update calendar_sources s set mode=v.mode
      from unnest(${changes.map(({ row }) => row.key)}::text[],${changes.map(({ mode }) => mode)}::text[]) as v(key,mode)
      where s.calendar_id=${id} and s.key=v.key`;
    const resync = changes.some(({ mode }) => mode !== 'off');
    if (resync)
      // A scan begun under the old choices must not mark the new ones as covered.
      await tx`update calendar_observations set closed_at=clock_timestamp()
        where calendar_id=${id} and closed_at is null`;
    const [saved] = await tx<{ sources_revision: number }[]>`
      update calendars set sources_revision=sources_revision+1,
        state=case when ${resync} and state='active' then 'syncing' else state end
      where id=${id} returning sources_revision`;
    return {
      revision: saved?.sources_revision ?? calendar.sources_revision + 1,
      sources: toSources(await loadSources(tx, id)),
    };
  });
}
