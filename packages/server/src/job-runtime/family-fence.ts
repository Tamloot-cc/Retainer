import {
  GOOGLE_CALENDAR_REGISTRATION_ID,
  type JobFence,
  normalizeEmail,
  RESEND_INBOX_REGISTRATION_ID,
} from '@retainer/shared';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { type FieldState, relationTargetIds } from '../schema/types.js';
import type { JobAction, JobLease } from './types.js';

export const fenceRefusal = (rule: string) => new AppError(403, 'job_family_fence', rule);
const missingReplyTarget = () =>
  fenceRefusal(
    'use a live email from this account in a family conversation or this assignment’s own thread',
  );

export type FamilyScope = {
  family: string[];
  types: string[];
  records: string[];
  emails: string[];
  outsideEmails: string[];
  /** Readable and replyable, never additional CRM write targets. */
  mail: Map<string, string[]>;
  calendarBookings: string[];
};

type ScopeRow = { focus: string | null; fence: JobFence | null };

/** Resolve the focus's named relations once, without following a second hop.
 * This runs in the trusted broker before the transaction's CRM policy is set.
 */
export async function familyScope(tx: Tx, lease: JobLease): Promise<FamilyScope | null> {
  const [job] = await tx<ScopeRow[]>`
    select r.focus_at_claim as focus,j.authority->'fence' as fence
    from jobs j join job_runs r on r.job_id=j.id and r.workspace_id=j.workspace_id
    where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId} and r.id=${lease.runId}`;
  if (!job?.fence) return null;
  return resolveFamilyScope(tx, lease.workspaceId, job.focus, job.fence, lease.jobId);
}

