import { randomUUID } from 'node:crypto';
import { RetainerClient } from '@retainer/sdk';
import type { Session, WhatsAppChat, WhatsAppChatDetail } from '@retainer/shared';
import { expect, it } from 'vitest';
import { type Caller, oauthActorId } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
  unassignCustomerNumber,
} from '../../src/operator/customer-numbers.js';
import { whatsappNumbers } from '../../src/voice-agents/numbers.js';
import { saveReceived, saveSent } from '../../src/whatsapp-channel/messages.js';
import { setWhatsAppPage } from '../../src/whatsapp-chats/service.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { startAccountsApp } from '../helpers/accounts.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { CLAUDE_CLIENT_ID, connect, fetchClientMetadata } from '../helpers/oauth.js';

// The WhatsApp page for people and agents (docs/specs/whatsapp-page-v0.md §4–§7).

const db = useTestDatabase();
const automation = { type: 'agent', id: 'voice-agent:desk', name: 'Front desk' } as const;
const admin = { type: 'user', id: 'owner', name: 'Noa' } as const;
let numbers = 0;
const newNumber = () => `+120255501${String(10 + numbers++)}`;
const start = Date.parse('2026-12-20T10:00:00.000Z');
const minute = (n: number) => new Date(start + n * 60_000);

async function fixture({ on = true, number = newNumber() } = {}) {
  const t = startTestApp(db);
  const { workspace, keys } = await t.setupWorkspace(
    { name: `Clinic ${randomUUID()}`, template: 'clinic' },
    {
      admin: { actor: admin, scopes: ['admin'] },
      editor: { actor: { type: 'user', id: 'editor' }, scopes: ['read', 'write'] },
      viewer: { actor: { type: 'user', id: 'viewer' }, scopes: ['read'] },
      agent: { actor: { type: 'agent', id: 'bot' }, scopes: ['admin'] },
    },
  );
  const assign = async (line: string) => {
    await assignCustomerNumber(db.owner, {
      number: line,
      providerId: `PN${randomUUID().replaceAll('-', '')}`,
      workspace: workspace.id,
      confirmWorkspace: workspace.id,
    });
    await setCustomerNumberWhatsApp(db.owner, line, true);
  };
  await assign(number);
  const client = (key: string) =>
    new RetainerClient({
      baseUrl: 'http://retainer.test',
      apiKey: key,
      fetch: t.inProcessFetch as typeof fetch,
    });
  const sdk = client(keys.admin);
  if (on) await sdk.setWhatsAppPage(true);
  const receive = (from: string, body: string, at: Date, fields: object = {}) =>
    saveReceived(t.sql, { to: number, from, sid: `SM${randomUUID()}`, body, at, ...fields });
  const send = (to: string, body: string, at: Date, fields: object = {}) =>
    saveSent(t.sql, {
      workspace: workspace.id,
      from: number,
      to,
      key: randomUUID(),
      author: automation,
      kind: 'text',
      text: body,
      status: 'sent',
      at,
      ...fields,
    });
  return { ...t, workspace, keys, client, sdk, number, assign, receive, send };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const texts = (chats: WhatsAppChat[]) => chats.map((chat) => chat.lastMessage?.text);
const add = async (f: Fixture, object: string, name: string, phone: string) =>
  (await f.sdk.createRecord(object, { values: { name, phones: { primary: phone } } })).id;

it('pages a long chat without skipping or repeating, while messages arrive', async () => {
  const f = await fixture();
  const dana = '+972501230001';
  // Three share each instant, so the page breaks fall inside a tie.
  for (let i = 0; i < 25; i++) await f.receive(dana, `m${i}`, minute(Math.floor(i / 3)));
  const [chat] = (await f.sdk.whatsAppChats()).chats;
  if (!chat) throw new Error('no chat');
  const read: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await f.sdk.whatsAppChat(chat.id, { limit: 4, ...(cursor && { cursor }) });
    read.push(...page.messages.map(({ id }) => id));
    cursor = page.nextCursor ?? undefined;
    if (read.length < 12) await f.receive(dana, 'new', minute(100 + read.length));
  } while (cursor);
  const stored = await db.owner<{ id: string }[]>`select id from whatsapp_number_messages
    where chat_id = ${chat.id} and text <> 'new' order by sent_at desc, id desc`;
  expect(read).toEqual(stored.map(({ id }) => id));
});

