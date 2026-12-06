import type { CalendarSourceMode, MemberCalendarSources } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { withRead, withWrite } from '../records/service.js';
import { detachCopies, loadSources, type SourceRow, toSources } from './provider.js';

type Row = {
  id: string;
  name: string;
  installation_id: string;
  connection_id: string;
  sources_listed: boolean;
  sources_revision: number;
  observation: string;
};

/** Only the person whose calendar it is chooses its sources (calendars spec 5.7). */
function owner(caller: Caller) {
  if (caller.actor.type !== 'user' || caller.installation || caller.run)
    throw forbidden('only the calendar owner can choose its calendars');
  return caller.actor.id;
}

/** The caller's own live member calendars, or one of them, locked for a change. */
function ownCalendars(tx: Tx, caller: Caller, me: string, id?: string) {
  return tx<Row[]>`
    select id,name,installation_id,connection_id,sources_listed,sources_revision,observation
    from calendars where workspace_id=${caller.workspaceId} and kind='member'
      and owner_id=${me} and state<>'disconnected'
      ${id ? tx`and id=${id} for update` : tx`order by name,id`}`;
}

/** The caller's own member calendars and their sources. */
export async function memberSources(sql: Sql, caller: Caller): Promise<MemberCalendarSources> {
  const me = owner(caller);
  return withRead(sql, caller, async (tx) => {
    const rows = await ownCalendars(tx, caller, me);
    const sources = await tx<(SourceRow & { calendar_id: string })[]>`
      select calendar_id,key,name,is_primary,mode from calendar_sources
      where calendar_id=any(${rows.map((row) => row.id)}::uuid[]) order by position,key`;
    return {
      calendars: rows.map((row) => ({
        id: row.id,
        name: row.name,
        installation: row.installation_id,
        connection: row.connection_id,
        listed: row.sources_listed,
        revision: row.sources_revision,
        sources: toSources(sources.filter((source) => source.calendar_id === row.id)),
      })),
    };
  });
}

/**
 * Saves the owner's choices. A source switched off, or from import to busy,
 * is redacted at once; a source switched on makes the calendar sync again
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
    const [calendar] = await ownCalendars(tx, caller, me, id);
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
    const sources = toSources(rows).map((source) => ({
      ...source,
      mode: input.modes[source.key] ?? source.mode,
    }));
    if (!changes.length) return { revision: calendar.sources_revision, sources };
    const shrunk = changes.filter(({ mode }) => mode !== 'import');
    if (shrunk.length) {
      const primary = shrunk.find(({ row }) => row.is_primary);
      const other = shrunk.filter(({ row }) => !row.is_primary);
      const keys = other.map(({ row }) => row.key);
      const busyKeys = other.filter(({ mode }) => mode === 'busy').map(({ row }) => row.key);
      await detachCopies(
        tx,
        context,
        id,
        Number(calendar.observation),
        tx`(${!!primary} and c.source is null or c.source=any(${keys}::text[]))`,
        tx`(${primary?.mode === 'busy'} and c.source is null or c.source=any(${busyKeys}::text[])) is true`,
      );
    }
    await tx`update calendar_sources s set mode=v.mode
      from unnest(${changes.map(({ row }) => row.key)}::text[],${changes.map(({ mode }) => mode)}::text[]) as v(key,mode)
      where s.calendar_id=${id} and s.key=v.key`;
    const resync = changes.some(({ mode }) => mode !== 'off');
    // A scan begun under the old choices cannot publish under the new revision.
    await tx`update calendar_observations set closed_at=clock_timestamp()
      where calendar_id=${id} and closed_at is null`;
    const [saved] = await tx<{ sources_revision: number }[]>`
      update calendars set sources_revision=sources_revision+1,
        state=case when ${resync} and state='active' then 'syncing' else state end
      where id=${id} returning sources_revision`;
    return { revision: Number(saved?.sources_revision), sources };
  });
}
