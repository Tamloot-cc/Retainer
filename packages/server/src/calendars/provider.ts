import type { ExtensionManifest } from '@retainer/extension';
import {
  CALENDAR_ENTRY_TYPE_ID,
  type CalendarCopy,
  type CalendarResponse,
  type CalendarSource,
  type CalendarSourceMode,
  isIanaTimeZone,
  normalizeEmail,
} from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import {
  inWorkspace,
  jsonValue,
  lockCalendarMeetings,
  lockCalendarParticipants,
  lockSchemaShared,
  type Tx,
} from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { admitRun } from '../extension-runtime/admission.js';
import { requestHash } from '../idempotency.js';
import {
  addLinks,
  loadLinks,
  lockLinkTargets,
  MAX_PARTICIPANTS,
  matchEmails,
  normalizeParticipants,
} from '../memory/event-links.js';
import { findLiveRecord } from '../records/read.js';
import { withRead, withWrite } from '../records/service.js';
import { prepareValues } from '../records/values.js';
import { sameValue } from '../records/winner.js';
import {
  insertRecord,
  type LockedRecord,
  lockRecord,
  markDeleted,
  type WriteContext,
  writeFields,
} from '../records/write.js';
import { ENTRY_DEFAULTS, validateCalendarEntry } from './entry.js';

type Clock = { generation: number; token: number };
type Window = { from: string; to: string };
type EntryCopy = Extract<CalendarCopy, { change: 'entry' }>;
type Calendar = {
  id: string;
  kind: 'member' | 'resource';
  owner_email: string | null;
  observation: string;
  completed_observation: string;
  state: string;
  sources_revision: number;
};
type Copy = {
  calendar_id: string;
  source_item_id: string;
  meeting_key: string | null;
  observation: string;
  provider_updated_at: Date | null;
  seen_at: Date;
  starts_at: Date | null;
  ends_at: Date | null;
  state: string;
  authority: boolean;
  response: CalendarResponse | null;
  details: { provider: string; installation: string; entry: EntryCopy['entry'] } | null;
};

function checkWindow({ from, to }: Window) {
  if (Date.parse(from) >= Date.parse(to))
    throw new AppError(422, 'invalid_range', 'to must be after from');
}

function meetingKey(copy: EntryCopy): string {
  return requestHash([
    normalizeEmail(copy.key.organizer),
    copy.key.uid,
    copy.key.occurrence?.length === 10
      ? copy.key.occurrence
      : copy.key.occurrence
        ? new Date(copy.key.occurrence).toISOString()
        : '',
  ]);
}

async function replaceParticipants(tx: Tx, context: WriteContext, id: string, copies: Copy[]) {
  const people = new Map<string, EntryCopy['entry']['participants'][number]>();
  for (const copy of copies) {
    for (const person of copy.details?.entry.participants ?? []) {
      const email = normalizeEmail(person.email);
      if (email && !people.has(email)) people.set(email, person);
    }
  }
  await lockCalendarParticipants(tx, context.workspaceId);
  await tx`delete from event_links where event_id=${id} and link='participant'`;
  await addLinks(
    tx,
    context.workspaceId,
    context.schema,
    id,
    await loadLinks(tx, context.workspaceId, id),
    {
      participants: normalizeParticipants(
        [...people]
          .slice(0, MAX_PARTICIPANTS)
          .map(([handle, person]) => ({ handle, role: person.role })),
      ),
      about: [],
      preserveAbout: true,
    },
  );
  const responses = [...people].filter(([, person]) => person.response);
  if (responses.length)
    await tx`update event_links l set response=v.response
      from unnest(${responses.map(([handle]) => handle)}::text[],
        ${responses.map(([, person]) => person.response as string)}::text[]) as v(handle,response)
      where l.event_id=${id} and l.link='participant' and l.handle=v.handle`;
}