it('lists chats newest first, in parts, with the last message as it was sent', async () => {
  const f = await fixture();
  await f.receive('+972501230011', 'first', minute(1), { profileName: 'Dana' });
  await f.receive('+972501230012', 'second', minute(2));
  await f.receive('hidden:987654321', '', minute(3), {
    profileName: 'Shy',
    attachment: { id: 'ME1', type: 'image/jpeg' },
  });
  await f.send('+972501230011', 'Reminder', minute(4), {
    kind: 'template',
    buttons: ['Confirm'],
    status: 'uncertain',
  });
  const first = await f.sdk.whatsAppChats({ limit: 2 });
  expect(first.chats).toMatchObject([
    {
      number: f.number,
      contact: { phone: '+972501230011', name: 'Dana' },
      records: [],
      lastMessage: {
        direction: 'out',
        author: { name: 'Front desk' },
        kind: 'template',
        text: 'Reminder',
        buttons: ['Confirm'],
        attachment: null,
        status: 'uncertain',
        sentAt: minute(4).toISOString(),
      },
      unsavedMessages: 0,
    },
    {
      // A hidden number is never given out, only that there is none.
      contact: { phone: null, name: 'Shy' },
      lastMessage: { author: null, text: null, attachment: { type: 'image/jpeg' }, status: null },
    },
  ]);
  expect(JSON.stringify(first)).not.toContain('987654321');
  const rest = await f.sdk.whatsAppChats({ limit: 2, cursor: first.nextCursor ?? '' });
  expect(texts(rest.chats)).toEqual(['second']);
  expect(rest.nextCursor).toBeNull();
});

it('names a chat by every record with its number, one added later, and nobody', async () => {
  const f = await fixture();
  const shared = '+972501230021';
  const later = '+972501230022';
  await f.receive(shared, 'shared', minute(1));
  await f.receive(later, 'later', minute(2), { profileName: '100% Gal_' });
  await f.sdk.proposeSchemaChange([
    {
      op: 'create_object',
      object: {
        nameSingular: 'doctor',
        namePlural: 'doctors',
        labelSingular: 'Doctor',
        labelPlural: 'Doctors',
        labelField: 'name',
        fields: [
          { name: 'name', label: 'Name', type: 'text' },
          { name: 'phones', label: 'Phones', type: 'phones' },
        ],
      },
    },
  ]);
  const patient = await add(f, 'patient', 'Dana Levi', shared);
  // Saved the way it is dialed at home, it is still the same line.
  const doctor = await add(f, 'doctor', 'Dr. Cohen', '050-123-0021');
  const records = async (text: string) =>
    (await f.sdk.whatsAppChats()).chats.find((chat) => chat.lastMessage?.text === text)?.records;
  expect(await records('shared')).toEqual([
    { id: patient, object: 'patient', label: 'Dana Levi' },
    { id: doctor, object: 'doctor', label: 'Dr. Cohen' },
  ]);
  expect(await records('later')).toEqual([]);
  const list = async (filters: object) => texts((await f.sdk.whatsAppChats(filters)).chats);
  expect(await list({ unmatched: true })).toEqual(['later']);
  expect(await list({ object: 'doctor' })).toEqual(['shared']);
  expect(await list({ record: patient })).toEqual(['shared']);
  expect(await list({ search: 'dr. co' })).toEqual(['shared']);
  expect(await list({ search: '050-1230022' })).toEqual(['later']);
  expect(await list({ search: '0%' })).toEqual(['later']);
  expect(await list({ search: '%' })).toEqual(['later']);
  expect(await list({ search: 'nobody' })).toEqual([]);
  expect(await list({ search: 'dana', unmatched: true })).toEqual([]);
  expect(await list({ number: f.number })).toEqual(['later', 'shared']);
  expect(await list({ number: '+12025550999' })).toEqual([]);

  const gal = await add(f, 'patient', 'Gal', later);
  expect(await records('later')).toEqual([{ id: gal, object: 'patient', label: 'Gal' }]);
  expect(await list({ unmatched: true })).toEqual([]);
  await f.sdk.deleteRecord(gal);
  expect(await records('later')).toEqual([]);

  // A filter that cannot be applied is refused, never dropped.
  for (const filters of [
    { object: 'conversation' },
    { object: 'nothing' },
    { unmatched: true, object: 'patient' },
    { record: randomUUID() },
    { record: gal },
  ])
    await expect(f.sdk.whatsAppChats(filters)).rejects.toMatchObject({
      status: expect.toBeOneOf([400, 404]),
    });
  const misspelled = await f.request('/v1/whatsapp-chats?objet=patient', { key: f.keys.admin });
  expect(misspelled.status).toBe(400);
});

