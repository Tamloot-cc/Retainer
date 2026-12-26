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
function phoneMatchField(object: CompiledObject, destination: Destination): FieldState | undefined {
  if (Object.hasOwn(destination.fields, 'phones')) {
    const chosen = destination.fields.phones;
    return chosen ? object.activeFields.find((f) => f.universalId === chosen.id) : undefined;
  }
  const phones = object.activeFields.filter((f) => f.type === 'phones');
  return phones.length === 1 ? phones[0] : undefined;
}

type Holder = { value: string; record_id: string | null };

/**
 * Who holds these emails, or numbers ending in these digits. A row without a
 * record is held only by a deleted or private one.
 */
async function identifierHolders(
  tx: Tx,
  workspaceId: string,
  object: CompiledObject,
  field: FieldState | undefined,
  kind: 'email' | 'phone',
  values: readonly string[],
): Promise<Holder[]> {
  if (!field?.id || !object.id || !values.length) return [];
  return tx<Holder[]>`
    select distinct i.value, canonical.id as record_id
    from record_identifiers i
    join records r on r.id = i.record_id and r.workspace_id = i.workspace_id
    left join records canonical on canonical.id = coalesce(r.merged_into_id, r.id)
      and canonical.workspace_id = i.workspace_id and canonical.object_type_id = ${object.id}
      and canonical.deleted_at is null and canonical.merged_into_id is null
      and canonical.private_to_user is null
    where i.workspace_id = ${workspaceId} and i.field_id = ${field.id} and i.kind = ${kind}
      and ${kind === 'email' ? tx`i.value` : tx`right(i.value, 7)`} = any(${[...new Set(values)]}::text[])
      and r.object_type_id = ${object.id}`;
}

function holdersBy(rows: readonly Holder[], key: (row: Holder) => string | null) {
  const groups = new Map<string | null, Holder[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

/** Where people go, and the field their emails are matched in. */
export function peopleTarget(schema: CompiledSchema, policy: SourcePolicy) {
  const declaration = policy.plan.declarations.find((entry) => entry.key === policy.people);
  const binding = declaration && policy.plan.destinations[declaration.key];
  const matchId = binding?.fields[declaration?.match ?? '']?.id;
  if (!declaration || !binding || !matchId) return null;
  const object = schema.objectsByUniversalId.get(binding.objects[0] ?? '');
  const field = object?.activeFields.find((f) => f.universalId === matchId);
  return { declaration, binding, object, field };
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
  const target = peopleTarget(schema, policy);
  const object = target?.object;
  if (!object?.id || !target?.field?.id)
    return contacts.map((contact) => ({ contact, handle: contactHandle(contact), free: false }));
  const byEmail = holdersBy(
    await identifierHolders(
      tx,
      workspaceId,
      object,
      target.field,
      'email',
      contacts.flatMap((contact) => contact.emails),
    ),
    (row) => row.value,
  );
  const emailKnown = (contact: SourceContact) => contact.emails.some((email) => byEmail.has(email));
  const byTail = holdersBy(
    await identifierHolders(
      tx,
      workspaceId,
      object,
      phoneMatchField(object, target.binding),
      'phone',
      contacts.flatMap((contact) =>
        emailKnown(contact) ? [] : contact.phones.flatMap((phone) => phoneTail(phone) ?? []),
      ),
    ),
    (row) => phoneTail(row.value),
  );
  return contacts.map((contact) => {
    // The primary email decides first when two addresses belong to different people.
    for (const email of contact.emails) {
      const live = (byEmail.get(email) ?? []).flatMap((row) => row.record_id ?? []);
      if (live.length === 1 && live[0])
        return { contact, handle: email, recordId: live[0], free: false };
    }
    const handle = contactHandle(contact);
    // Whoever holds the email is unavailable, so a number doesn't stand in for it.
    if (emailKnown(contact)) return { contact, handle, free: false };
    const holders = contact.phones.flatMap((phone) =>
      (byTail.get(phoneTail(phone)) ?? []).filter((row) => samePhone(phone, row.value)),
    );
    const live = new Set(holders.flatMap((row) => row.record_id ?? []));
    const [only] = live;
    return {
      contact,
      handle,
      ...(only && live.size === 1 ? { recordId: only } : {}),
      // An email of their own still tells apart people who share a number.
      free: !holders.length || (live.size > 1 && contact.emails.length > 0),
    };
  });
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
        where a.workspace_id = ${workspaceId} and a.installation_id = ${installationId}
          and a.account_id = ${accountId}
        union
        select a.item_id, a.handle from source_awaited_people a cross join unnest(a.phones) p(value)
        join record_identifiers i on i.workspace_id = a.workspace_id and i.kind = 'phone'
          and right(i.value, 7) = right(p.value, 7)
        where a.workspace_id = ${workspaceId} and a.installation_id = ${installationId}
          and a.account_id = ${accountId})
    order by md5(w.item_id::text || ${randomUUID()}), w.item_id, w.handle`;
  const matches = await matchContacts(tx, workspaceId, schema, policy, rows.map(awaitedContact));
  const items = new Map<string, string[]>();
  for (const [index, row] of rows.entries()) {
    if (items.size === 25 && !items.has(row.item_id)) break;
    const recordId = matches[index]?.recordId;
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