export async function projectMeeting(tx: Tx, context: WriteContext, key: string, redact = false) {
  const workspace = context.workspaceId;
  const [meeting] = await tx<{ record_id: string | null; suppressed: boolean; private: boolean }[]>`
    select record_id,suppressed,private from calendar_meetings where workspace_id=${workspace} and key=${key}`;

  const copies = await tx<Copy[]>`
    select p.* from calendar_copies p join calendars c on p.calendar_id=c.id where p.workspace_id=${workspace} and p.meeting_key=${key}
    order by case when p.state='live' and p.authority and c.kind='member' then 0 when p.state='live' then 1 else 2 end,
      coalesce((p.details->>'updated')::timestamptz,p.seen_at) desc, p.calendar_id,p.source_item_id`;
  const eligible = copies.filter((c) => c.details && (c.state === 'live' || c.state === 'frozen'));
  const winner = eligible[0]?.details;
  const cancelled = copies.some((copy) => copy.state === 'cancelled');
  const [current] = meeting?.record_id
    ? await tx<LockedRecord[]>`
    select id,object_type_id,data,deleted_at,merged_into_id from records
    where id=${meeting.record_id} and workspace_id=${workspace} for no key update`
    : [];
  if (redact && current && !meeting?.private) {
    // Old assertions can contain a copy's details even when another copy wins now.
    await context.changes?.redactCalendarParticipants(tx, current.id);
    await tx`delete from field_assertions where record_id=${current.id}`;
    await tx`update records set data='{}',label=null,search=''::tsvector where id=${current.id}`;
    current.data = {};
    if (!winner || meeting?.suppressed || current.deleted_at) {
      await markDeleted(tx, context, [current.id], { suppressCalendar: false });
      await tx`delete from event_links where event_id=${current.id} and link='participant'`;
      await tx`delete from calendar_entries where record_id=${current.id}`;
      await tx`update calendar_meetings set private=true where workspace_id=${workspace} and key=${key}`;
      if (!winner) return;
    }
  }

  if (meeting?.suppressed || (current?.deleted_at && !meeting?.private)) {
    // A local delete removes the visible record. The provider still controls busy time.
    if (meeting?.record_id)
      await tx`delete from calendar_entry_calendars where record_id=${meeting.record_id}`;
    await tx`delete from calendar_busy b using calendar_copies c
      where c.workspace_id=${workspace} and c.meeting_key=${key}
        and b.calendar_id=c.calendar_id and b.source_item_id=c.source_item_id and c.state in ('live','frozen')`;
    if (
      !cancelled &&
      winner?.entry.showAs === 'busy' &&
      winner.entry.startsAt !== winner.entry.endsAt
    ) {
      const live = eligible.filter((copy) => copy.state === 'live');
      if (live.length)
        await tx`insert into calendar_busy(workspace_id,calendar_id,source_item_id,starts_at,ends_at)
          select ${workspace},v.calendar_id,v.source_item_id,${winner.entry.startsAt},${winner.entry.endsAt}
          from unnest(${live.map((copy) => copy.calendar_id)}::uuid[],
            ${live.map((copy) => copy.source_item_id)}::text[]) as v(calendar_id,source_item_id)`;
    }
    return;
  }
  // An attendee replay cannot republish a redacted cancellation. The
  // organizer must restore the shared item before it becomes readable again.
  if (meeting?.private && cancelled) return;

  const object = context.schema.objectsByUniversalId.get(CALENDAR_ENTRY_TYPE_ID);
  if (!object) throw new Error('workspace has no calendar entry type');

  if (
    !winner &&
    (!meeting?.record_id ||
      meeting.private ||
      (!cancelled && copies.some((c) => c.state === 'unmatched')))
  ) {
    if (meeting?.record_id)
      await tx`delete from calendar_entry_calendars where record_id=${meeting.record_id}`;
    return;
  }

  const actor = winner
    ? { type: 'integration' as const, id: winner.installation, name: winner.provider }
    : context.actor;
  const writer = { ...context, actor };
  if (meeting?.private && meeting.record_id) {
    await context.changes?.capture(tx, meeting.record_id);
    await tx`update records set deleted_at=null where id=${meeting.record_id}`;
  }
  const record = current ?? (await insertRecord(tx, writer, object));
  if (!current)
    await tx`
    insert into calendar_meetings (workspace_id,key,record_id) values (${workspace},${key},${record.id})
    on conflict (workspace_id,key) do update set record_id=excluded.record_id`;
  await context.changes?.capture(tx, record.id);
  if (meeting?.private)
    await tx`update calendar_meetings set private=false where workspace_id=${workspace} and key=${key}`;
  let fields: Record<string, unknown> = { status: 'cancelled' };
  if (winner) {
    const { participants: _, conferenceLink, sourceLink, ...entry } = winner.entry;
    fields = {
      ...entry,
      title: entry.title || ENTRY_DEFAULTS.title,
      source: winner.provider,
      summary: entry.summary ?? null,
      location: entry.location ?? null,
      timeZone: entry.timeZone ?? null,
      conferenceLink: conferenceLink ? { primary: { url: conferenceLink } } : null,
      sourceLink: sourceLink ? { primary: { url: sourceLink } } : null,
      status: cancelled ? 'cancelled' : entry.status,
    };
  }
  const writes = prepareValues(object, fields, 'update');
  for (const [field, value] of writes) {
    if (sameValue(record.data[field.key] ?? null, value)) writes.delete(field);
  }
  if (writes.size)
    await writeFields(tx, writer, object, record, writes, { calendarProjection: true });
  if (winner) await replaceParticipants(tx, writer, record.id, eligible);
  await tx`delete from calendar_entry_calendars where record_id=${record.id}`;
  if (!cancelled) {
    const live = new Map<string, Copy>();
    for (const copy of eligible)
      if (copy.state === 'live' && !live.has(copy.calendar_id)) live.set(copy.calendar_id, copy);
    const occupied = [...live.values()];
    if (occupied.length)
      await tx`
      insert into calendar_entry_calendars (workspace_id,calendar_id,record_id,response)
      select ${workspace},v.calendar_id,${record.id},v.response
      from unnest(${occupied.map((copy) => copy.calendar_id)}::uuid[],
        ${occupied.map((copy) => copy.response)}::text[]) as v(calendar_id,response)`;
  }
}

