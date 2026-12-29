import { createHmac, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentSessions } from '../../src/agent-sessions/service.js';
import {
  type WhatsAppConfig,
  WhatsAppProvider,
} from '../../src/agent-sessions/whatsapp-provider.js';
import { reactionEmoji } from '../../src/agent-sessions/whatsapp-reaction.js';
import { visibleReply, WhatsAppWorker } from '../../src/agent-sessions/whatsapp-worker.js';
import { RUNTIME_ROLE } from '../../src/config.js';
import { inWorkspace, type Tx } from '../../src/db/tx.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { RUNTIME_SECRET, saveTurnMessages } from '../helpers/agent.js';
import { useTestDatabase } from '../helpers/db.js';

type Claim = Awaited<ReturnType<AgentSessions['claim']>> & { messageId: string };

const db = useTestDatabase({ perTestPools: true });
const config: WhatsAppConfig = {
  appSecret: 'signed-meta-fixtures',
  verifyToken: 'verify-test',
  accessToken: 'test-provider-token',
  businessNumber: '12125550199',
  phoneNumberId: '123456',
  template: 'retainer_connect',
  language: 'en_US',
  digestKey: 'a-separate-key-for-the-challenge-digest',
  origin: ORIGIN,
};
const path = '/v1/agent/whatsapp';
const receipt = '/webhooks/agent/whatsapp';
let number = 100;

type Outbound = {
  type?: string;
  status?: string;
  to?: string;
  recipient?: string;
  text?: { body: string };
  reaction?: { message_id: string; emoji: string };
  message_id?: string;
  typing_indicator?: { type: string };
  template?: { components: { parameters: { text: string }[] }[] };
};

afterEach(() => vi.unstubAllGlobals());

/** Resolves once another transaction is waiting on a lock. */
const waitForLock = () =>
  vi.waitFor(async () => {
    const waiting = await db.owner`select 1 from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`;
    expect(waiting).toHaveLength(1);
  });

