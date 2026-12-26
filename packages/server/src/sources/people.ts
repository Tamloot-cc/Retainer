import { randomUUID } from 'node:crypto';
import type { Tx } from '../db/tx.js';
import type { StoredBindingPlan } from '../extension-runtime/bindings.js';
import { resolveSourceParticipants } from '../memory/events.js';
import { normalizePhone, phoneTail, samePhone } from '../records/derive.js';
import type { WriteContext } from '../records/write.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import type { SourceEventInput } from './contract.js';
import type { SourcePolicy } from './policy.js';

/** Someone who took part, with every address and number the provider has for them. */
export type SourceContact = {
  /** Lowercased, primary first. */
  emails: string[];
  /** Normalized, primary first. */
  phones: string[];
  name?: string;
  contacted: boolean;
};

type Participants = SourceEventInput['event']['participants'];
type Destination = NonNullable<StoredBindingPlan['destinations'][string]>;

/**
 * One contact per person: entries that share an address are the same one, and
 * so are entries known only by the same number. The result doesn't depend on
 * the order the provider lists them in.
 */
export function sourceContacts(participants: Participants): SourceContact[] {
  const contacts = participants
    .map<SourceContact>((p) => ({
      emails: [...new Set([...(p.email ? [p.email] : []), ...(p.otherEmails ?? [])])],
      phones: [...new Set((p.phones ?? []).map((phone) => normalizePhone(phone)))],
      ...(p.name ? { name: p.name } : {}),
      contacted: p.contacted,
    }))
    .map((contact) => ({ contact, key: JSON.stringify(contact) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const people: SourceContact[] = [];
  for (const { contact } of contacts) {
    const same = people.filter((person) => sameContact(person, contact));
    const [first] = same;
    if (!first) {
      people.push(contact);
      continue;
    }
    for (const other of [...same.slice(1), contact]) {
      first.emails = [...new Set([...first.emails, ...other.emails])];
      first.phones = [...new Set([...first.phones, ...other.phones])];
      first.contacted ||= other.contacted;
      if (!first.name && other.name) first.name = other.name;
      if (other !== contact) people.splice(people.indexOf(other), 1);
    }
  }
  return people.sort((a, b) => contactHandle(a).localeCompare(contactHandle(b)));
}

/** People can share a number, so it only joins entries with no address. */
function sameContact(a: SourceContact, b: SourceContact): boolean {
  if (a.emails.length || b.emails.length) return a.emails.some((email) => b.emails.includes(email));
  return a.phones.some((phone) => b.phones.some((other) => samePhone(phone, other)));
}

export const contactHandle = (contact: SourceContact) =>
  contact.emails[0] ?? contact.phones[0] ?? '';

/** Known by one email alone, which is all a receipt from before phone matching could hold. */
export const isPlainContact = (contact: SourceContact) =>
  contact.emails.length === 1 && !contact.phones.length;

/** The participants as digested before contacts were grouped: one per email. */
export function participantsByEmail(participants: Participants) {
  return [
    ...new Map(
      participants.flatMap(({ email, otherEmails, name, contacted }) =>
        [...(email ? [email] : []), ...(otherEmails ?? [])].map((address) => [
          address,
          { email: address, ...(name !== undefined ? { name } : {}), contacted },
        ]),
      ),
    ).values(),
  ].sort((a, b) => a.email.localeCompare(b.email));
}

/**
 * The field people's numbers are matched in: the approved one, or, while that
 * choice is still waiting, the only phone field there is. Never a guess
 * between several, since one may hold someone else's number.
 */
export function phoneMatchField(
  object: CompiledObject,
  destination: Destination | null | undefined,
): FieldState | undefined {
  if (destination && Object.hasOwn(destination.fields, 'phones')) {
    const chosen = destination.fields.phones;
    return chosen ? object.activeFields.find((f) => f.universalId === chosen.id) : undefined;
  }
  const phones = object.activeFields.filter((f) => f.type === 'phones');
  return phones.length === 1 ? phones[0] : undefined;
}

/**
 * The records holding one of these numbers, however either side wrote it.
 * `found` is also true when only a deleted or private record holds it, so
 * nobody recreates that person.
 */
export async function matchPhones(
  tx: Tx,
  workspaceId: string,
  object: CompiledObject,
  field: FieldState | undefined,
  phones: readonly string[],
): Promise<{ live: string[]; found: boolean }> {
  const tails = [...new Set(phones.flatMap((phone) => phoneTail(phone) ?? []))];
  if (!field?.id || !object.id || !tails.length) return { live: [], found: false };
  const rows = await tx<{ value: string; record_id: string | null }[]>`
    select distinct i.value, canonical.id as record_id
    from record_identifiers i
    join records r on r.id = i.record_id and r.workspace_id = i.workspace_id
    left join records canonical on canonical.id = coalesce(r.merged_into_id, r.id)
      and canonical.workspace_id = i.workspace_id and canonical.object_type_id = ${object.id}
      and canonical.deleted_at is null and canonical.merged_into_id is null
      and canonical.private_to_user is null
    where i.workspace_id = ${workspaceId} and i.field_id = ${field.id} and i.kind = 'phone'
      and right(i.value, 7) = any(${tails}::text[]) and r.object_type_id = ${object.id}`;
  const same = rows.filter((row) => phones.some((phone) => samePhone(phone, row.value)));
  return {
    live: [...new Set(same.flatMap((row) => row.record_id ?? []))],
    found: same.length > 0,
  };
}

export type ContactMatch = {
  contact: SourceContact;
  handle: string;
  recordId?: string;
  /** Nobody holds their details, so they may be created. */
  free: boolean;
};

/** Finds each contact's person: by email first, then by phone. Creates nobody. */
export async function matchContacts(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  policy: SourcePolicy,
  contacts: readonly SourceContact[],
): Promise<ContactMatch[]> {
  const declaration = policy.plan.declarations.find((entry) => entry.key === policy.people);
  const binding = declaration && policy.plan.destinations[declaration.key];
  const object = binding && schema.objectsByUniversalId.get(binding.objects[0] ?? '');
  const field = object?.activeFields.find(
    (f) => f.universalId === binding?.fields[declaration?.match ?? '']?.id,
  );
  if (!object?.id || !field?.id)
    return contacts.map((contact) => ({ contact, handle: contactHandle(contact), free: false }));
  const matched: ContactMatch[] = [];
  for (const contact of contacts) {
    const rows = contact.emails.length
      ? await tx<{ value: string; record_id: string | null }[]>`
        select distinct i.value, canonical.id as record_id
        from record_identifiers i
        join records r on r.id = i.record_id and r.workspace_id = i.workspace_id
        left join records canonical on canonical.id = coalesce(r.merged_into_id, r.id)
          and canonical.workspace_id = i.workspace_id and canonical.object_type_id = ${object.id}
          and canonical.deleted_at is null and canonical.merged_into_id is null
          and canonical.private_to_user is null
        where i.workspace_id = ${workspaceId} and i.field_id = ${field.id}
          and i.kind = 'email' and i.value = any(${contact.emails}::text[])
          and r.object_type_id = ${object.id}`
      : [];
    // The primary email decides first when two addresses belong to different people.
    const byEmail = contact.emails.flatMap((email) => {
      const live = rows.filter((row) => row.value === email && row.record_id);
      return live.length === 1 && live[0]?.record_id
        ? [{ handle: email, recordId: live[0].record_id }]
        : [];
    })[0];
    if (byEmail) {
      matched.push({ contact, ...byEmail, free: false });
      continue;
    }
    const phones = rows.length
      ? { live: [], found: true }
      : await matchPhones(
          tx,
          workspaceId,
          object,
          phoneMatchField(object, binding),
          contact.phones,
        );
    const [only, ...others] = phones.live;
    matched.push({
      contact,
      handle: contactHandle(contact),
      ...(only && !others.length ? { recordId: only } : {}),
      // An email of their own still tells apart people who share a number.
      free: !rows.length && (!phones.found || (others.length > 0 && contact.emails.length > 0)),
    });
  }
  return matched;
}

/** Replaces who an item waits for. */
export async function awaitPeople(
  tx: Tx,
  scope: { workspaceId: string; installationId: string; accountId: string },
  itemId: string,
  contacts: readonly SourceContact[],
) {
  await tx`delete from source_awaited_people where item_id = ${itemId}`;
  for (const contact of contacts)
    await tx`
      insert into source_awaited_people
        (workspace_id, installation_id, account_id, item_id, handle, emails, phones)
      values (${scope.workspaceId}, ${scope.installationId}, ${scope.accountId}, ${itemId},
        ${contactHandle(contact)}, ${contact.emails}::text[], ${contact.phones}::text[])
      on conflict do nothing`;
}

type AwaitedRow = { item_id: string; handle: string; emails: string[]; phones: string[] };
const awaitedContact = ({ emails, phones }: AwaitedRow): SourceContact => ({
  emails,
  phones,
  contacted: false,
});

/**
 * Up to 25 items with an awaited person who would match now, by the importer's
 * own rules. `people` changes when someone else in the item becomes known. The
 * order is random, so items that keep failing can't hold back the rest.
 */
export async function awaitedItems(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  policy: SourcePolicy,
  installationId: string,
  accountId: string,
): Promise<{ sourceItemId: string; people: string[] }[]> {
  // A cheap overlap first; the matching rules then decide.
  const rows = await tx<AwaitedRow[]>`
    select w.item_id, w.handle, w.emails, w.phones from source_awaited_people w
    where w.workspace_id = ${workspaceId} and w.installation_id = ${installationId}
      and w.account_id = ${accountId} and (w.item_id, w.handle) in (
        select a.item_id, a.handle from source_awaited_people a cross join unnest(a.emails) e(value)
        join record_identifiers i on i.workspace_id = a.workspace_id and i.kind = 'email'
          and i.value = e.value
        where a.workspace_id = ${workspaceId}
        union
        select a.item_id, a.handle from source_awaited_people a cross join unnest(a.phones) p(value)
        join record_identifiers i on i.workspace_id = a.workspace_id and i.kind = 'phone'
          and right(i.value, 7) = right(p.value, 7)
        where a.workspace_id = ${workspaceId})
    order by md5(w.item_id::text || ${randomUUID()}), w.item_id, w.handle`;
  const items = new Map<string, string[]>();
  // The same person is often in many items.
  const found = new Map<string, string | undefined>();
  for (const row of rows) {
    if (items.size === 25 && !items.has(row.item_id)) break;
    const key = JSON.stringify([row.emails, row.phones]);
    if (!found.has(key)) {
      const [match] = await matchContacts(tx, workspaceId, schema, policy, [awaitedContact(row)]);
      found.set(key, match?.recordId);
    }
    const recordId = found.get(key);
    if (recordId) items.set(row.item_id, [...(items.get(row.item_id) ?? []), recordId]);
  }
  return [...items].map(([sourceItemId, people]) => ({ sourceItemId, people }));
}

/** Links an already imported event to the people it waited for, where they are now known. */
export async function linkAwaited(
  tx: Tx,
  context: WriteContext,
  policy: SourcePolicy,
  itemId: string,
) {
  const rows = await tx<AwaitedRow[]>`
    select item_id, handle, emails, phones from source_awaited_people
    where item_id = ${itemId} order by handle for update`;
  if (!rows.length) return;
  const [event] = await tx<{ event_id: string }[]>`
    select r.event_id from source_revisions r join records e on e.id = r.event_id
    where r.item_id = ${itemId} and r.is_current and e.deleted_at is null`;
  if (!event) return;
  const matches = await matchContacts(
    tx,
    context.workspaceId,
    context.schema,
    policy,
    rows.map(awaitedContact),
  );
  const known = new Map(
    matches.flatMap(({ recordId }, index) => {
      const handle = rows[index]?.handle;
      return recordId && handle ? [[handle, recordId] as const] : [];
    }),
  );
  if (!known.size) return;
  await resolveSourceParticipants(tx, context, event.event_id, known);
  await tx`delete from source_awaited_people
    where item_id = ${itemId} and handle = any(${[...known.keys()]}::text[])`;
}