export type SourceRow = {
  key: string;
  name: string;
  is_primary: boolean;
  mode: CalendarSourceMode;
};

export function toSources(rows: SourceRow[]): CalendarSource[] {
  return rows.map((row) => ({
    key: row.key,
    name: row.name,
    primary: row.is_primary,
    mode: row.mode,
  }));
}

export async function loadSources(tx: Tx, calendar: string) {
  return tx<SourceRow[]>`select key,name,is_primary,mode from calendar_sources
    where calendar_id=${calendar} order by position,key`;
}

/**
 * A copy's source mode (calendars spec 5.7). A calendar whose provider has
 * not listed its sources yet syncs only its primary calendar.
 */
function sourceMode(sources: SourceRow[], key: string | undefined): CalendarSourceMode {
  if (!sources.length) return key === undefined ? 'import' : 'off';
  const row =
    key === undefined ? sources.find((s) => s.is_primary) : sources.find((s) => s.key === key);
  return row?.mode ?? 'off';
}

/** What core stores for a copy from a source in this mode; null when it stores nothing. */
function applySourceMode(copy: CalendarCopy, mode: CalendarSourceMode): CalendarCopy | null {
  if (copy.change === 'withdraw' || copy.change === 'cancel') return copy;
  if (mode === 'off') return null;
  if (copy.change === 'entry' && copy.self?.response === 'declined') {
    const { calendar, sourceItemId, source, updated } = copy;
    return { change: 'withdraw', calendar, sourceItemId, source, updated };
  }
  if (mode === 'busy' && copy.change === 'entry') {
    const { change: _, key: _key, self: _self, entry, ...identity } = copy;
    const { startsAt, endsAt, showAs } = entry;
    return { ...identity, change: 'busy_only', startsAt, endsAt, showAs };
  }
  return copy;
}

/**
 * The addresses a copy's own calendar stands for: the member's, and the
 * source calendar's when its key is an address. They never qualify a meeting.
 */
function ownEmails(owner: string | null, copy: EntryCopy) {
  const source = copy.source && z.email().safeParse(copy.source).success ? copy.source : null;
  return new Set([owner, source].flatMap((value) => (value ? [normalizeEmail(value)] : [])));
}

function otherGuestEmails(owner: string | null, copy: EntryCopy) {
  const own = ownEmails(owner, copy);
  return copy.entry.participants.flatMap((person) => {
    const email = normalizeEmail(person.email);
    return email && !own.has(email) && !person.resource ? [email] : [];
  });
}

async function qualifiesForMember(
  tx: Tx,
  context: WriteContext,
  owner: string | null,
  copy: EntryCopy,
  grant: 'guests' | 'participants',
) {
  const emails = otherGuestEmails(owner, copy);
  if (grant === 'guests') return emails.length > 0;
  // Old releases keep the scope their workspace approved.
  const matched = await matchEmails(tx, context.workspaceId, context.schema, emails);
  const live = await lockLinkTargets(
    tx,
    context.workspaceId,
    context.schema,
    [...matched.values()].flatMap((entry) => entry.live),
  );
  return [...matched.values()].some(
    (entry) =>
      new Set(
        entry.live.flatMap((id) => {
          const record = live.get(id);
          return record && !record.deleted ? [record.id] : [];
        }),
      ).size === 1,
  );
}

/**
 * Withdraws a calendar's contributing copies that match `condition`, as a
 * closed scan does for items it no longer saw (calendars spec 5.6).
 */
async function withdrawCopies(
  tx: Tx,
  context: WriteContext,
  calendar: string,
  observation: number,
  condition: ReturnType<Tx>,
) {
  const absent = tx`calendar_id=${calendar} and ${condition}
    and state in ('live','frozen','busy','private','unmatched')`;
  const missing = await tx<
    { meeting_key: string | null }[]
  >`select meeting_key from calendar_copies where ${absent}`;
  const keys = [
    ...new Set(missing.flatMap((copy) => (copy.meeting_key ? [copy.meeting_key] : []))),
  ];
  await lockCalendarMeetings(tx, context.workspaceId, keys);
  await tx`delete from calendar_busy where calendar_id=${calendar} and source_item_id in
    (select source_item_id from calendar_copies where ${absent})`;
  await tx`update calendar_copies set state='withdrawn',details=null,authority=false,
    observation=greatest(observation,${observation}) where ${absent}`;
  for (const key of keys) await projectMeeting(tx, context, key);
}

/**
 * Copies from the calendar's chosen sources, the only ones a scan reads. A
 * calendar whose provider has not listed its sources syncs only its primary.
 */
function chosenSource(tx: Tx, calendar: string) {
  return tx`(case when source is null then not exists (select 1 from calendar_sources s
      where s.calendar_id=${calendar} and s.is_primary and s.mode='off')
    else source in (select key from calendar_sources s where s.calendar_id=${calendar} and s.mode<>'off') end)`;
}