async function fixture() {
  const jobs: { sessionId: string; jobToken: string }[] = [];
  const outbound: Outbound[] = [];
  let outcome: 'accepted' | 'timeout' | 'refused' = 'accepted';
  let reacting: Promise<void> | undefined;
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(input).startsWith('https://graph.facebook.com/')) return nativeFetch(input, init);
    const body = JSON.parse(String(init?.body)) as Outbound;
    outbound.push(body);
    if (body.type === 'reaction') await reacting;
    if (body.type === 'text' && outcome === 'timeout') throw new Error('connection dropped');
    if (body.type === 'text' && outcome === 'refused')
      return Response.json({ error: { code: 130429, message: 'rate limited' } }, { status: 429 });
    return Response.json({ messages: [{ id: randomUUID() }], success: true });
  });
  const driver = {
    deliverCustomer: async () => {},

    deliver: async (job: (typeof jobs)[number]) => {
      jobs.push(job);
    },
  };
  const app = startAccountsApp(db, {
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url, upstream: ORIGIN },
    agentWhatsApp: { provider: config, driver },
  });
  const organization = await createOrganization(db.owner, { name: 'Channel tests' });
  const first = await createWorkspace(db.owner, {
    organization: organization.id,
    name: 'Acme',
    slug: `acme-${randomUUID().slice(0, 8)}`,
    template: 'sales',
  });
  const second = await createWorkspace(db.owner, {
    organization: organization.id,
    name: 'Beta',
    slug: `beta-${randomUUID().slice(0, 8)}`,
    template: 'sales',
  });
  const member = async (role: 'owner' | 'viewer' = 'owner') => {
    const email = `wa-${randomUUID()}@example.test`;
    const name = role === 'viewer' ? 'Viewer' : 'Owner';
    const person = await app.signIn({ email, name, sub: email });
    await setOrganizationMember(db.owner, {
      organization: organization.id,
      email,
      role: role === 'owner' ? 'owner' : 'member',
    });
    if (role === 'viewer') await setWorkspaceMember(db.owner, { workspace: first.id, email, role });
    return { ...person, email, name };
  };
  const owner = await member();
  const call = (
    url: string,
    method = 'GET',
    body?: unknown,
    cookie = owner.cookie,
    workspace = first.id,
  ) => app.v1(url, { method, body, cookie, workspace });
  const phone = `1212555${String(number++).padStart(4, '0')}`;
  const sendCode = async (destination = phone, cookie = owner.cookie, workspace = first.id) => {
    const response = await call(
      `${path}/code`,
      'POST',
      { phone: `+${destination}` },
      cookie,
      workspace,
    );
    expect(response.status, await response.text()).toBe(204);
    const template = outbound.at(-1)?.template;
    expect(template?.components).toHaveLength(2);
    return template?.components[0]?.parameters[0]?.text ?? '';
  };
  const verify = (code: string, cookie = owner.cookie, workspace = first.id) =>
    call(`${path}/verify`, 'POST', { code }, cookie, workspace);
  const activate = async (destination = phone, person = owner, workspace = first.id) => {
    const response = await verify(
      await sendCode(destination, person.cookie, workspace),
      person.cookie,
      workspace,
    );
    expect(response.status, await response.text()).toBe(204);
    // Meta timestamps are whole seconds. Control the activation time so the
    // signed fixtures stay on the intended side of the binding fence.
    await db.owner`update agent_whatsapp_links set activated_at = now() - interval '2 seconds'
      where user_id = ${person.userId}`;
  };
  const webhook = (payload: unknown, signed = true) => {
    const body = JSON.stringify(payload);
    return app.api.request(`${ORIGIN}${receipt}`, {
      method: 'POST',
      body,
      headers: {
        'x-hub-signature-256': `sha256=${createHmac('sha256', signed ? config.appSecret : 'wrong')
          .update(body)
          .digest('hex')}`,
      },
    });
  };
  const message = (
    id: string,
    body = id,
    from = phone,
    timestamp = Math.floor(Date.now() / 1000),
  ) => ({
    id,
    from,
    from_user_id: `US.${from}`,
    type: 'text',
    text: { body },
    timestamp: String(timestamp),
  });
  const dm = (messages: unknown[], phoneId = config.phoneNumberId) => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          { field: 'messages', value: { metadata: { phone_number_id: phoneId }, messages } },
        ],
      },
    ],
  });
  const runtime = (sessionId: string, action: string, body: unknown, credential = RUNTIME_SECRET) =>
    app.api.request(`${ORIGIN}/v1/agent/runtime/sessions/${sessionId}/${action}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    });
  const claim = (job: (typeof jobs)[number]) =>
    runtime(job.sessionId, 'claim', { job: job.jobToken });
  const next = async () => {
    const job = jobs.shift();
    expect(job).toBeDefined();
    if (!job) throw new Error('no dispatched job');
    const response = await claim(job);
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(200);
    return { claim: data as Claim, job };
  };
  const close = async (turn: Claim, status = 'completed') => {
    const response = await runtime(
      turn.session.id,
      'close',
      { status, durationMs: 10 },
      turn.turnToken,
    );
    expect(response.status, await response.text()).toBe(200);
  };
  const react = (turn: Claim, input: unknown) =>
    runtime(
      turn.session.id,
      'tools/react_to_message',
      { toolCallId: randomUUID(), input },
      turn.turnToken,
    );
  const reactions = () => outbound.filter((m) => m.type === 'reaction');
  const runtimeSql = db.connect({ role: RUNTIME_ROLE });
  const worker = new WhatsAppWorker(
    runtimeSql,
    new WhatsAppProvider(runtimeSql, config),
    driver,
    db.url,
    ORIGIN,
  );
  const tick = async () => {
    try {
      await worker.tick(Date.now() + 20_000);
    } finally {
      await worker.dispose();
    }
  };
  return {
    app,
    jobs,
    first,
    second,
    owner,
    member,
    call,
    phone,
    sendCode,
    verify,
    activate,
    webhook,
    dm,
    message,
    runtime,
    claim,
    next,
    close,
    react,
    reactions,
    tick,
    outbound,
    setOutcome: (next: typeof outcome) => {
      outcome = next;
    },
    /** Leaves reactions waiting on Meta until the returned function is called. */
    holdReactions: () => {
      let release = () => {};
      reacting = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

it('binds codes to the web session, consumes once and fences a phone takeover', async () => {
  const t = await fixture();
  const freshSession = await t.app.signIn({
    email: t.owner.email,
    name: t.owner.name,
    sub: t.owner.email,
  });
  const old = await t.sendCode();
  const code = await t.sendCode();
  expect((await t.verify(code, freshSession.cookie)).status).toBe(400);
  expect((await t.verify(old)).status).toBe(400);
  expect((await t.verify('xxxxxx')).status).toBe(400);
  const race = await Promise.all([t.verify(code), t.verify(code)]);
  expect(race.map((r) => r.status).sort()).toEqual([204, 400]);

  const viewer = await t.member('viewer');
  await t.activate(t.phone, viewer);
  expect(await (await t.call(path)).json()).toMatchObject({ connected: false, replaced: true });
  expect(await (await t.call(path, 'GET', undefined, viewer.cookie)).json()).toMatchObject({
    connected: true,
  });
  const expired = await t.sendCode();
  await db.owner`update agent_whatsapp_challenges set expires_at = now() - interval '1 second'
    where user_id = ${t.owner.userId}`;
  expect((await t.verify(expired)).status).toBe(400);
});

it('asks Meta to retry when Postgres fails to save a valid receipt', async () => {
  const t = await fixture();
  const sql = db.connect({ role: RUNTIME_ROLE });
  let fail = true;
  const saved: string[] = [];
  const provider = new WhatsAppProvider(sql, config, async (dm) => {
    if (fail) await sql`select 1 / 0`;
    saved.push(dm.id);
  });
  const body = JSON.stringify(t.dm([t.message('redelivery')]));
  const signature = createHmac('sha256', config.appSecret).update(body).digest('hex');
  const receive = () =>
    provider.handleWebhook(
      new Request(`${ORIGIN}${receipt}`, {
        method: 'POST',
        body,
        headers: { 'x-hub-signature-256': `sha256=${signature}` },
      }),
    );

  expect((await receive()).status).toBe(503);
  expect(saved).toEqual([]);
  fail = false;
  expect((await receive()).status).toBe(200);
  expect(saved).toEqual(['redelivery']);
});

it('confines WhatsApp channel records to the workspace during normal transactions', async () => {
  const t = await fixture();
  await t.activate();
  const sql = db.connect({ role: RUNTIME_ROLE });
  const links = (tx: Tx) => tx`select id from agent_whatsapp_links`;

  expect(await sql`select id from agent_whatsapp_links`).toEqual([]);
  expect(await inWorkspace(sql, t.second.id, links)).toEqual([]);
  expect(await inWorkspace(sql, t.first.id, links)).toHaveLength(1);
});

it('deduplicates signed receipts, batches waiting DMs, and only delivers the channel outcome', async () => {
  const t = await fixture();
  await t.activate();
  const viewer = await t.member('viewer');
  const viewerPhone = `1212555${String(number++).padStart(4, '0')}`;
  await t.activate(viewerPhone, viewer);

  const request = t.dm([t.message('one', 'Remember Acme')]);
  expect((await t.webhook(request, false)).status).toBe(401);
  const foreign = t.dm([t.message('foreign')], '999');
  expect((await t.webhook(foreign)).status).toBe(200);
  expect(t.jobs).toHaveLength(0);
  expect(
    (
      await t.app.api.request(
        `${ORIGIN}${receipt}?hub.mode=subscribe&hub.verify_token=verify-test&hub.challenge=123`,
      )
    ).status,
  ).toBe(200);
  const mixed = { ...request, entry: [...foreign.entry, ...request.entry] };
  const responses = await Promise.all([t.webhook(mixed), t.webhook(request), t.webhook(request)]);
  expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
  const { claim, job } = await t.next();
  expect(claim.channel?.text).toBe('Remember Acme');
  expect(t.jobs).toHaveLength(0);
  expect((await t.claim(job)).status).toBe(401);

  const write = await t.runtime(
    claim.session.id,
    'tools/upsert_record',
    {
      toolCallId: randomUUID(),
      input: { object: 'person', values: { name: { first: 'Maya', last: 'Agent' } } },
    },
    claim.turnToken,
  );
  expect(await write.json()).toMatchObject({ ok: true });
  const [assertion] = await db.owner`select actor from field_assertions
    where actor->>'id' = ${`retainer-agent:${t.owner.userId}`} limit 1`;
  expect(assertion?.actor).toMatchObject({ type: 'agent' });
  expect(
    (await t.call(`/v1/agent/chats/${claim.session.id}`, 'GET', undefined, viewer.cookie)).status,
  ).toBe(404);

  const prepared = await t.runtime(
    claim.session.id,
    'tools/prepare_build',
    {
      toolCallId: randomUUID(),
      input: {
        feature: 'view',
        definition: { name: 'Acme deals', object: 'deal', kind: 'table', filter: { stage: 'won' } },
      },
    },
    claim.turnToken,
  );
  const draft = (await prepared.json()) as { output: { draftId: string } };
  expect(draft).toMatchObject({
    ok: true,
    output: {
      ok: true,
      previewUrl: `${ORIGIN}/app/builds/${t.first.id}/${draft.output?.draftId}`,
    },
  });
  const review = `/v1/builds/${draft.output.draftId}`;
  expect((await t.call(review)).status).toBe(200);
  expect((await t.call(review, 'GET', undefined, viewer.cookie)).status).toBe(404);

  await t.webhook(t.dm([t.message('two'), t.message('three')]));
  expect(t.jobs).toHaveLength(0);
  await saveTurnMessages(db.url, claim.session.id, {
    ...claim,
    text: 'Remember Acme',
    answer: '[Review](https://retainer.test/app/builds/test)',
  });
  const saved = await t.runtime(claim.session.id, 'input-saved', {}, claim.turnToken);
  expect(saved.status).toBe(204);
  const [inbox] =
    await db.owner`select body from agent_whatsapp_inbox where turn_id = ${claim.turnId}`;
  expect(inbox?.body).toBeNull();
  await t.close(claim);
  const token = (await (
    await t.call(`/v1/agent/chats/${claim.session.id}/token`, 'POST')
  ).json()) as { token: string };
  const webClaim = await t.runtime(claim.session.id, 'claim', { streamToken: token.token });
  expect(webClaim.status).toBe(200);
  const web = (await webClaim.json()) as Claim;
  await saveTurnMessages(db.url, web.session.id, {
    ...web,
    text: 'Web-only question',
    answer: 'Web-only answer',
  });
  await t.tick();
  expect(t.jobs).toHaveLength(0);
  await t.close(web);
  await t.tick();
  expect(
    t.outbound.filter((m) => m.type === 'text' && m.recipient === `US.${t.phone}`),
  ).toMatchObject([
    {
      recipient: `US.${t.phone}`,
      text: { body: 'Review (https://retainer.test/app/builds/test)' },
    },
  ]);
  const batch = await t.next();
  expect(batch.claim.session.id).toBe(claim.session.id);
  expect(batch.claim.channel?.text).toBe('two\n\nthree');
  await t.close(batch.claim, 'failed');
  await t.tick();
  expect(
    t.outbound.filter((m) => m.type === 'text' && m.recipient === `US.${t.phone}`),
  ).toHaveLength(2);
  expect(await (await t.call('/v1/agent/chats')).json()).toEqual({
    chats: expect.arrayContaining([expect.objectContaining({ client: 'whatsapp' })]),
  });

  await t.webhook(t.dm([t.message('viewer', 'Try writing', viewerPhone)]));
  const v = (await t.next()).claim;
  expect(
    await (
      await t.runtime(
        v.session.id,
        'tools/describe_schema',
        { toolCallId: randomUUID(), input: {} },
        v.turnToken,
      )
    ).json(),
  ).toMatchObject({ ok: true });
  expect(
    await (
      await t.runtime(
        v.session.id,
        'tools/upsert_record',
        {
          toolCallId: randomUUID(),
          input: { object: 'person', values: { name: { first: 'No', last: 'Write' } } },
        },
        v.turnToken,
      )
    ).json(),
  ).toMatchObject({ ok: false });
  await t.close(v, 'cancelled');
});

it('fences a switch, a deletion and admin disable, and leaves an uncertain send in web history', async () => {
  const t = await fixture();
  await t.activate();
  await t.webhook(t.dm([t.message('old-turn')]));
  const old = (await t.next()).claim;
  const delayed = t.dm([t.message('delayed')]);
  await t.webhook(t.dm([t.message('queued')]));
  expect(
    (
      await t.call(
        `${path}/switch`,
        'POST',
        { workspaceId: t.second.id },
        t.owner.cookie,
        t.second.id,
      )
    ).status,
  ).toBe(204);
  expect(
    (
      await t.runtime(
        old.session.id,
        'tools/describe_schema',
        { toolCallId: randomUUID(), input: {} },
        old.turnToken,
      )
    ).status,
  ).toBe(409);
  await t.webhook(delayed);
  expect(t.jobs).toHaveLength(0);
  await db.owner`update agent_whatsapp_links set activated_at = now() - interval '2 seconds' where user_id = ${t.owner.userId}`;
  await t.webhook(t.dm([t.message('new-turn')]));
  const next = (await t.next()).claim;
  expect(next.session.id).not.toBe(old.session.id);
  await saveTurnMessages(db.url, next.session.id, {
    ...next,
    text: 'new-turn',
    answer: 'Saved answer',
  });
  await t.close(next);
  t.setOutcome('timeout');
  await t.tick();
  await t.tick();
  expect(
    t.outbound.filter((m) => m.type === 'text' && m.recipient === `US.${t.phone}`),
  ).toMatchObject([
    { text: { body: expect.stringContaining('Connected to Beta.\n\nSaved answer') } },
  ]);
  const chat = await t.call(
    `/v1/agent/chats/${next.session.id}`,
    'GET',
    undefined,
    t.owner.cookie,
    t.second.id,
  );
  expect(await chat.json()).toMatchObject({
    messages: expect.arrayContaining([
      expect.objectContaining({
        role: 'assistant',
        parts: [expect.objectContaining({ text: 'Saved answer' })],
      }),
    ]),
  });

  await t.webhook(t.dm([t.message('delete')]));
  const pending = (await t.next()).claim;
  await saveTurnMessages(db.url, pending.session.id, {
    ...pending,
    text: 'delete',
    answer: 'Private',
  });
  await t.close(pending);
  expect(
    (
      await t.call(
        `/v1/agent/chats/${pending.session.id}`,
        'DELETE',
        undefined,
        t.owner.cookie,
        t.second.id,
      )
    ).status,
  ).toBe(204);
  await t.tick();
  expect(
    t.outbound.filter((m) => m.type === 'text' && m.recipient === `US.${t.phone}`),
  ).toHaveLength(1);
  expect(
    (
      await t.call(
        `${path}/members/${t.owner.userId}`,
        'PUT',
        { blocked: true },
        t.owner.cookie,
        t.second.id,
      )
    ).status,
  ).toBe(204);
  expect(
    (await t.call(`${path}/code`, 'POST', { phone: `+${t.phone}` }, t.owner.cookie, t.second.id))
      .status,
  ).toBe(403);
});

it('omits tool and reasoning parts and stops at the next web turn', () => {
  expect(
    visibleReply(
      [
        { id: 'dm', role: 'user', parts: [] },
        {
          id: 'a',
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Checking' },
            { type: 'tool-search' },
            { type: 'reasoning', text: 'Internal' },
            { type: 'text', text: 'Visible answer' },
          ],
        },
        { id: 'web', role: 'user', parts: [] },
        { id: 'b', role: 'assistant', parts: [{ type: 'text', text: 'Web answer' }] },
      ],
      'dm',
    ),
  ).toEqual({ text: 'Visible answer', reacted: false });
});

it('keeps the text around a reaction and tells a reaction from a failed one', () => {
  const reply = (...parts: unknown[]) =>
    visibleReply(
      [
        { id: 'dm', role: 'user', parts: [] },
        { id: 'a', role: 'assistant', parts },
      ],
      'dm',
    );
  const react = (output: unknown) => ({
    type: 'tool-react_to_message',
    state: 'output-available',
    output,
  });
  const text = (value: string) => ({ type: 'text', text: value });
  expect(reply(text('Logged it.'), react({ reacted: '👍' }), text('Anything else?'))).toEqual({
    text: 'Logged it.\n\nAnything else?',
    reacted: true,
  });
  expect(reply(react({ reacted: '👍' }))).toEqual({ text: '', reacted: true });
  expect(reply(react({ error: { code: 'reaction_failed' } }))).toEqual({
    text: '',
    reacted: false,
  });
});

it('accepts one emoji and nothing else as a reaction', () => {
  expect(['👍', '❤️', '❤', '👩🏽‍💻', '🇮🇱', ' 🎉 '].map(reactionEmoji)).toEqual([
    '👍',
    '❤️',
    '❤️',
    '👩🏽‍💻',
    '🇮🇱',
    '🎉',
  ]);
  expect(['ok', '👍👍', '👍 thanks', '5', ' '].map(reactionEmoji)).toEqual(
    Array.from({ length: 5 }),
  );
});

it('keeps typing shown, reacts to the chosen message, and answers when the turn closes', async () => {
  const t = await fixture();
  await t.activate();
  const act = (turn: Claim, action: string, body: unknown = {}) =>
    t.runtime(turn.session.id, action, body, turn.turnToken);
  const react = async (turn: Claim, input: unknown) => (await t.react(turn, input)).json();
  const typing = () => t.outbound.filter((m) => m.typing_indicator).map((m) => m.message_id);
  const texts = () => t.outbound.filter((m) => m.type === 'text').map((m) => m.text?.body);

  await t.webhook(t.dm([t.message('warm-up')]));
  const warm = (await t.next()).claim;
  await t.webhook(t.dm([t.message('first'), t.message('second')]));
  await t.close(warm, 'failed');
  // Nothing is sent before a turn has closed, and closing starts what waited.
  expect((await act(warm, 'deliver')).status).toBe(204);
  expect(texts()).toHaveLength(1);
  const turn = (await t.next()).claim;
  expect(turn.session.tools).toContainEqual(expect.objectContaining({ name: 'react_to_message' }));
  expect((await act(turn, 'typing')).status).toBe(204);
  expect(typing()).toEqual(['second']);

  expect(await react(turn, { emoji: '👍' })).toEqual({ ok: true, output: { reacted: '👍' } });
  expect(await react(turn, { emoji: '❤', message: 1 })).toMatchObject({ ok: true });
  expect(t.reactions()).toMatchObject([
    { recipient: `US.${t.phone}`, reaction: { message_id: 'second', emoji: '👍' } },
    { recipient: `US.${t.phone}`, reaction: { message_id: 'first', emoji: '❤️' } },
  ]);
  expect(await react(turn, { emoji: 'ok' })).toMatchObject({ error: { code: 'invalid_input' } });
  expect(await react(turn, { emoji: '👍', message: 3 })).toMatchObject({
    error: { code: 'message_not_found' },
  });

  await saveTurnMessages(db.url, turn.session.id, { ...turn, text: 'first', answer: 'Done.' });
  // A pass during the turn postpones the row; the close must not wait for it.
  await t.tick();
  expect((await act(turn, 'deliver')).status).toBe(204);
  expect(texts()).toHaveLength(1);
  await t.close(turn);
  const sent = await Promise.all([act(turn, 'deliver'), act(turn, 'deliver'), t.tick()]);
  expect(sent.slice(0, 2).map((r) => r?.status)).toEqual([204, 204]);
  expect(texts().slice(1)).toEqual(['Done.']);
  expect((await act(turn, 'typing')).status).toBe(204);
  expect(typing()).toHaveLength(1);
  expect((await act(turn, 'tools/react_to_message', { toolCallId: 'late' })).status).toBe(409);
  expect(t.reactions()).toHaveLength(2);
});

it('counts messages saved at the same instant in the order the agent reads them', async () => {
  const t = await fixture();
  await t.activate();
  await t.webhook(t.dm([t.message('tied-1'), t.message('tied-2')]));
  // Meta's IDs run against the rows' own order, which breaks the tie.
  await db.owner`update agent_whatsapp_inbox i set created_at = now(),
      provider_message_id = case n when 1 then 'z-first' else 'a-last' end
    from (select id, row_number() over (order by id) as n from agent_whatsapp_inbox
      where provider_message_id in ('tied-1', 'tied-2')) as ordered
    where ordered.id = i.id`;
  const { claim } = await t.next();
  await t.react(claim, { emoji: '👍', message: 1 });
  await t.react(claim, { emoji: '🎉' });
  await t.runtime(claim.session.id, 'typing', {}, claim.turnToken);
  expect(t.reactions().map((m) => m.reaction?.message_id)).toEqual(['z-first', 'a-last']);
  expect(t.outbound.filter((m) => m.typing_indicator).map((m) => m.message_id)).toEqual(['a-last']);
});

it('finishes a reaction before a disconnect, and sends none after it', async () => {
  const t = await fixture();
  await t.activate();
  await t.webhook(t.dm([t.message('hello')]));
  const { claim } = await t.next();
  const release = t.holdReactions();
  const reacting = t.react(claim, { emoji: '👍' });
  await vi.waitFor(() => expect(t.reactions()).toHaveLength(1));
  let disconnected = false;
  const disconnect = t.call(path, 'DELETE').then((response) => {
    disconnected = true;
    return response;
  });
  await waitForLock();
  expect(disconnected).toBe(false);
  release();
  expect(await (await reacting).json()).toMatchObject({ ok: true });
  expect((await disconnect).status).toBe(204);
  expect((await t.react(claim, { emoji: '👍' })).status).toBe(409);
  expect(t.reactions()).toHaveLength(1);
});

it('sends no reaction once the person has stopped the chat', async () => {
  const t = await fixture();
  await t.activate();
  await t.webhook(t.dm([t.message('stop me')]));
  const { claim } = await t.next();
  // The reaction has passed its first check and waits on the link when the stop lands.
  const locked = await db.owner.reserve();
  let reacting: ReturnType<typeof t.react>;
  try {
    await locked`begin`;
    await locked`select id from agent_whatsapp_links where user_id = ${t.owner.userId} for update`;
    reacting = t.react(claim, { emoji: '👍' });
    await waitForLock();
    const stopped = await t.call(`/v1/agent/chats/${claim.session.id}/cancel`, 'POST');
    expect(await stopped.json()).toEqual({ cancelled: true });
  } finally {
    await locked`commit`;
    locked.release();
  }
  expect((await reacting).status).toBe(409);
  await t.tick();
  expect(t.reactions()).toEqual([]);
  expect(t.outbound.filter((m) => m.type === 'text')).toHaveLength(1);
});

it('sends no text after a reaction alone, and ignores reactions from the person', async () => {
  const t = await fixture();
  await t.activate();
  await t.webhook(t.dm([t.message('thanks')]));
  const { claim } = await t.next();
  await saveTurnMessages(db.url, claim.session.id, { ...claim, text: 'thanks', reaction: '❤️' });
  await t.close(claim);
  expect((await t.runtime(claim.session.id, 'deliver', {}, claim.turnToken)).status).toBe(204);
  const { text: _, ...base } = t.message('their-reaction');
  await t.webhook(
    t.dm([{ ...base, type: 'reaction', reaction: { message_id: 'wamid', emoji: '👍' } }]),
  );
  await t.tick();
  expect(t.jobs).toHaveLength(0);
  expect(t.outbound.filter((m) => m.type === 'text')).toEqual([]);
  expect(
    await db.owner`select state, outcome from agent_whatsapp_inbox where turn_id = ${claim.turnId}`,
  ).toEqual([{ state: 'done', outcome: 'reacted' }]);
});

it('routes signed business-ID rotation, refuses stale receipts and revokes a removed member', async () => {
  const t = await fixture();
  const viewer = await t.member('viewer');
  await t.activate(t.phone, viewer);
  await t.webhook(t.dm([t.message('learn-sender')]));
  const first = (await t.next()).claim;
  await t.close(first);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const rotation = {
    entry: [
      {
        changes: [
          {
            field: 'user_id_update',
            value: {
              metadata: { phone_number_id: config.phoneNumberId },
              user_id_update: [
                { timestamp, user_id: { previous: `US.${t.phone}`, current: 'US.rotated' } },
              ],
            },
          },
        ],
      },
    ],
  };
  expect((await t.webhook(rotation)).status).toBe(200);
  expect((await t.webhook(rotation)).status).toBe(200);
  await t.webhook(
    t.dm([
      {
        ...t.message('rotated'),
        from: undefined,
        from_user_id: 'US.rotated',
      },
    ]),
  );
  const running = (await t.next()).claim;
  expect(running.session.id).toBe(first.session.id);
  await t.webhook(
    t.dm([
      {
        ...t.message('waiting'),
        from: undefined,
        from_user_id: 'US.rotated',
      },
    ]),
  );
  const removed = await t.app.account(
    `/account/workspaces/${t.first.id}/members/${viewer.userId}`,
    {
      method: 'DELETE',
      cookie: t.owner.cookie,
    },
  );
  expect(removed.status, await removed.text()).toBe(204);
  const [link] =
    await db.owner`select id from agent_whatsapp_links where user_id = ${viewer.userId}`;
  expect(link).toBeUndefined();
  expect(
    (
      await t.runtime(
        running.session.id,
        'tools/describe_schema',
        {
          toolCallId: randomUUID(),
          input: {},
        },
        running.turnToken,
      )
    ).status,
  ).toBe(409);
  const [queued] = await db.owner`select id from agent_whatsapp_inbox
    where session_id = ${running.session.id} and (state <> 'done' or body is not null)`;
  expect(queued).toBeUndefined();
  // Redelivery remains deduplicated after the link is gone.
  await t.webhook(t.dm([{ ...t.message('waiting'), from: undefined, from_user_id: 'US.rotated' }]));
  await t.tick();
  expect(t.outbound.some((m) => m.type === 'text' && m.recipient === 'US.rotated')).toBe(false);
});

it('sends one late notice, retries a confirmed refusal, and rolls over an idle chat', async () => {
  const t = await fixture();
  await t.activate();
  await db.owner`update agent_whatsapp_links set activated_at = now() - interval '20 minutes'
    where user_id = ${t.owner.userId}`;
  const late = t.dm([
    t.message('late', 'Do not run', t.phone, Math.floor(Date.now() / 1000) - 660),
  ]);
  await t.webhook(late);
  await t.webhook(late);
  expect(t.jobs).toHaveLength(0);
  t.setOutcome('refused');
  await t.tick();
  await t.tick();
  let sends = t.outbound.filter((m) => m.type === 'text' && m.recipient === `US.${t.phone}`);
  expect(sends).toHaveLength(1);
  expect(sends[0]?.text?.body).toContain('too late');
  await db.owner`update agent_whatsapp_inbox set next_attempt_at = now()
    where link_id = (select id from agent_whatsapp_links where user_id = ${t.owner.userId}) and notice = 'late'`;
  t.setOutcome('accepted');
  await t.tick();
  await t.tick();
  sends = t.outbound.filter((m) => m.type === 'text' && m.recipient === `US.${t.phone}`);
  expect(sends).toHaveLength(2);

  await t.webhook(t.dm([t.message('before-idle')]));
  const first = (await t.next()).claim;
  await t.close(first);
  await db.owner`update agent_turns set finished_at = now() - interval '8 hours 1 minute'
    where id = ${first.turnId}`;
  await t.webhook(t.dm([t.message('after-idle')]));
  const next = (await t.next()).claim;
  expect(next.session.id).not.toBe(first.session.id);
  expect(next.session.firstTurn).toBe(true);
  await t.close(next);
});
