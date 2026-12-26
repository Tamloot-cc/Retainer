import type {
  Actor,
  WhatsAppChat,
  WhatsAppChatDetail,
  WhatsAppChatFilters,
  WhatsAppChatPage,
  WhatsAppPageState,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import { recheckElevation } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, invalid, notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { recheckBrowserWrite } from '../memory/profiles.js';
import { normalizePhone } from '../records/derive.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { decideAs, trustConnection, trustRequired } from '../trust.js';
import {
  chatNumbers,
  contactPhones,
  getChat,
  listChats,
  listMessages,
  type StoredChat,
} from '../whatsapp-channel/chats.js';
import { filterRecord, matchPeople, type People, requirePhoneObject } from './people.js';

/**
 * The WhatsApp page (docs/specs/whatsapp-page-v0.md §4–§7): who may read the
 * chats `whatsapp-channel` stores, and who each one is with. It never reads
 * the tables of Automations: the server passes it the workspace's numbers.
 */
export type WhatsAppChatsHost = {
  /** A pool connected as the runtime role, so RLS applies to every query. */
  sql: Sql;
  /** The workspace's numbers that have WhatsApp now. */
  whatsappNumbers: (tx: Tx, workspaceId: string) => Promise<string[]>;
};
type Paging = { cursor?: string | undefined; limit: number };

const DECISION = 'turn the WhatsApp page on or off';

/** Whether the page is on. Storing messages doesn't depend on it. */
export async function whatsappPageOn(tx: Tx, workspaceId: string): Promise<boolean> {
  const [row] = await tx<{ is_on: boolean }[]>`
    select is_on from whatsapp_page where workspace_id = ${workspaceId}`;
  return row?.is_on ?? false;
}

/** Automations keep their own conversations, so nothing unattended reads the page. */
function refuseExtensions(caller: Caller) {
  if (caller.run || caller.installation)
    throw forbidden('extensions cannot use the WhatsApp page; ask a person or their agent');
}

function inChats<T>(
  host: WhatsAppChatsHost,
  caller: Caller,
  fn: (tx: Tx, schema: CompiledSchema) => Promise<T>,
): Promise<T> {
  refuseExtensions(caller);
  if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
    throw forbidden('this needs the "read" scope');
  return inWorkspace(host.sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller, false);
    if (!(await whatsappPageOn(tx, caller.workspaceId)))
      throw new AppError(
        409,
        'whatsapp_page_off',
        'The WhatsApp page is off, so its chats cannot be read. A workspace Admin can turn it on ' +
          'in Settings, Connections, Phone numbers, or with set_whatsapp_page. ' +
          'Messages are still saved meanwhile.',
      );
    return fn(tx, await getSchema(tx, caller.workspaceId));
  });
}

const visiblePhone = (contact: string) => (contact.startsWith('+') ? contact : null);

const present = ({ contact, contactName, ...chat }: StoredChat, people: People): WhatsAppChat => ({
  ...chat,
  contact: { phone: visiblePhone(contact), name: contactName },
  records: people.get(contact) ?? [],
});

/** The digits to look for in a phone number, or null when the text isn't one. */
export function phoneDigits(text: string): string | null {
  if (!/^[\d\s()+\-./]+$/.test(text)) return null;
  // As dialed inside its country, a number starts with a zero that its full form drops.
  return text.replace(/\D/g, '').replace(/^0+/, '') || null;
}

/** Chats, newest first. */
export function listWhatsAppChats(
  host: WhatsAppChatsHost,
  caller: Caller,
  filters: WhatsAppChatFilters,
  paging: Paging,
): Promise<WhatsAppChatPage> {
  const { search, object, unmatched, record, number } = filters;
  if (unmatched && (object || record))
    throw invalid('unmatched lists chats with nobody in Retainer; leave out object and record');
  return inChats(host, caller, async (tx, schema) => {
    const { workspaceId } = caller;
    if (object) requirePhoneObject(schema, object);
    const recordId = record && (await filterRecord(tx, workspaceId, schema, record));
    // These depend on who each contact is, which only a match against every contact tells.
    const everyone =
      search || object || unmatched || recordId
        ? await matchPeople(tx, workspaceId, schema, await contactPhones(tx, workspaceId))
        : undefined;
    const holding = (test: (match: WhatsAppChat['records'][number]) => boolean) =>
      [...(everyone ?? [])].flatMap(([phone, matches]) => (matches.some(test) ? [phone] : []));
    const name = search?.toLocaleLowerCase();
    const { chats, nextCursor } = await listChats(tx, workspaceId, {
      ...paging,
      number: number && normalizePhone(number),
      contacts:
        object || recordId
          ? holding(
              (match) =>
                (!object || match.object === object) && (!recordId || match.id === recordId),
            )
          : undefined,
      exceptContacts: unmatched ? holding(() => true) : undefined,
      search:
        search && name
          ? {
              name: search,
              digits: phoneDigits(search),
              contacts: holding((match) => !!match.label?.toLocaleLowerCase().includes(name)),
            }
          : undefined,
    });
    const people =
      everyone ??
      (await matchPeople(
        tx,
        workspaceId,
        schema,
        chats.flatMap(({ contact }) => visiblePhone(contact) ?? []),
      ));
    return { chats: chats.map((chat) => present(chat, people)), nextCursor };
  });
}