/**
 * A source downgrade removes occupancy and details immediately, retaining busy
 * intervals when the member chooses busy only. Off detaches without cancellation.
 */
export async function detachCopies(
  tx: Tx,
  context: WriteContext,
  calendar: string,
  observation: number,
  condition: ReturnType<Tx>,
  toBusy = tx`false`,
) {
  const matched = tx`c.calendar_id=${calendar} and ${condition}
    and (c.state in ('live','busy','private','unmatched','cancelled')
      or ((${toBusy}) and c.state in ('frozen','withdrawn')))`;
  const rows = await tx<{ meeting_key: string | null; redact: boolean }[]>`
    select c.meeting_key,(${toBusy}) as redact from calendar_copies c where ${matched}`;
  const keys = new Map<string, boolean>();
  for (const row of rows)
    if (row.meeting_key) keys.set(row.meeting_key, row.redact || !!keys.get(row.meeting_key));
  await lockCalendarMeetings(tx, context.workspaceId, [...keys.keys()]);
  await tx`delete from calendar_busy b using calendar_copies c
    where b.calendar_id=c.calendar_id and b.source_item_id=c.source_item_id
      and ${matched} and not (${toBusy})`;
  await tx`insert into calendar_busy (workspace_id,calendar_id,source_item_id,starts_at,ends_at)
    select c.workspace_id,c.calendar_id,c.source_item_id,c.starts_at,c.ends_at from calendar_copies c
    where ${matched} and (${toBusy}) and c.state='live'
      and c.details->'entry'->>'showAs'='busy' and c.starts_at<c.ends_at
    on conflict (calendar_id,source_item_id) do nothing`;
  await tx`update calendar_copies c set details=null,authority=(c.state='cancelled' and c.authority),response=null,
    meeting_key=case when (${toBusy}) and c.state<>'cancelled' then null else c.meeting_key end,
    state=case when c.state in ('cancelled','withdrawn') then c.state
      when (${toBusy}) then 'busy' when c.meeting_key is null then 'withdrawn' else 'unmatched' end,
    observation=greatest(c.observation,${observation}) where ${matched}`;
  for (const [key, redact] of keys) await projectMeeting(tx, context, key, redact);
}

export class CalendarProvider {
  constructor(
    private readonly sql: Sql,
    private readonly manifest: (registration: string, digest: string) => ExtensionManifest,
  ) {}

  private async grant(tx: Tx, caller: Caller) {
    const binding = caller.run ?? caller.installation;
    if (!binding) throw forbidden('a calendar provider credential is required');
    const [installation] = await tx<
      { release_digest: string; generation: number; granted_uses: string[] }[]
    >`
      select release_digest,generation,granted_uses from extension_installations
      where id=${binding.installationId} and workspace_id=${caller.workspaceId}`;
    if (!installation) throw notFound('installation');
    const manifest = this.manifest(binding.registrationId, installation.release_digest);
    if (
      !manifest.calendar ||
      manifest.requestedActor !== 'integration' ||
      !installation.granted_uses.includes(`calendar_${manifest.calendar.qualify}`) ||
      !binding.scopes.includes('write')
    )
      throw forbidden('this release has no calendar write grant');
    return {
      installation: binding.installationId,
      generation: caller.run?.connectionGeneration ?? installation.generation,
      connection: caller.run?.connectionId ?? null,
      qualify: manifest.calendar.qualify,
      provider: manifest.name,
    };
  }