it('keeps each workspace to its own chats, also after a number moves', async () => {
  const one = await fixture();
  const two = await fixture();
  await one.receive('+972501230031', 'private', minute(1));
  const [chat] = (await one.sdk.whatsAppChats()).chats;
  if (!chat) throw new Error('no chat');
  expect((await two.sdk.whatsAppChats()).chats).toEqual([]);
  await expect(two.sdk.whatsAppChat(chat.id)).rejects.toMatchObject({ status: 404 });
  expect((await one.client(one.keys.viewer).whatsAppChat(chat.id)).messages).toHaveLength(1);

  await unassignCustomerNumber(db.owner, one.number);
  await two.assign(one.number);
  expect((await two.sdk.whatsAppChats()).chats).toEqual([]);
  expect((await one.sdk.whatsAppChat(chat.id)).messages).toHaveLength(1);
  expect((await one.sdk.whatsAppPage()).numbers).toEqual([
    { number: one.number, connected: false },
  ]);
});

it('lets only an Admin use the switch, and turn it off with no number left', async () => {
  const f = await fixture({ on: false });
  const session = async () =>
    (await f.request<Session>('/v1/me', { key: f.keys.viewer })).body.whatsappPage;
  await f.receive('+972501230041', 'hello', minute(1));
  expect(await session()).toBeUndefined();
  expect(await f.client(f.keys.viewer).whatsAppPage()).toEqual({
    on: false,
    numbers: [{ number: f.number, connected: true }],
    changedBy: null,
    changedAt: null,
  });
  await expect(f.sdk.whatsAppChats()).rejects.toMatchObject({
    code: 'whatsapp_page_off',
    message: expect.stringContaining('Admin'),
  });
  for (const key of [f.keys.viewer, f.keys.editor])
    await expect(f.client(key).setWhatsAppPage(true)).rejects.toMatchObject({ status: 403 });
  // An API key has nobody behind it to act for, whatever its scopes.
  await expect(f.client(f.keys.agent).setWhatsAppPage(true)).rejects.toMatchObject({
    code: 'trust_required',
  });

  expect(await f.sdk.setWhatsAppPage(true)).toMatchObject({ on: true, changedBy: admin });
  expect(await session()).toBe(true);
  expect(texts((await f.client(f.keys.viewer).whatsAppChats()).chats)).toEqual(['hello']);

  await unassignCustomerNumber(db.owner, f.number);
  expect(texts((await f.sdk.whatsAppChats()).chats)).toEqual(['hello']);
  expect(await f.sdk.setWhatsAppPage(false)).toMatchObject({ on: false, numbers: [] });
  expect(await session()).toBeUndefined();
  await expect(f.sdk.setWhatsAppPage(true)).rejects.toMatchObject({ code: 'no_whatsapp_number' });
});