/** One chat and a page of its messages, newest first. */
export function getWhatsAppChat(
  host: WhatsAppChatsHost,
  caller: Caller,
  id: string,
  paging: Paging,
): Promise<WhatsAppChatDetail> {
  return inChats(host, caller, async (tx, schema) => {
    const { workspaceId } = caller;
    const chat = await getChat(tx, workspaceId, id);
    if (!chat) throw notFound('WhatsApp chat');
    const phone = visiblePhone(chat.contact);
    const people = await matchPeople(tx, workspaceId, schema, phone ? [phone] : []);
    return {
      chat: present(chat, people),
      ...(await listMessages(tx, workspaceId, id, paging)),
    };
  });
}

async function pageState(
  host: WhatsAppChatsHost,
  tx: Tx,
  workspaceId: string,
): Promise<WhatsAppPageState> {
  const [row] = await tx<{ is_on: boolean; changed_by: Actor; changed_at: Date }[]>`
    select is_on, changed_by, changed_at from whatsapp_page where workspace_id = ${workspaceId}`;
  const connected = new Set(await host.whatsappNumbers(tx, workspaceId));
  const known = row?.is_on ? await chatNumbers(tx, workspaceId) : [];
  return {
    on: row?.is_on ?? false,
    numbers: [...new Set([...connected, ...known])]
      .sort()
      .map((number) => ({ number, connected: connected.has(number) })),
    changedBy: row?.changed_by ?? null,
    changedAt: row?.changed_at.toISOString() ?? null,
  };
}

/** Whether the page is on, and for which numbers. Anyone who can read may ask. */
export function getWhatsAppPage(
  host: WhatsAppChatsHost,
  caller: Caller,
): Promise<WhatsAppPageState> {
  refuseExtensions(caller);
  return inWorkspace(host.sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller, false);
    return pageState(host, tx, caller.workspaceId);
  });
}

/** An Admin's switch, or their trusted agent's. Turning it off never depends on a number. */
export function setWhatsAppPage(
  host: WhatsAppChatsHost,
  caller: Caller,
  on: boolean,
): Promise<WhatsAppPageState> {
  refuseExtensions(caller);
  if (caller.staff) throw forbidden(`Only a workspace Admin can ${DECISION}.`);
  const person = caller.actor.type === 'user';
  if (person && !caller.scopes.includes('admin'))
    throw forbidden(`Only a workspace Admin can ${DECISION}.`);
  if (!person && !trustConnection(caller)) throw trustRequired('admin', DECISION);
  return inWorkspace(host.sql, caller.workspaceId, async (tx) => {
    const { workspaceId } = caller;
    await lockSchemaShared(tx, workspaceId);
    await admitCaller(tx, caller, true);
    const { actor } = await decideAs(tx, caller, 'admin', DECISION);
    if (on && !(await host.whatsappNumbers(tx, workspaceId)).length)
      throw new AppError(
        409,
        'no_whatsapp_number',
        'This workspace has no phone number with WhatsApp. Whoever runs Retainer adds numbers.',
      );
    await tx`insert into whatsapp_page as page (workspace_id, is_on, changed_by, changed_at)
      values (${workspaceId}, ${on}, ${tx.json(jsonValue(actor))}, clock_timestamp())
      on conflict (workspace_id) do update set is_on = excluded.is_on,
        changed_by = excluded.changed_by, changed_at = excluded.changed_at
        where page.is_on <> excluded.is_on`;
    // A person whose role or sign-in ended while this waited changes nothing.
    if (person && caller.cli) await recheckElevation(tx, caller.cli, 'admin');
    else if (person) await recheckBrowserWrite(tx, caller, 'admin');
    return pageState(host, tx, workspaceId);
  });
}