  async registerMember(
    caller: Caller,
    input: { account: string; email: string; timeZone?: string; syncInterval: number },
  ) {
    const run = caller.run;
    const connectionId = run?.connectionId;
    if (!run || !connectionId) throw forbidden('a member connection is required');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitRun(tx, caller.workspaceId, run, false, 'runtime');
      const grant = await this.grant(tx, caller);
      const [job] = await tx`select trigger_kind from extension_jobs where id=${run.jobId}`;
      if (job?.trigger_kind !== 'connect' || grant.qualify === 'all')
        throw forbidden('a member calendar must be verified at connection setup');
      if (input.timeZone && !isIanaTimeZone(input.timeZone))
        throw new AppError(422, 'invalid_time_zone', 'use an IANA time zone');
      const workspace = caller.workspaceId;
      const [connection] = await tx<{ owner_id: string; source_account_id: string | null }[]>`
        select owner_id,source_account_id from extension_connections where id=${connectionId} for update`;
      if (!connection) throw notFound('connection');
      const identity = requestHash([input.account]);
      const [account] = await tx<{ id: string }[]>`
        insert into source_accounts (workspace_id,registration_id,provider,namespace,identity)
        values (${workspace},${run.registrationId},${grant.provider},${identity},${identity})
        on conflict (workspace_id,registration_id,provider,namespace) do update set namespace=excluded.namespace returning id`;
      if (!account) throw new Error('failed to verify calendar account');
      if (connection.source_account_id && connection.source_account_id !== account.id) {
        throw new AppError(
          409,
          'account_mismatch',
          'disconnect before connecting a different calendar account',
        );
      }
      const [other] = await tx`select 1 from calendars where source_account_id=${account.id}
        and owner_id<>${connection.owner_id} and state<>'disconnected'`;
      if (other)
        throw new AppError(
          409,
          'source_account_in_use',
          'this calendar account is already connected',
        );
      await tx`update extension_connections set source_account_id=${account.id} where id=${connectionId}`;
      const email = normalizeEmail(input.email);
      const [calendar] = await tx<{ id: string }[]>`
        insert into calendars (workspace_id,kind,owner_id,owner_email,name,time_zone,installation_id,
          connection_id,source_account_id,sync_interval,state)
        values (${workspace},'member',${connection.owner_id},${email},${email},${input.timeZone ?? null},${grant.installation},
          ${connectionId},${account.id},${input.syncInterval},'syncing')
        on conflict (workspace_id,installation_id,owner_id,source_account_id) do update set
          connection_id=excluded.connection_id,owner_email=excluded.owner_email,name=excluded.name,
          time_zone=excluded.time_zone,sync_interval=excluded.sync_interval,state='syncing'
        returning id`;
      return { id: calendar?.id, generation: grant.generation };
    });
  }

  async registerResource(
    caller: Caller,
    input: { key: string; name: string; record?: string; timeZone?: string; syncInterval?: number },
  ) {
    return withWrite(this.sql, caller, async (tx, context) => {
      const grant = await this.grant(tx, caller);
      if (grant.connection || grant.qualify !== 'all')
        throw forbidden('a scheduler grant is required');
      if (input.record) await lockRecord(tx, context.workspaceId, input.record);
      if (input.timeZone && !isIanaTimeZone(input.timeZone))
        throw new AppError(422, 'invalid_time_zone', 'use an IANA time zone');
      const [calendar] = await tx<{ id: string }[]>`
        insert into calendars (workspace_id,kind,record_id,resource_key,name,time_zone,installation_id,sync_interval,state)
        values (${context.workspaceId},'resource',${input.record ?? null},${input.key},${input.name},
          ${input.timeZone ?? null},${grant.installation},${input.syncInterval ?? null},
          ${input.syncInterval ? 'syncing' : 'active'})
        on conflict (workspace_id,installation_id,resource_key) do update set
          name=excluded.name,time_zone=excluded.time_zone,record_id=excluded.record_id,sync_interval=excluded.sync_interval,
          state=case when excluded.sync_interval is null then 'active'
            when calendars.sync_interval is null or calendars.state='disconnected' then 'syncing'
            else calendars.state end returning id`;
      return { id: calendar?.id, generation: grant.generation };
    });
  }

  private async lockCalendar(tx: Tx, caller: Caller, id: string, generation: number) {
    const grant = await this.grant(tx, caller);
    if (generation !== grant.generation)
      throw new AppError(409, 'stale_generation', 'calendar generation changed');
    const [calendar] = await tx<Calendar[]>`
      select id,kind,owner_email,observation,completed_observation,state,sources_revision from calendars
      where id=${id} and workspace_id=${caller.workspaceId} and installation_id=${grant.installation}
        and connection_id is not distinct from ${grant.connection}::uuid for update`;
    if (!calendar || calendar.state === 'disconnected') throw notFound('calendar');
    return { calendar, grant };
  }

  /** The provider's view of the member's choices (calendars spec 5.7). */
  async sources(caller: Caller, id: string) {
    return withRead(this.sql, caller, async (tx) => {
      const grant = await this.grant(tx, caller);
      const [calendar] = await tx<{ sources_revision: number }[]>`
        select sources_revision from calendars where id=${id} and workspace_id=${caller.workspaceId}
          and installation_id=${grant.installation} and connection_id is not distinct from ${grant.connection}::uuid
          and state<>'disconnected'`;
      if (!calendar) throw notFound('calendar');
      return { revision: calendar.sources_revision, sources: toSources(await loadSources(tx, id)) };
    });
  }

  /**
   * Replaces the provider's list of sources. Known keys keep the member's
   * choice; a source that disappeared is removed and its copies withdrawn.
   */
  async reportSources(
    caller: Caller,
    id: string,
    input: {
      generation: number;
      listed: boolean;
      sources: { key: string; name: string; primary: boolean }[];
    },
  ) {
    return withWrite(this.sql, caller, async (tx, context) => {
      const { calendar } = await this.lockCalendar(tx, caller, id, input.generation);
      const before = await loadSources(tx, id);
      const known = new Map(before.map((source) => [source.key, source]));
      const next = input.sources.map((source, position) => ({
        ...source,
        position,
        mode:
          known.get(source.key)?.mode ?? (source.primary ? ('import' as const) : ('off' as const)),
      }));
      const gone = before.filter(
        (source) => !next.some((item) => item.key === source.key) && !source.is_primary,
      );
      if (gone.length)
        await detachCopies(
          tx,
          context,
          id,
          Number(calendar.observation),
          tx`source=any(${gone.map((source) => source.key)}::text[])`,
        );
      const sources = next.map(({ key, name, primary, mode }) => ({ key, name, primary, mode }));
      const same = JSON.stringify(sources) === JSON.stringify(toSources(before));
      // The hourly list rarely changes: then nothing is written.
      if (!same) {
        await tx`delete from calendar_sources where calendar_id=${id}`;
        await tx`insert into calendar_sources (workspace_id,calendar_id,key,name,is_primary,mode,position)
          select ${caller.workspaceId},${id},v.key,v.name,v.is_primary,v.mode,v.position
          from unnest(${next.map((s) => s.key)}::text[],${next.map((s) => s.name)}::text[],
            ${next.map((s) => s.primary)}::boolean[],${next.map((s) => s.mode)}::text[],
            ${next.map((s) => s.position)}::int[]) as v(key,name,is_primary,mode,position)`;
      }
      // A renamed calendar needs no rescan; a new, removed or re-moded one does.
      const rescan =
        before.length !== next.length ||
        next.some((source) => {
          const old = known.get(source.key);
          return !old || old.is_primary !== source.primary || old.mode !== source.mode;
        });
      if (rescan)
        await tx`update calendar_observations set closed_at=clock_timestamp()
          where calendar_id=${id} and closed_at is null`;
      const [saved] = await tx<{ sources_revision: number }[]>`
        update calendars set sources_listed=${input.listed},
          sources_revision=sources_revision+${rescan ? 1 : 0}
        where id=${id} returning sources_revision`;
      return { revision: Number(saved?.sources_revision), sources };
    });
  }

  async observe(
    caller: Caller,
    input: { calendar: string; generation: number; sources?: number },
    window?: Window,
  ) {
    if (window) checkWindow(window);
    return withWrite(this.sql, caller, async (tx) => {
      const { calendar } = await this.lockCalendar(tx, caller, input.calendar, input.generation);
      // A save between reading the choices and opening this observation would
      // escape the save's close (calendars spec 5.7): read them again.
      if (input.sources !== undefined && input.sources !== calendar.sources_revision)
        throw new AppError(409, 'sources_changed', 'the calendar sources changed; read them again');
      const [next] = await tx<{ observation: string }[]>`
        update calendars set observation=observation+1 where id=${calendar.id} returning observation`;
      const token = Number(next?.observation);
      await tx`insert into calendar_observations (workspace_id,calendar_id,token,generation,covered_from,covered_to)
        values (${caller.workspaceId},${calendar.id},${token},${input.generation},${window?.from ?? null},${window?.to ?? null})`;
      return { token, generation: input.generation };
    });
  }

  async ownCopy(caller: Caller, id: string, includeCancelled: boolean) {
    return withRead(this.sql, caller, async (tx) => {
      const grant = await this.grant(tx, caller);
      if (!grant.connection) throw forbidden('a member calendar is required');
      const [copy] = await tx<
        { calendar_id: string; source_item_id: string; authority: boolean }[]
      >`
        select p.calendar_id,p.source_item_id,p.authority
        from calendar_copies p join calendars c on c.id=p.calendar_id
        join calendar_meetings m on m.workspace_id=p.workspace_id and m.key=p.meeting_key
        where m.record_id=${id} and not m.private and not m.suppressed
          and c.connection_id=${grant.connection} and c.installation_id=${grant.installation}
          and (p.state='live' or (${includeCancelled} and p.state='cancelled'))
          and p.source is null
        order by p.authority desc,p.source_item_id limit 1`;
      if (!copy)
        throw new AppError(404, 'not_on_calendar', 'this meeting has no copy on your calendar');
      if (!copy.authority)
        throw new AppError(403, 'not_organizer', 'you must organize this meeting to change it');
      return {
        calendar: copy.calendar_id,
        sourceItemId: copy.source_item_id,
        generation: grant.generation,
      };
    });
  }

  async guestEmails(caller: Caller, ids: string[]) {
    return withRead(this.sql, caller, async (tx, schema) => {
      const grant = await this.grant(tx, caller);
      if (!grant.connection) throw forbidden('a member calendar is required');
      return {
        emails: await Promise.all(
          ids.map(async (id) => {
            const record = await findLiveRecord(tx, caller.workspaceId, schema, id);
            const object = schema.objectsById.get(record.object_type_id);
            const fields =
              object?.activeFields.filter((field) => field.type === 'emails' && field.isUnique) ??
              [];
            for (const field of fields) {
              const value = record.data[field.key] as { primary?: string } | undefined;
              if (value?.primary) return value.primary;
            }
            throw new AppError(
              422,
              'person_without_email',
              'the invited record needs a primary email address',
              { recordId: id },
            );
          }),
        ),
      };
    });
  }

  async copies(caller: Caller, input: Clock & { copies: CalendarCopy[] }) {
    const id = input.copies[0]?.calendar;
    if (!id || input.copies.some((copy) => copy.calendar !== id)) {
      throw new AppError(
        422,
        'invalid_calendar_batch',
        'send copies for the observation calendar only',
      );
    }
    // A source's items are namespaced by its key, so two calendars never share one.
    if (
      input.copies.some((copy) => copy.source && !copy.sourceItemId.startsWith(`${copy.source}/`))
    )
      throw new AppError(422, 'invalid_source_item', 'prefix a source item ID with `<source>/`');
    return withWrite(this.sql, caller, async (tx, context) => {
      const { calendar, grant } = await this.lockCalendar(tx, caller, id, input.generation);
      if (input.token < Number(calendar.completed_observation)) return { accepted: 0, entries: {} };
      const [observation] = await tx`
        select closed_at from calendar_observations where calendar_id=${id} and token=${input.token} and generation=${input.generation}`;
      if (!observation) throw notFound('calendar observation');
      if (observation.closed_at) return { accepted: 0, entries: {} };
      const old = await tx<Copy[]>`
        select * from calendar_copies where calendar_id=${id} and source_item_id=any(${input.copies.map((copy) => copy.sourceItemId)}::text[])`;
      const byItem = new Map(old.map((copy) => [copy.source_item_id, copy]));
      const keys = [
        ...old.flatMap((copy) => (copy.meeting_key ? [copy.meeting_key] : [])),
        ...input.copies.flatMap((copy) => (copy.change === 'entry' ? [meetingKey(copy)] : [])),
      ];
      await lockCalendarMeetings(tx, caller.workspaceId, keys);
      const sources = await loadSources(tx, id);
      const changed = new Map<string, boolean>();
      const processed = new Set<string>();
      const writes: {
        source_item_id: string;
        source: string | null;
        meeting_key: string | null;
        provider_updated_at: string | null;
        starts_at: string | null;
        ends_at: string | null;
        state: string;
        authority: boolean;
        response: CalendarResponse | null;
        details: ReturnType<Tx['json']> | null;
      }[] = [];
      const block: string[] = [];
      const clear: string[] = [];
      const fence: string[] = [];
      for (const sent of input.copies) {
        if (processed.has(sent.sourceItemId)) continue;
        processed.add(sent.sourceItemId);
        const mode = sourceMode(sources, sent.source);
        const copy = applySourceMode(sent, mode);
        if (!copy) continue;
        const previous = byItem.get(copy.sourceItemId);
        if (previous && Number(previous.observation) >= input.token) continue;
        if (previous?.provider_updated_at && copy.updated) {
          const [older] = await tx<{ older: boolean }[]>`
            select ${copy.updated}::timestamptz < provider_updated_at as older
            from calendar_copies where calendar_id=${id} and source_item_id=${copy.sourceItemId}`;
          if (older?.older) {
            // A scan still saw the item. Keep its accepted value and fence older observations.
            fence.push(copy.sourceItemId);
            continue;
          }
        }
        const incomingKey = copy.change === 'entry' ? meetingKey(copy) : null;
        const qualifies =
          copy.change === 'entry' &&
          (grant.qualify === 'all' ||
            (await qualifiesForMember(tx, context, calendar.owner_email, copy, grant.qualify)));
        const live = copy.change === 'entry' && qualifies;
        const authority =
          copy.change === 'entry' &&
          (grant.qualify === 'all' ||
            (copy.self?.organizer === true &&
              normalizeEmail(copy.key.organizer) === calendar.owner_email));
        const authoritativeCancel =
          copy.change === 'cancel' && previous?.authority && previous.meeting_key;
        const retainsCancellation =
          previous?.state === 'cancelled' &&
          !(live && authority && incomingKey === previous.meeting_key);
        // A private restoration can block this member's time while the old
        // shared cancellation still fences the other copies of the meeting.
        const redactedRestoration =
          retainsCancellation &&
          (copy.change === 'busy_only' || (copy.change === 'entry' && !live));
        if (retainsCancellation && !redactedRestoration) {
          fence.push(copy.sourceItemId);
          if (copy.change === 'withdraw' || copy.change === 'cancel') clear.push(copy.sourceItemId);
          continue;
        }
        const state = redactedRestoration
          ? 'cancelled'
          : copy.change === 'busy_only'
            ? mode === 'busy'
              ? 'busy'
              : 'private'
            : authoritativeCancel
              ? 'cancelled'
              : copy.change !== 'entry'
                ? 'withdrawn'
                : qualifies
                  ? 'live'
                  : previous?.meeting_key && grant.qualify === 'participants'
                    ? 'unmatched'
                    : 'busy';
        const redacted = state === 'busy' || state === 'private' || redactedRestoration;
        const key = live
          ? incomingKey
          : redacted && !redactedRestoration
            ? null
            : (previous?.meeting_key ?? null);
        const details =
          live && copy.change === 'entry'
            ? {
                entry: copy.entry,
                installation: grant.installation,
                provider: grant.provider,
                updated: copy.updated ?? null,
              }
            : null;
        const timed =
          copy.change === 'entry' ? copy.entry : copy.change === 'busy_only' ? copy : null;
        if (copy.change === 'entry') validateCalendarEntry(copy.entry);
        if (timed && Date.parse(timed.startsAt) > Date.parse(timed.endsAt)) {
          throw new AppError(422, 'invalid_range', 'endsAt must be at or after startsAt');
        }
        const blocks =
          timed?.showAs === 'busy' &&
          (redacted || state === 'unmatched') &&
          Date.parse(timed.startsAt) < Date.parse(timed.endsAt);
        writes.push({
          source_item_id: copy.sourceItemId,
          source: copy.source ?? null,
          meeting_key: key,
          provider_updated_at: copy.updated ?? null,
          starts_at: timed?.startsAt ?? null,
          ends_at: timed?.endsAt ?? null,
          state,
          authority: Boolean(redactedRestoration || authoritativeCancel || (live && authority)),
          response: live && copy.change === 'entry' ? (copy.self?.response ?? null) : null,
          details: details ? tx.json(jsonValue(details)) : null,
        });
        (blocks ? block : clear).push(copy.sourceItemId);
        if (previous?.meeting_key)
          changed.set(previous.meeting_key, redacted || !!changed.get(previous.meeting_key));
        if (key && !changed.has(key)) changed.set(key, false);
      }
      // A stale provider version still saw the item. Advance only its observation fence.
      if (fence.length)
        await tx`update calendar_copies set observation=${input.token}
          where calendar_id=${id} and source_item_id=any(${fence}::text[])`;
      // Store a provider page in batches, including calendars with long stretches of solo time.
      if (writes.length) {
        const [clock] = await tx<[{ now: Date }]>`select clock_timestamp() as now`;
        await tx`insert into calendar_copies ${tx(
          writes.map((row) => ({
            ...row,
            workspace_id: context.workspaceId,
            calendar_id: id,
            observation: input.token,
            seen_at: clock.now,
          })),
        )}
        on conflict (calendar_id,source_item_id) do update set source=excluded.source,meeting_key=excluded.meeting_key,
          observation=excluded.observation,provider_updated_at=coalesce(excluded.provider_updated_at,calendar_copies.provider_updated_at),
          seen_at=excluded.seen_at,starts_at=excluded.starts_at,ends_at=excluded.ends_at,state=excluded.state,
          authority=excluded.authority,response=excluded.response,details=excluded.details`;
      }
      if (clear.length)
        await tx`delete from calendar_busy where calendar_id=${id} and source_item_id=any(${clear}::text[])`;
      if (block.length)
        await tx`insert into calendar_busy (workspace_id,calendar_id,source_item_id,starts_at,ends_at)
          select workspace_id,calendar_id,source_item_id,starts_at,ends_at from calendar_copies
          where calendar_id=${id} and source_item_id=any(${block}::text[])
          on conflict (calendar_id,source_item_id) do update
            set starts_at=excluded.starts_at,ends_at=excluded.ends_at`;
      for (const [key, privateChange] of changed)
        await projectMeeting(tx, context, key, privateChange);
      const entryRows = await tx<{ source_item_id: string; record_id: string }[]>`
        select p.source_item_id,m.record_id from calendar_copies p
        join calendar_meetings m on m.workspace_id=p.workspace_id and m.key=p.meeting_key
        where p.calendar_id=${id} and p.source_item_id=any(${[...processed]}::text[]) and p.state='live'
          and m.record_id is not null and not m.private and not m.suppressed`;
      return {
        accepted: writes.length,
        entries: Object.fromEntries(
          entryRows.map((entry) => [entry.source_item_id, entry.record_id]),
        ),
      };
    });
  }

  async synced(caller: Caller, id: string, input: Clock) {
    return withWrite(this.sql, caller, async (tx, context) => {
      const { calendar } = await this.lockCalendar(tx, caller, id, input.generation);
      if (input.token <= Number(calendar.completed_observation)) return { completed: false };
      const [observation] = await tx<
        { covered_from: Date | null; covered_to: Date | null; closed_at: Date | null }[]
      >`
        select covered_from,covered_to,closed_at from calendar_observations
        where calendar_id=${id} and generation=${input.generation} and token=${input.token}`;
      if (!observation) throw notFound('calendar observation');
      if (observation.closed_at) return { completed: false };
      const from = observation.covered_from;
      const to = observation.covered_to;
      if (from && to) {
        await withdrawCopies(
          tx,
          context,
          id,
          input.token,
          tx`observation<${input.token} and starts_at<${to} and ends_at>${from} and ${chosenSource(tx, id)}`,
        );
      }
      await tx`update calendar_observations set closed_at=clock_timestamp() where calendar_id=${id} and token=${input.token}`;
      await tx`delete from calendar_observations where calendar_id=${id} and token<${input.token}`;
      await tx`update calendars set synced_at=clock_timestamp(),completed_observation=${input.token},
        state=case when ${from}::timestamptz is null and state='syncing' then state else 'active' end,
        covered_from=coalesce(${from},covered_from),covered_to=coalesce(${to},covered_to)
        where id=${id}`;
      return { completed: true };
    });
  }
}