export async function resolveFamilyScope(
  tx: Tx,
  workspaceId: string,
  focusId: string | null,
  fence: JobFence,
  jobId?: string,
): Promise<FamilyScope> {
  const [focus] = await tx<{ id: string; object_type_id: string }[]>`
    select id,object_type_id from records where workspace_id=${workspaceId}
      and id=${focusId}::uuid and deleted_at is null and merged_into_id is null`;
  if (!focus) throw fenceRefusal('the fenced job needs a live focus record');
  const schema = await getSchema(tx, workspaceId);
  const object = schema.objectsById.get(focus.object_type_id);
  if (!object) throw fenceRefusal('the focus object is unavailable');

  const outgoing: string[] = [];
  const incoming: string[] = [];
  const familyTypes = new Set([object.id]);
  for (const key of fence.family) {
    const field = object.activeFields.find((entry) => entry.key === key);
    if (field?.type !== 'relation' || !field.id)
      throw fenceRefusal('a declared family field is not a live relation on the focus object');
    const target = schema.objectsByUniversalId.get(field.settings.targetObjectId ?? '');
    if (!target) throw fenceRefusal('the family relation target is unavailable');
    familyTypes.add(target.id);
    if (!field.settings.isInverse) outgoing.push(field.id);
    else {
      const forward = target.activeFields.find(
        (candidate) => candidate.settings.inverseFieldId === field.universalId,
      );
      if (!forward?.id) throw fenceRefusal('the inverse family relation is unavailable');
      incoming.push(forward.id);
    }
  }

  const members = await tx<{ id: string; object_type_id: string }[]>`
    select id,object_type_id from records
    where workspace_id=${workspaceId} and deleted_at is null and merged_into_id is null
      and object_type_id=any(${schema.visibleObjectIds}::uuid[])
      and id in (
        select ${focus.id}::uuid
        union select target_record_id from record_links
          where workspace_id=${workspaceId} and source_record_id=${focus.id}
            and field_id=any(${outgoing}::uuid[])
        union select source_record_id from record_links
          where workspace_id=${workspaceId} and target_record_id=${focus.id}
            and field_id=any(${incoming}::uuid[])
      )`;
  const family = members.map((row) => row.id);
  const types = [...familyTypes];
  // A record attached to two families is outside the scope, including events
  // whose other participant or subject is a member of a different family.
  const related = await tx<{ id: string }[]>`
    with attachments as (
      select l.source_record_id as id from record_links l join fields f on f.id=l.field_id
        where l.workspace_id=${workspaceId} and l.target_record_id=any(${family}::uuid[]) and f.status='active'
      union select event_id from event_links
        where workspace_id=${workspaceId} and record_id=any(${family}::uuid[])
    )
    select r.id from attachments a join records r on r.id=a.id
    where r.workspace_id=${workspaceId} and r.deleted_at is null and r.merged_into_id is null
      and r.object_type_id=any(${schema.visibleObjectIds}::uuid[])
      and not (r.object_type_id=any(${types}::uuid[]))
      and not exists (
        select 1 from record_links l join records other on other.id=l.target_record_id
          join fields f on f.id=l.field_id and f.status='active'
        where l.source_record_id=r.id and other.deleted_at is null
          and other.object_type_id=any(${types}::uuid[]) and not (other.id=any(${family}::uuid[]))
      )
      and not exists (
        select 1 from event_links l join records other on other.id=l.record_id
        where l.event_id=r.id and other.deleted_at is null
          and other.object_type_id=any(${types}::uuid[]) and not (other.id=any(${family}::uuid[]))
      )`;
  const emails = await tx<{ value: string }[]>`
    select distinct i.value from record_identifiers i join fields f on f.id=i.field_id
      where i.workspace_id=${workspaceId} and i.record_id=any(${family}::uuid[]) and i.kind='email' and f.status='active'`;
  const outsideEmails = fence.outsideContacts?.map(({ email }) => email) ?? [];
  const relatedIds = related.map(({ id }) => id);
  const threads =
    relatedIds.length || (jobId && outsideEmails.length)
      ? await outsideThreadEvents(tx, workspaceId, jobId, relatedIds, outsideEmails, family, types)
      : [];
  // A participant link (including the contact's own Person record) must
  // never make another assignment's outside thread part of this family.
  const reserved = new Set(threads.map(({ id }) => id));
  // A job may write its own appointment records. Only a staff assertion or
  // a reception conversation that actually created this calendar entry can
  // establish the reference. A job-authored ID grants no calendar access.
  const appointments = relatedIds.filter((id) => !reserved.has(id));
  const bookings =
    fence.calendarEntryField && appointments.length
      ? await tx<{ id: string }[]>`
      with trusted as (
        select a.record_id, a.value #>> '{}' as entry
        from field_assertions a
        join fields f on f.id=a.field_id and f.status='active' and f.type='text'
        join records r on r.id=a.record_id and r.object_type_id=f.object_type_id
          and r.deleted_at is null and r.merged_into_id is null
        where a.workspace_id=${workspaceId} and a.field_id=${fence.calendarEntryField}
          and a.status='active' and a.private_to_user is null and (
            a.actor->>'type'='user'
            or (a.actor->>'type'='agent' and exists (
              select 1 from customer_conversations c
              join voice_agent_versions v on v.id=c.version_id and v.workspace_id=c.workspace_id
              join customer_action_calls call on call.conversation_id=c.id and call.workspace_id=c.workspace_id
              cross join lateral jsonb_array_elements(v.definition->'actions') as action
              where c.workspace_id=a.workspace_id and c.preview_by is null
                and a.actor->>'id'=c.agent_id::text
                and a.actor->>'via'='voice_agent:' || c.version_id::text || ':' || c.id::text
                and action->>'name'=call.name and action->>'kind'='tool'
                and action->>'tool'='google_calendar_create_event'
                and v.contracts->'tools'->call.name->>'registrationId'=${GOOGLE_CALENDAR_REGISTRATION_ID}
                and call.result->>'outcome'='done'
                and call.result->'output'->>'entry'=(a.value #>> '{}')
            ))
          )
      )
      select distinct e.record_id as id from calendar_entries e
      join trusted t on t.entry=e.record_id::text
      join records r on r.id=e.record_id and r.deleted_at is null and r.merged_into_id is null
      where e.workspace_id=${workspaceId} and t.record_id=any(${appointments}::uuid[])
        and not exists (select 1 from trusted outside where outside.entry=t.entry
          and not (outside.record_id=any(${appointments}::uuid[])))
        and not exists (select 1 from event_links l where l.event_id=e.record_id
          and (l.link='participant' and l.role is distinct from 'organizer' or l.link='about'))
      `
      : [];
  return {
    family,
    types,
    records: [...family, ...appointments],
    outsideEmails,
    mail: new Map(
      threads.flatMap(({ id, recipients }) => (recipients ? [[id, recipients] as const] : [])),
    ),
    emails: emails.map((row) => row.value),
    calendarBookings: bookings.map(({ id }) => id),
  };
}

/**
 * Only a new send can open this exception. Gmail supplies a thread ID on
 * the sending connection. Resend supplies a message ID, which its inbox
 * lists as <thread>:<message> even before the sent message is imported.
 * Never follow a merged CRM conversation, a reply claim or a contact ID.
 */
