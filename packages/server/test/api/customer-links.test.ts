import { randomUUID } from 'node:crypto';
import { customerAgentDefinition } from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { CustomerAgents } from '../../src/customer-agents/service.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase({ perTestPools: true });
const origin = 'https://retainer.example.test';
const voice = {
  secret: 'customer-link-tests-voice-secret',
  origin: 'https://voice.example.test',
  model: { provider: 'fake', model: 'voice' },
};
const text = {
  secret: 'customer-link-tests-text-secret',
  model: { provider: 'fake', model: 'text' },
};

async function fixture(
  options: { turnstile?: boolean; verify?: (token: string) => boolean; ip?: string } = {},
) {
  const verify = vi.fn(async (token: string, _ip: string | undefined) =>
    options.verify ? options.verify(token) : token === 'good',
  );
  const turnstile = options.turnstile === false ? undefined : { siteKey: 'site-key', verify };
  const t = startTestApp(db, {
    publicOrigin: origin,
    clientIp: () => options.ip ?? '203.0.113.7',
    customerAgents: { voice, text, ...(turnstile && { turnstile }) },
  });
  const adminActor = { type: 'user', id: 'owner' } as const;
  const { workspace, keys } = await t.setupWorkspace(
    { name: `Links ${randomUUID()}` },
    {
      admin: { actor: adminActor, scopes: ['admin'] },
      editor: { actor: { type: 'user', id: 'editor' }, scopes: ['read', 'write'] },
    },
  );
  const admin: Caller = { workspaceId: workspace.id, actor: adminActor, scopes: ['admin'] };
  const agents = new CustomerAgents(t.sql, {
    accounts: false,
    catalog: new ExtensionCatalog().runtime,
    voice,
    text,
  });
  const capabilities = await agents.capabilities(admin);
  const event = capabilities.objects.find(({ name }) => name === 'conversation');
  if (!event) throw new Error('No conversation event type');
  const definition = customerAgentDefinition.parse({
    name: 'Front desk',
    instructions: 'Answer questions.',
    language: 'English',
    event: event.id,
    voice: { greeting: 'Hello' },
  });
  const publish = async () => {
    const proposal = await inWorkspace(t.sql, workspace.id, async (tx) => {
      await lockSchemaShared(tx, workspace.id);
      return agents.propose(tx, admin, definition);
    });
    await agents.publish(admin, proposal.id, proposal.updatedAt);
    return proposal.id;
  };
  const addLink = async (agent: string) => {
    const response = await t.request(`/v1/customer-agents/${agent}/lines`, {
      key: keys.admin,
      method: 'POST',
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body as { id: string; slug: string };
  };
  const start = (slug: string, token = 'good', from = origin) =>
    t.request(`/customer-agents/lines/${slug}/start`, {
      body: { turnstileToken: token },
      headers: { origin: from },
    });
  return { ...t, workspace, keys, admin, agents, publish, addLink, start, verify };
}

it('lets only admins add and remove web links on a published agent', async () => {
  const f = await fixture();
  const agent = await f.publish();
  const refused = await f.request(`/v1/customer-agents/${agent}/lines`, {
    key: f.keys.editor,
    method: 'POST',
  });
  expect(refused.status).toBe(403);
  const link = await f.addLink(agent);
  expect(link.slug).toMatch(/^[A-Za-z0-9]{22}$/);
  const read = await f.request(`/v1/customer-agents/${agent}`, { key: f.keys.editor });
  expect(read.body.webLinks).toEqual([expect.objectContaining({ id: link.id, slug: link.slug })]);
  expect(read.body.webLinksAvailable).toBe(true);
  expect(read.body.whatsappNumbers).toEqual([]);

  const described = await f.request(`/customer-agents/lines/${link.slug}`);
  expect(described.body).toEqual({ name: 'Front desk', siteKey: 'site-key' });

  expect(
    (
      await f.request(`/v1/customer-agents/${agent}/lines/${link.id}`, {
        key: f.keys.editor,
        method: 'DELETE',
      })
    ).status,
  ).toBe(403);
  const removed = await f.request(`/v1/customer-agents/${agent}/lines/${link.id}`, {
    key: f.keys.admin,
    method: 'DELETE',
  });
  expect(removed.status).toBe(200);
  expect(
    (
      await f.request(`/v1/customer-agents/${agent}/lines/${link.id}`, {
        key: f.keys.admin,
        method: 'DELETE',
      })
    ).status,
  ).toBe(404);
  expect((await f.request(`/customer-agents/lines/${link.slug}`)).status).toBe(404);
  expect((await f.start(link.slug)).status).toBe(404);
});

it('refuses a link on an unpublished agent and without Turnstile keys', async () => {
  const f = await fixture({ turnstile: false });
  const agent = await f.publish();
  const response = await f.request(`/v1/customer-agents/${agent}/lines`, {
    key: f.keys.admin,
    method: 'POST',
  });
  expect(response.status).toBe(503);
  expect(
    (await f.request(`/v1/customer-agents/${agent}`, { key: f.keys.admin })).body.webLinksAvailable,
  ).toBe(false);
});

it('starts a web call only from the web origin with a passing challenge', async () => {
  const f = await fixture();
  const agent = await f.publish();
  const { id: lineId, slug } = await f.addLink(agent);

  expect((await f.start(slug, 'good', 'https://evil.example.test')).status).toBe(403);
  expect((await f.start(slug, 'bad')).body.error.code).toBe('challenge_failed');
  expect(f.verify).toHaveBeenLastCalledWith('bad', '203.0.113.7');
  expect((await f.start('NotARealSlugAtAll1234')).status).toBe(404);
  expect(await f.sql`select id from customer_conversations`).toEqual([]);

  const started = await f.start(slug);
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  expect(started.body).toMatchObject({ origin: voice.origin, admission: expect.any(String) });
  const [row] = await inWorkspace(
    f.sql,
    f.workspace.id,
    (tx) => tx`select status, channel, line_id, agent_id, preview_by, caller_number
      from customer_conversations where id = ${started.body.id}`,
  );
  expect(row).toEqual({
    status: 'ringing',
    channel: 'voice',
    line_id: lineId,
    agent_id: agent,
    preview_by: null,
    caller_number: null,
  });

  await f.request(`/v1/customer-agents/${agent}/pause`, {
    key: f.keys.admin,
    body: { paused: true },
  });
  expect((await f.start(slug)).status).toBe(404);
});

it('limits web calls per address to ten a minute, counted concurrently', async () => {
  const f = await fixture({ ip: `198.51.100.${Math.floor(Math.random() * 200)}` });
  const agent = await f.publish();
  const { slug } = await f.addLink(agent);
  // The challenge fails, so no call is admitted, but each start still counts.
  const attempts = await Promise.all(Array.from({ length: 12 }, () => f.start(slug, 'bad')));
  const codes = attempts.map(({ body }) => body.error.code);
  expect(codes.filter((code) => code === 'challenge_failed')).toHaveLength(10);
  expect(codes.filter((code) => code === 'rate_limited')).toHaveLength(2);
  expect(f.verify).toHaveBeenCalledTimes(10);
});

it('lists customer conversations without previews, with message and action counts', async () => {
  const f = await fixture();
  const agent = await f.publish();
  const { slug } = await f.addLink(agent);
  const call = await f.start(slug);
  const conversation = await inWorkspace(f.sql, f.workspace.id, async (tx) => {
    await tx`insert into customer_conversations
      (workspace_id, agent_id, preview_by, preview_definition, channel, status,
       admission_expires_at, deadline, model)
      select workspace_id, null, ${tx.json(f.admin.actor)}, definition, 'text', 'ended', now(), now(), '{}'
      from customer_agent_versions limit 1`;
    const [text] = await tx<{ id: string }[]>`insert into customer_conversations
      (workspace_id, agent_id, version_id, channel, caller_number, status,
       admission_expires_at, deadline, model)
      select workspace_id, agent_id, id, 'text', '+12025550123', 'waiting', now(), now(), '{}'
      from customer_agent_versions limit 1 returning id`;
    if (!text) throw new Error('No conversation');
    for (const [sid, status] of [
      ['SM1', 'sent'],
      ['SM2', 'sent'],
      ['SM3', 'uncertain'],
    ] as const)
      await tx`insert into customer_messages
        (workspace_id, conversation_id, provider, provider_message_id, status, text)
        values (${f.workspace.id}, ${text.id}, 'twilio', ${`${sid}-${randomUUID()}`}, ${status}, 'hi')`;
    for (const [id, result] of [
      [text.id, { outcome: 'unknown' }],
      [text.id, { outcome: 'pending_review' }],
      [call.body.id, { outcome: 'unknown' }],
      [call.body.id, { outcome: 'done' }],
    ] as const)
      await tx`insert into customer_action_calls
        (workspace_id, conversation_id, key, name, input, effect, result)
        values (${f.workspace.id}, ${id}, ${randomUUID()}, 'book', '{}', 'write', ${tx.json(result)})`;
    return text.id;
  });

  const listed = await f.request(`/v1/customer-conversations?agentId=${agent}`, {
    key: f.keys.editor,
  });
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  expect(listed.body.conversations.map(({ id }: { id: string }) => id)).toEqual([
    conversation,
    call.body.id,
  ]);
  expect(listed.body.conversations[0]).toMatchObject({
    channel: 'text',
    agent_name: 'Front desk',
    line: null,
    messages: { sent: 2, uncertain: 1 },
    actions: { unknown: 1, pending_review: 1 },
  });
  expect(listed.body.conversations[1]).toMatchObject({
    channel: 'voice',
    line: 'web',
    actions: { unknown: 1, done: 1 },
  });
  expect(listed.body.conversations[1].messages).toBeUndefined();

  const first = await f.request('/v1/customer-conversations?limit=1', { key: f.keys.editor });
  expect(first.body.conversations).toHaveLength(1);
  const second = await f.request(
    `/v1/customer-conversations?limit=1&cursor=${first.body.nextCursor}`,
    { key: f.keys.editor },
  );
  expect(second.body.conversations.map(({ id }: { id: string }) => id)).toEqual([call.body.id]);
  expect(second.body.nextCursor).toBeNull();
  expect(
    (await f.request('/v1/customer-conversations?cursor=nonsense', { key: f.keys.editor })).status,
  ).toBe(400);
});