it('gives an agent the same chat over MCP, and keeps saving while the page is off', async () => {
  const f = await fixture();
  await f.receive('+972501230051', 'Can I come at 5?', minute(1));
  await f.send('+972501230051', 'Yes', minute(2));
  const agent = await f.mcpClient(f.keys.viewer);
  const listed = await agent.call('list_whatsapp_chats', { search: '1230051' });
  expect(listed.body).toEqual(await f.sdk.whatsAppChats({ search: '1230051' }));
  const id = listed.body.chats[0].id;
  const chat = await agent.call<WhatsAppChatDetail>('get_whatsapp_chat', { id });
  expect(chat.body).toEqual(await f.sdk.whatsAppChat(id));
  expect(chat.body.messages.map(({ text }) => text)).toEqual(['Yes', 'Can I come at 5?']);
  expect((await agent.call('get_guide', { name: 'whatsapp_chats' })).body).toContain('only read');
  expect((await agent.call('get_whatsapp_page', {})).body).toEqual(await f.sdk.whatsAppPage());
  expect((await agent.call('set_whatsapp_page', { on: false })).isError).toBe(true);

  await f.sdk.setWhatsAppPage(false);
  await f.receive('+972501230051', 'Hello?', minute(3));
  const off = await agent.call('get_whatsapp_chat', { id });
  expect(off).toMatchObject({ isError: true, body: { error: { code: 'whatsapp_page_off' } } });
  await f.sdk.setWhatsAppPage(true);
  expect((await f.sdk.whatsAppChat(id)).messages[0]?.text).toBe('Hello?');
  await agent.close();
});

it('lets an Admin’s trusted agent use the switch, and nobody else’s', async () => {
  const app = startAccountsApp(db, { fetchClientMetadata });
  const host = { sql: db.connect({ role: RUNTIME_ROLE, max: 4 }), whatsappNumbers };
  const organization = (await createOrganization(db.owner, { name: 'Trust Co' })).id;
  const { id: workspace } = await createWorkspace(db.owner, {
    name: 'Trust',
    slug: `trust-${randomUUID().slice(0, 8)}`,
    template: 'starter',
    organization,
  });
  const number = newNumber();
  await assignCustomerNumber(db.owner, {
    number,
    providerId: `PN${randomUUID().replaceAll('-', '')}`,
    workspace,
    confirmWorkspace: workspace,
  });
  await setCustomerNumberWhatsApp(db.owner, number, true);
  const agentOf = async (role: 'admin' | 'editor', trust: boolean): Promise<Caller> => {
    const email = `${randomUUID().slice(0, 8)}@trust.test`;
    const { cookie, userId } = await app.signIn({ email, name: 'Ariel' });
    await setOrganizationMember(db.owner, { organization, email, role: 'member' });
    await setWorkspaceMember(db.owner, { workspace, email, role });
    await connect(app.accounts, { cookie, workspaceId: workspace, trust });
    return {
      workspaceId: workspace,
      actor: { type: 'agent', id: oauthActorId(CLAUDE_CLIENT_ID, userId), name: 'Claude' },
      scopes: ['read', 'write'],
      connectedBy: userId,
      person: {
        id: userId,
        name: 'Ariel',
        check: { kind: 'oauth', subject: userId, workspace, client: CLAUDE_CLIENT_ID },
      },
    };
  };
  for (const [role, trust] of [
    ['admin', false],
    ['editor', true],
  ] as const)
    await expect(setWhatsAppPage(host, await agentOf(role, trust), true)).rejects.toMatchObject({
      code: 'trust_required',
    });
  expect(await setWhatsAppPage(host, await agentOf('admin', true), true)).toMatchObject({
    on: true,
    changedBy: { type: 'user', name: 'Ariel', via: 'Claude' },
  });
});