async function outsideThreadEvents(
  tx: Tx,
  workspaceId: string,
  jobId: string | undefined,
  related: string[],
  approved: string[],
  family: string[],
  types: string[],
) {
  return tx<{ id: string; recipients: string[] | null }[]>`
    with starts as (
      select id,job_id,operation,account_binding,provider_message_id,provider_thread_id,
        request->'outsideEmails' as recipients
      from job_actions where workspace_id=${workspaceId}
        and operation in ('gmail_send_email','inbox_send_email')
        and dispatch_state='submitted' and status <> 'failed' and request ? 'outsideEmails'
    ), messages as (
      select d.message_id as id,a.id as start_id,a.job_id,a.recipients
      from starts a join gmail_deliveries d on d.workspace_id=${workspaceId}
        and d.connection_id=(a.account_binding->>'connectionId')::uuid
        and d.provider_thread_id=a.provider_thread_id
      where a.operation='gmail_send_email'
      union all
      select r.event_id,a.id,a.job_id,a.recipients
      from starts a join source_bindings b on b.workspace_id=${workspaceId}
        and b.installation_id=(a.account_binding->>'installationId')::uuid and b.connection_id is null
      join source_items sent on sent.workspace_id=b.workspace_id and sent.account_id=b.account_id
        and sent.external_id=sent.thread_id || ':' || a.provider_message_id
      join source_items i on i.workspace_id=b.workspace_id and i.account_id=b.account_id
        and i.thread_id=sent.thread_id and i.state='live'
      join source_revisions r on r.workspace_id=i.workspace_id and r.item_id=i.id and r.is_current
      where a.operation='inbox_send_email'
    )
    select m.id, case when count(distinct m.start_id)=1 and bool_and(m.job_id=${jobId ?? null}::uuid
      and m.recipients <@ ${tx.json(approved)}::jsonb
      and not exists (
        select 1 from event_links l join records other on other.id=l.record_id
        where l.event_id=m.id and other.deleted_at is null
          and other.object_type_id=any(${types}::uuid[]) and not (other.id=any(${family}::uuid[]))
          -- Gmail carries prior participants onto the latest event without a handle.
          -- Only a link from this very send's provider thread can identify them.
          and not (l.link='participant' and (m.recipients ? coalesce(l.handle,'') or
            (l.handle is null and exists (
              select 1 from messages prior join event_links participant on participant.event_id=prior.id
              where prior.start_id=m.start_id and participant.record_id=l.record_id
                and participant.link='participant' and m.recipients ? participant.handle
            ))))
      )) then jsonb_agg(m.recipients)->0 end as recipients
    from messages m join records r on r.id=m.id and r.workspace_id=${workspaceId} and r.deleted_at is null
    where m.job_id=${jobId ?? null}::uuid or m.id=any(${related}::uuid[])
    group by m.id`;
}

export const familyCanRead = (scope: FamilyScope, id: string) =>
  scope.records.includes(id) || scope.mail.has(id);

export function requireReplyEvent(scope: FamilyScope, id: string, outside?: string[]) {
  if (!familyCanRead(scope, id))
    throw fenceRefusal(
      'reply to a family conversation or a thread this assignment started with an approved contact',
    );
  if (outside?.some((address) => !scope.mail.get(id)?.includes(address)))
    throw fenceRefusal(
      'start a new email to include an outside contact who was not on the original send',
    );
}

function requireFamilySource(scope: FamilyScope, source: string) {
  if (!familyCanRead(scope, source))
    throw fenceRefusal('cite an event in the family or this assignment’s own outside email thread');
}

/** A CRM writer can change a relation while a job waits for a record lock.
 * Lock the cited source first, then the family relation owners and the
 * destinations, and resolve the scope again before installing its policies.
 */
export async function lockFamilyWriteScope(
  tx: Tx,
  lease: JobLease,
  targets: readonly string[],
  source?: string,
): Promise<FamilyScope | null> {
  const before = await familyScope(tx, lease);
  if (!before) return null;
  for (const id of targets) requireFamilyRecord(before, id);
  if (source) {
    requireFamilySource(before, source);
    await tx`select id from records where workspace_id=${lease.workspaceId} and id=${source}
      for no key update`;
  }
  const ids = [...before.family, ...targets];
  await tx`select id from records where workspace_id=${lease.workspaceId} and id=any(${ids}::uuid[])
    order by id for no key update`;
  const scope = await familyScope(tx, lease);
  if (!scope || scope.family.some((member) => !before.family.includes(member)))
    throw fenceRefusal('the family changed while the write was waiting');
  for (const id of targets) requireFamilyRecord(scope, id);
  if (source) requireFamilySource(scope, source);
  return scope;
}

/** For reads only: also admits this assignment's outside mail. */
export function restrictFamilyReads(tx: Tx, scope: FamilyScope) {
  return restrictFamily(tx, { ...scope, records: [...scope.records, ...scope.mail.keys()] });
}

export async function restrictFamily(tx: Tx, scope: FamilyScope, source?: string) {
  // Allow the cited event through RLS for lockSource without making it a write or relation target.
  const ids = source && scope.mail.has(source) ? [...scope.records, source] : scope.records;
  await tx`select set_config('app.job_fence_ids', ${ids.join(',')}, true),
    set_config('app.job_fence_active', '1', true)`;
}

/**
 * Runs a check that must see the whole workspace, such as whether a time is
 * taken. Its answer may not carry anything about a record outside the family.
 */
export async function beyondFamily<T>(tx: Tx, scope: FamilyScope | null, check: () => Promise<T>) {
  if (!scope) return check();
  await tx`select set_config('app.job_fence_active', '', true)`;
  const answer = await check();
  await restrictFamily(tx, scope);
  return answer;
}

export function requireFamilyRecord(scope: FamilyScope, id: string, member = false) {
  if (!(member ? scope.family : scope.records).includes(id))
    throw fenceRefusal(
      member ? 'the recipient must be a family member' : 'the record must belong to the family',
    );
}

export function requireFamilyCalendar(scope: FamilyScope, entry: string) {
  if (!scope.calendarBookings.includes(entry)) requireFamilyRecord(scope, entry);
}

/** Normalized addresses not on a family record, or null when none are given or one is malformed. */
function nonFamilyEmails(scope: FamilyScope, addresses: readonly string[]) {
  if (!addresses.length || addresses.some((address) => !z.email().safeParse(address).success))
    return null;
  return addresses.map(normalizeEmail).filter((email) => !scope.emails.includes(email));
}

export function requireFamilyEmails(scope: FamilyScope, addresses: readonly string[]) {
  if (nonFamilyEmails(scope, addresses)?.length !== 0)
    throw fenceRefusal('every recipient must have an email address on a family record');
}

// Calendar guests deliberately use requireFamilyEmails instead.
function emailRecipients(scope: FamilyScope, addresses: readonly string[]) {
  const outside = nonFamilyEmails(scope, addresses);
  if (!outside || outside.some((email) => !scope.outsideEmails.includes(email)))
    throw fenceRefusal(
      'use a family email address or an exact address in grantCeiling.fence.outsideContacts for every To, Cc and reply destination',
    );
  return outside.length ? outside : undefined;
}

/** Ownership edges and contact fields are fixed on existing records. New
 * non-family records must name a family member in an owning relation. */
export function checkFamilyWrite(
  scope: FamilyScope,
  schema: CompiledSchema,
  type: string,
  id: string | undefined,
  writes: Map<FieldState, unknown>,
) {
  if (id) requireFamilyRecord(scope, id);
  else if (scope.types.includes(type)) throw fenceRefusal('a job cannot create a family member');
  let attached = false;
  for (const [field, value] of writes) {
    if (field.type === 'emails' || field.type === 'phones')
      throw fenceRefusal('contact details cannot be changed by a fenced job');
    if (field.type !== 'relation') continue;
    const familyLink = relationTargetIds(field.settings).some((target) => {
      const type = schema.objectsByUniversalId.get(target)?.id;
      return type !== undefined && scope.types.includes(type);
    });
    if (id && familyLink)
      throw fenceRefusal('family relations and record ownership cannot be changed');
    for (const target of [value].flat()) {
      if (target === null) continue;
      if (typeof target !== 'string') throw fenceRefusal('a relation must name a visible record');
      requireFamilyRecord(scope, target);
      if (scope.family.includes(target)) attached = true;
    }
  }
  if (!id && !attached) throw fenceRefusal('a new record must link to a family member');
}

/** Fenced extension tools are deliberately limited to the first-party
 * adapters whose destinations the broker can resolve. */
export async function checkFamilyTool(
  tx: Tx,
  lease: JobLease,
  action: Pick<JobAction, 'operation' | 'account_binding' | 'resolved_input'>,
) {
  const scope = await familyScope(tx, lease);
  if (!scope) return;
  const account = action.account_binding;
  const input = action.resolved_input as Record<string, unknown>;
  if (!account || !input || typeof input !== 'object')
    throw fenceRefusal('this tool has no family fence rule');

  if (account.provider === 'gmail' && action.operation === 'gmail_send_email') {
    const envelope = z
      .object({
        to: z.array(z.email()),
        cc: z.array(z.email()),
        reply: z
          .object({
            messageId: z.string(),
            threadId: z.string(),
          })
          .nullable(),
      })
      .parse(input);
    const outside = emailRecipients(scope, [...envelope.to, ...envelope.cc]);
    if (!envelope.reply) return outside;
    const [target] = await tx<{ id: string }[]>`select message_id as id from gmail_deliveries
        where workspace_id=${lease.workspaceId} and connection_id=${account.connectionId}
          and provider_message_id=${envelope.reply.messageId} and provider_thread_id=${envelope.reply.threadId}`;
    if (!target) throw missingReplyTarget();
    requireReplyEvent(scope, target.id, outside);
    return;
  }

  if (account.registrationId === RESEND_INBOX_REGISTRATION_ID) {
    if (action.operation === 'inbox_send_email') {
      const { to } = z.object({ to: z.email() }).parse(input);
      return emailRecipients(scope, [to]);
    }
    if (action.operation === 'inbox_reply') {
      const { replyReference } = z.object({ replyReference: z.uuid() }).parse(input);
      const [target] = await tx<{ id: string; body: string }[]>`
        select b.event_id as id,b.body from source_items i
          join source_bindings s on s.workspace_id=i.workspace_id and s.account_id=i.account_id
          join source_revisions r on r.item_id=i.id and r.is_current
          join event_bodies b on b.event_id=r.event_id
        where i.workspace_id=${lease.workspaceId} and i.id=${replyReference} and i.state='live'
          and s.installation_id=${account.installationId} and s.connection_id is null`;
      if (!target) throw missingReplyTarget();
      // The inbox importer writes the metadata header above the email body.
      const line = target.body
        .split('\n\n', 1)[0]
        ?.split('\n')
        .find((entry) => entry.startsWith('Reply goes to: '));
      const addresses =
        line
          ?.slice('Reply goes to: '.length)
          .replace(/"(?:\\.|[^"\\])*"(?=\s*<)/g, '')
          .split(',')
          .map((address) => {
            const raw = address.trim();
            return /^[^<>]*<([^<>]+)>$/.exec(raw)?.[1]?.trim() ?? raw;
          }) ?? [];
      requireReplyEvent(scope, target.id, emailRecipients(scope, addresses));
      return;
    }
  }

  if (account.registrationId === GOOGLE_CALENDAR_REGISTRATION_ID) {
    const guest = z.union([
      z.strictObject({ person: z.uuid() }),
      z.strictObject({ email: z.email() }),
    ]);
    const guests = z
      .object({
        entry: z.uuid().optional(),
        guests: z.array(guest).optional(),
        addGuests: z.array(guest).optional(),
        removeGuests: z.array(guest).optional(),
      })
      .parse(input);
    const checkGuests = (items: z.infer<typeof guest>[]) => {
      for (const item of items) {
        if ('person' in item) requireFamilyRecord(scope, item.person, true);
        else requireFamilyEmails(scope, [item.email]);
      }
    };
    if (action.operation === 'google_calendar_create_event') {
      if (!guests.guests?.length) throw fenceRefusal('a family booking needs a family guest');
      checkGuests(guests.guests);
      return;
    }
    if (action.operation === 'google_calendar_update_event') {
      if (!guests.entry) throw fenceRefusal('the booking must belong to the family');
      requireFamilyCalendar(scope, guests.entry);
      const [entry] = await tx`select 1 from calendar_entries where record_id=${guests.entry}`;
      if (!entry) throw fenceRefusal('the booking must belong to the family');
      const attendees = await tx<
        { handle: string | null }[]
      >`select handle from event_links where event_id=${guests.entry} and link='participant' and role is distinct from 'organizer'`;
      if (attendees.some(({ handle }) => !handle || !scope.emails.includes(handle)))
        throw fenceRefusal('every booking guest must be a family recipient');
      checkGuests([...(guests.addGuests ?? []), ...(guests.removeGuests ?? [])]);
      return;
    }
  }
  throw fenceRefusal('this tool has no family fence rule');
}
