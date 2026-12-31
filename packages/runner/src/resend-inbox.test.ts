import { randomUUID } from 'node:crypto';
import type { Invocation } from '@retainer/extension';
import { EVENT_CONTENT_MAX } from '@retainer/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  emailContent,
  emailParticipants,
  executeResendInbox,
  htmlText,
  parseAddress,
  type ResendEmail,
  resendEmail,
  uuidv7Time,
} from './resend-inbox.js';
import { RESEND_INBOX, resendInboxManifest } from './resend-inbox-contract.js';

const DOMAIN = 'inbox.example.com';
const KEY = 'operator-resend-key';
const NOW = Date.parse('2026-12-11T12:00:00Z');

/** A UUIDv7 created at `ms`, like the durable job IDs runs carry. */
function v7(ms = NOW) {
  const hex = ms.toString(16).padStart(12, '0');
  const tail = randomUUID().replace(/-/g, '').slice(13);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${tail.slice(0, 3)}-8${tail.slice(4, 7)}-${tail.slice(7, 19)}`;
}

type Email = ResendEmail & { thread: string };
type Seen = { method: string; path: string; query: string; key: string | null; body: unknown };

/** One fake Resend team holding any number of inboxes, and one fake Retainer installation. */
function harness(options: { address?: string; name?: string; workspaceId?: string } = {}) {
  const settings: Record<string, unknown> = { address: options.address ?? `acme@${DOMAIN}` };
  const workspace = {
    id: options.workspaceId ?? randomUUID(),
    slug: 'acme-x7k2',
    name: options.name ?? 'Acme: <Sales>\nTeam',
  };
  const installationId = randomUUID();
  // Resend
  const inboxes = new Map<string, { id: string; name: string; address: string }>();
  const threads = new Map<string, { inbox: string; receivedAt: string; emails: string[] }>();
  const emails = new Map<string, Email>();
  let domains: unknown[] = [
    {
      name: DOMAIN,
      status: 'verified',
      capabilities: { receiving: 'enabled', sending: 'enabled' },
    },
    { name: 'send-only.example.com', status: 'verified', capabilities: { receiving: 'disabled' } },
  ];
  const resendCalls: Seen[] = [];
  const idempotent = new Map<string, unknown>();
  let failNext: Record<string, number> = {};
  /** Resend does the work, then the answer is lost: how many times, by last path segment. */
  const lost: Record<string, number> = {};
  let sends = 0;
  // Retainer
  const kv = new Map<string, { value: unknown; revision: number }>();
  const children: { functionId: string; input: { sourceItemId: string }; dedupeKey: string }[] = [];
  const items = new Map<
    string,
    { sourceItemId: string; externalId: string; state: string; eventId: string | null }
  >();
  const events: Record<string, any>[] = [];
  const verified: unknown[] = [];
  let checkpointCalls = 0;
  let failCheckpointAt = 0;

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const apiError = (status: number, code: string) =>
    json({ error: { code, message: code } }, status);

  function addThread(inbox: string, receivedAt: string, count: number, extra: Partial<Email> = {}) {
    const thread = randomUUID();
    threads.set(thread, { inbox, receivedAt, emails: [] });
    for (let i = 0; i < count; i++) addEmail(thread, extra);
    return thread;
  }
  function addEmail(thread: string, extra: Partial<Email> = {}) {
    const record = threads.get(thread);
    if (!record) throw new Error('missing thread');
    const id = randomUUID();
    emails.set(id, {
      thread,
      id,
      direction: 'inbound',
      from: 'Dana Levi <dana@example.com>',
      to: [[...inboxes.values()].find((i) => i.id === record.inbox)?.address ?? ''],
      cc: [],
      reply_to: [],
      subject: 'Quote request',
      text: 'Could you send a quote?',
      html: null,
      attachments: [],
      received_at: record.receivedAt,
      ...extra,
    });
    record.emails.push(id);
    return id;
  }

  async function resend(url: URL, init: RequestInit | undefined): Promise<Response> {
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(headers.get('user-agent')).toBeTruthy();
    expect(init?.redirect).toBe('error');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const key = headers.get('idempotency-key');
    resendCalls.push({ method, path: url.pathname, query: url.search, key, body });
    const failure = failNext[`${method} ${url.pathname}`];
    if (failure) {
      delete failNext[`${method} ${url.pathname}`];
      return json({ message: 'sensitive provider detail' }, failure);
    }
    if (key && idempotent.has(key)) return json(idempotent.get(key));
    const remember = (value: unknown) => {
      if (key) idempotent.set(key, value);
      return json(value);
    };
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (method === 'GET' && url.pathname === '/domains')
      return json({ object: 'list', has_more: false, data: domains });
    if (parts[0] !== 'inboxes') return json({}, 404);
    if (method === 'POST' && parts.length === 1) {
      const existing = [...inboxes.values()].find((i) => i.address === body.email_address);
      if (existing) return json({ message: 'taken' }, 409);
      const inbox = { id: randomUUID(), name: body.name, address: body.email_address };
      inboxes.set(inbox.id, inbox);
      return json({ object: 'inbox', id: inbox.id });
    }
    const inbox =
      inboxes.get(parts[1] ?? '') ?? [...inboxes.values()].find((i) => i.address === parts[1]);
    if (!inbox) return json({}, 404);
    if (parts.length === 2) return json({ object: 'inbox', id: inbox.id, name: inbox.name });
    // The fake answers any inbox's nested path, so isolation is the bundle's job.
    if (parts[2] === 'threads' && parts.length === 3) {
      const all = [...threads.entries()]
        .filter(([, t]) => t.inbox === inbox.id)
        .sort((a, b) => b[1].receivedAt.localeCompare(a[1].receivedAt));
      const after = url.searchParams.get('after');
      const start = after ? all.findIndex(([id]) => id === after) + 1 : 0;
      if (after && start === 0) return json({}, 404);
      const limit = Number(url.searchParams.get('limit'));
      const page = all.slice(start, start + Math.min(limit, 2));
      return json({
        object: 'list',
        has_more: start + page.length < all.length,
        data: page.map(([id, t]) => ({ id, received_at: t.receivedAt, folder: 'inbox' })),
      });
    }
    const thread = threads.get(parts[3] ?? '');
    if (parts[2] === 'threads' && !thread) return json({}, 404);
    if (parts[2] === 'threads' && parts[4] === 'emails' && parts.length === 5 && thread) {
      const after = url.searchParams.get('after');
      const start = after ? thread.emails.indexOf(after) + 1 : 0;
      const page = thread.emails.slice(start, start + 2);
      return json({
        object: 'list',
        has_more: start + page.length < thread.emails.length,
        data: page.map((id) => {
          const { thread: _, ...email } = emails.get(id) as Email;
          return email;
        }),
      });
    }
    if (parts[2] === 'threads' && parts.length === 6) {
      const email = emails.get(parts[5] ?? '');
      if (!email) return json({}, 404);
      const { thread: _, ...shown } = email;
      return json(shown);
    }
    if (parts[2] === 'threads' && parts[6] === 'reply' && method === 'POST') {
      sends++;
      return remember({ id: randomUUID() });
    }
    if (parts[2] === 'drafts' && parts.length === 3 && method === 'POST')
      return remember({ object: 'inbox_draft', id: randomUUID() });
    if (parts[2] === 'drafts' && parts[4] === 'send' && method === 'POST') {
      sends++;
      return remember({ id: randomUUID() });
    }
    return json({}, 404);
  }

  async function retainer(url: URL, init: RequestInit | undefined): Promise<Response> {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname;
    const base = `/v1/extensions/${installationId}`;
    if (path === '/v1/me')
      return json({ workspace, actor: { type: 'integration' }, scopes: ['read', 'write'] });
    if (path === base) return json({ id: installationId, settings });
    if (path.startsWith(`${base}/runtime/kv/`)) {
      const entry = kv.get(decodeURIComponent(path.slice(`${base}/runtime/kv/`.length)));
      return json(entry ?? null);
    }
    if (path === `${base}/runtime/checkpoint`) {
      checkpointCalls++;
      if (checkpointCalls === failCheckpointAt) return apiError(503, 'unavailable');
      if (body.kv) {
        const previous = kv.get(body.kv.key);
        if ((previous?.revision ?? null) !== body.kv.expectedRevision)
          return apiError(409, 'revision_conflict');
        kv.set(body.kv.key, { value: body.kv.value, revision: (previous?.revision ?? 0) + 1 });
      }
      for (const child of body.children)
        if (!children.some((c) => c.dedupeKey === child.dedupeKey)) children.push(child);
      return json({ ids: [], revision: body.kv ? kv.get(body.kv.key)?.revision : undefined });
    }
    if (path === `${base}/source/verify`) {
      verified.push(body);
      return json({ sourceAccountId: 'account', provider: 'resend-inbox', identity: 'account' });
    }
    if (path === `${base}/source`) return json({ sourceAccountId: randomUUID() });
    if (path === `${base}/source-items/batch`) {
      return json({
        items: body.externalIds.map((externalId: string) => {
          let item = [...items.values()].find((i) => i.externalId === externalId);
          if (!item) {
            item = { sourceItemId: randomUUID(), externalId, state: 'reserved', eventId: null };
            items.set(item.sourceItemId, item);
          }
          return ['deleted', 'retracted'].includes(item.state)
            ? { externalId, code: 'source_deleted' }
            : {
                externalId,
                sourceItemId: item.sourceItemId,
                state: item.state,
                providerRevision: null,
              };
        }),
      });
    }
    if (path === `${base}/source-items` && method === 'GET') {
      const all = [...items.values()]
        .filter((i) => !['deleted', 'retracted'].includes(i.state))
        .sort((a, b) => a.sourceItemId.localeCompare(b.sourceItemId));
      const cursor = url.searchParams.get('cursor');
      const rest = cursor ? all.filter((i) => i.sourceItemId > cursor) : all;
      const limit = Number(url.searchParams.get('limit'));
      const page = rest.slice(0, limit);
      return json({
        items: page.map(({ sourceItemId, state }) => ({ sourceItemId, state })),
        nextCursor: rest.length > limit ? page.at(-1)?.sourceItemId : null,
      });
    }
    if (path.startsWith(`${base}/source-items/`)) {
      const [itemId, action] = path.slice(`${base}/source-items/`.length).split('/');
      const item = items.get(itemId ?? '');
      if (!item) return apiError(404, 'not_found');
      if (action === 'unavailable') {
        item.state = 'unavailable';
        return json({ state: 'unavailable', invalidated: {} });
      }
      return json({
        ...item,
        sourceAccountId: 'account',
        revisionId: null,
        providerRevision: null,
      });
    }
    if (path === `${base}/bindings`)
      return json({
        bindings_revision: 1,
        createPeople: 'never',
        bindings: {
          email: {
            status: 'ok',
            objects: [{ id: randomUUID(), name: 'conversation', label: 'Conversation' }],
            fields: {
              medium: {
                id: randomUUID(),
                name: 'medium',
                label: 'Medium',
                values: { email: 'email' },
              },
            },
          },
        },
      });
    if (path === `${base}/source-events` && method === 'POST') {
      events.push(body);
      const item = items.get(body.sourceItemId);
      if (item) {
        item.state = 'live';
        item.eventId = randomUUID();
      }
      return json({ sourceItemId: body.sourceItemId, eventId: item?.eventId, created: true });
    }
    return apiError(404, 'not_found');
  }

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === 'https://api.resend.com') {
      const answer = await resend(url, init);
      const phase = init?.method === 'POST' ? (url.pathname.split('/').at(-1) ?? '') : '';
      if (!lost[phase]) return answer;
      lost[phase]--;
      throw new TypeError('fetch failed');
    }
    if (url.origin === 'https://retainer.test') return retainer(url, init);
    throw new Error(`unexpected request to ${url.origin}`);
  };

  const run = (functionId: string, input: unknown = {}, runId = v7(), now = NOW) =>
    executeResendInbox(
      {
        protocolVersion: 1,
        runId,
        attempt: 1,
        installationId,
        releaseDigest: 'a'.repeat(64),
        functionId,
        input: input as Invocation['input'],
        apiOrigin: 'https://retainer.test',
        runToken: 'rt_run_resend_inbox',
        deadline: new Date(NOW + 120_000).toISOString(),
      },
      new AbortController().signal,
      transport,
      () => now,
      { replayDelaysMs: [0, 0] },
    );

  /** Drains the poll, then imports every queued child, like the queue would. */
  const callsPerPoll: number[] = [];
  async function pollUntilDone(now = NOW, maxRuns = 20) {
    callsPerPoll.length = 0;
    for (let i = 0; i < maxRuns; i++) {
      const before = resendCalls.length;
      expect(
        await run(RESEND_INBOX.poll, { scheduledAt: new Date(now).toISOString() }, v7(), now),
      ).toEqual({
        status: 'succeeded',
      });
      callsPerPoll.push(resendCalls.length - before);
      const scan = kv.get('scan')?.value as { active: unknown } | undefined;
      if (scan && scan.active === null) return i + 1;
    }
    throw new Error('poll did not finish');
  }
  async function importAll() {
    for (const child of children.splice(0))
      expect(await run(child.functionId, child.input)).toEqual({ status: 'succeeded' });
  }

  return {
    workspace,
    settings,
    inboxes,
    threads,
    emails,
    resendCalls,
    callsPerPoll,
    sends: () => sends,
    kv,
    children,
    items,
    events,
    verified,
    addThread,
    addEmail,
    run,
    pollUntilDone,
    importAll,
    setDomains: (value: unknown[]) => {
      domains = value;
    },
    failResend: (route: string, status: number) => {
      failNext[route] = status;
    },
    /** Loses the next `times` answers of `drafts`, `send` or `reply` after Resend acted. */
    loseAnswer: (phase: 'drafts' | 'send' | 'reply', times: number) => {
      lost[phase] = times;
    },
    /** Fails the n-th checkpoint from now. */
    failCheckpoint: (n: number) => {
      failCheckpointAt = checkpointCalls + n;
    },
    reset: () => {
      failNext = {};
      resendCalls.length = 0;
    },
    /** The installation's own inbox. */
    own: () => {
      const stored = kv.get('inbox')?.value as { id: string; address: string } | undefined;
      if (!stored) throw new Error('no inbox');
      return stored;
    },
  };
}
type Harness = ReturnType<typeof harness>;

/** Spec §4.5 safeguard 3 and criterion 7: only setup's three team calls leave `/inboxes/<own id>`. */
function expectOnlyOwnPaths(h: Harness) {
  const own = h.own().id;
  for (const call of h.resendCalls) {
    const allowed =
      call.path.startsWith(`/inboxes/${own}/`) ||
      (call.method === 'GET' && call.path === `/inboxes/${own}`) ||
      (call.method === 'GET' && call.path === '/domains') ||
      (call.method === 'POST' && call.path === '/inboxes') ||
      (call.method === 'GET' && call.path === `/inboxes/${encodeURIComponent(h.own().address)}`);
    expect(allowed, `${call.method} ${call.path}`).toBe(true);
  }
}

async function installed(options?: Parameters<typeof harness>[0]) {
  const h = harness(options);
  expect(await h.run(RESEND_INBOX.setup)).toEqual({ status: 'succeeded' });
  return h;
}

beforeEach(() => vi.stubEnv('RESEND_INBOX_API_KEY', KEY));
afterEach(() => vi.unstubAllEnvs());

describe('Resend Inbox manifest', () => {
  it('is a workspace source with closed tool inputs and no secret settings', () => {
    const manifest = resendInboxManifest({
      packageDigest: 'a'.repeat(64),
      handlerDigest: 'b'.repeat(64),
      runtimeContract: 1,
    });
    expect(manifest.name).toBe('resend-inbox');
    expect(manifest.connection).toBe('workspace');
    expect(manifest.source).toMatchObject({
      identity: 'account',
      verifyFunctionId: RESEND_INBOX.setup,
      scanFunctionIds: [RESEND_INBOX.poll],
      syncFunctionIds: [RESEND_INBOX.import],
    });
    expect(manifest.settings.createPeople?.default).toBe('never');
    const tools = manifest.functions.filter((fn) => fn.trigger.kind === 'tool');
    expect(tools.map((fn) => [fn.name, 'effect' in fn.trigger && fn.trigger.effect])).toEqual([
      ['inbox_info', 'read'],
      ['inbox_send_email', 'send'],
      ['inbox_reply', 'send'],
    ]);
    for (const fn of manifest.functions) {
      expect(fn.secrets).toEqual([]);
      expect(fn.inputSchema.additionalProperties).toBe(false);
      // No input names an inbox, a sender or a Resend ID.
      expect(Object.keys(fn.inputSchema.properties ?? {})).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/inbox|from|thread|email(Id)?$/i)]),
      );
    }
    expect(manifest.functions.find((fn) => fn.trigger.kind === 'schedule')?.trigger).toEqual({
      kind: 'schedule',
      cron: '* * * * *',
      timezone: 'UTC',
    });
  });
});

describe('setup', () => {
  it('creates the inbox once, stores it and verifies the source account on every rerun', async () => {
    const h = await installed();
    expect([...h.inboxes.values()]).toEqual([
      { id: h.own().id, address: `acme@${DOMAIN}`, name: `retainer:${h.workspace.id}` },
    ]);
    const create = h.resendCalls.find((c) => c.method === 'POST');
    expect(create?.body).toEqual({
      email_address: `acme@${DOMAIN}`,
      name: `retainer:${h.workspace.id}`,
      from_name: 'Acme Sales Team',
    });
    expect(h.kv.get('inbox')).toEqual({
      value: { id: h.own().id, address: `acme@${DOMAIN}` },
      revision: 1,
    });
    expect(h.verified).toEqual([{ accountId: h.own().id, sharing: 'workspace' }]);
    // Re-enable, upgrade or reinstall: same inbox, one look at it, verified again.
    h.reset();
    h.workspace.name = 'Renamed';
    expect(await h.run(RESEND_INBOX.setup)).toEqual({ status: 'succeeded' });
    expect(h.resendCalls).toMatchObject([{ method: 'GET', path: `/inboxes/${h.own().id}` }]);
    expect(h.inboxes.size).toBe(1);
    expect(h.kv.get('inbox')?.revision).toBe(1);
    expect(h.verified).toHaveLength(2);
    expectOnlyOwnPaths(h);
  });

  it('adopts its own inbox after a setup that died before storing it, and refuses anyone else’s', async () => {
    const h = harness();
    const ownName = `retainer:${h.workspace.id}`;
    h.inboxes.set('x', { id: randomUUID(), name: ownName, address: `acme@${DOMAIN}` });
    expect(await h.run(RESEND_INBOX.setup)).toEqual({ status: 'succeeded' });
    expect(h.own().id).toBe(h.inboxes.get('x')?.id);

    for (const name of ['retainer:someone-else', '']) {
      const other = harness();
      other.inboxes.set('x', { id: randomUUID(), name, address: `acme@${DOMAIN}` });
      expect(await other.run(RESEND_INBOX.setup)).toEqual({
        status: 'failed',
        code: 'address_taken',
      });
      expect(other.kv.size).toBe(0);
      expect(other.verified).toEqual([]);
    }
  });

  it('refuses an address on another domain than the team’s, and creates nothing', async () => {
    const h = harness({ address: 'acme@inbox.example.org' });
    expect(await h.run(RESEND_INBOX.setup)).toEqual({
      status: 'failed',
      code: 'domain_not_configured',
    });
    expect(h.resendCalls.map((c) => c.method)).toEqual(['GET']);
    expect(h.kv.size).toBe(0);
  });

  it('never moves an installation with an inbox to another address', async () => {
    const h = await installed();
    h.settings.address = `other@${DOMAIN}`;
    h.reset();
    expect(await h.run(RESEND_INBOX.setup)).toEqual({
      status: 'failed',
      code: 'address_permanent',
    });
    expect(h.resendCalls.map((c) => c.method)).toEqual(['GET']);
    expect(h.inboxes.size).toBe(1);
  });

  it('replaces an inbox deleted at Resend, keeping the source account', async () => {
    const h = await installed();
    const first = h.own();
    h.addThread(first.id, new Date(NOW - 60_000).toISOString(), 1);
    await h.pollUntilDone();
    await h.importAll();
    for (const address of [`other@${DOMAIN}`, `other@${DOMAIN}`]) {
      const before = h.own().id;
      h.inboxes.delete(before);
      h.threads.clear();
      h.settings.address = address;
      expect(await h.run(RESEND_INBOX.setup)).toEqual({ status: 'succeeded' });
      expect(h.own()).toEqual({ id: expect.any(String), address, account: first.id });
      expect(h.own().id).not.toBe(before);
      expect(h.inboxes.size).toBe(1);
    }
    expect(h.verified).toEqual(Array(3).fill({ accountId: first.id, sharing: 'workspace' }));
    // The saved scan position belongs to the old inbox; new mail is still found.
    h.addThread(h.own().id, new Date(NOW + 60_000).toISOString(), 1);
    await h.pollUntilDone(NOW + 120_000);
    await h.importAll();
    expect(h.events).toHaveLength(2);
  });

  it('finishes a replacement that died before storing the new inbox', async () => {
    const h = await installed();
    const first = h.own();
    h.inboxes.delete(first.id);
    h.failCheckpoint(1);
    await expect(h.run(RESEND_INBOX.setup)).rejects.toMatchObject({ code: 'api_unavailable' });
    expect(h.own()).toEqual(first);
    expect(await h.run(RESEND_INBOX.setup)).toEqual({ status: 'succeeded' });
    expect([...h.inboxes.keys()]).toEqual([h.own().id]);
    expect(h.own()).toMatchObject({ address: first.address, account: first.id });
  });

  it('converges on one new inbox when two setups replace it at once', async () => {
    const h = await installed();
    const first = h.own();
    h.inboxes.delete(first.id);
    h.reset();
    expect(await Promise.all([h.run(RESEND_INBOX.setup), h.run(RESEND_INBOX.setup)])).toEqual([
      { status: 'succeeded' },
      { status: 'succeeded' },
    ]);
    // Both tried to create it; the loser adopted the winner's.
    expect(h.resendCalls.filter((c) => c.method === 'POST')).toHaveLength(2);
    expect([...h.inboxes.keys()]).toEqual([h.own().id]);
    expect(h.own().account).toBe(first.id);
    expect(h.kv.get('inbox')?.revision).toBe(2);
    expect(h.verified.slice(1)).toEqual(
      Array(2).fill({ accountId: first.id, sharing: 'workspace' }),
    );
  });

  it('replaces nothing when Resend does not say the inbox is gone', async () => {
    for (const status of [401, 403, 429, 500]) {
      const h = await installed();
      const first = h.own();
      h.settings.address = `other@${DOMAIN}`;
      h.reset();
      h.failResend(`GET /inboxes/${first.id}`, status);
      expect((await h.run(RESEND_INBOX.setup)).status).not.toBe('succeeded');
      expect(h.resendCalls.map((c) => c.method)).toEqual(['GET']);
      expect(h.own()).toEqual(first);
    }
  });

  it('uses the inbox. domain in a team that also receives its own mail', async () => {
    const h = harness();
    h.setDomains(
      ['mail.example.com', 'Inbox.example.com', 'notinbox.example.com'].map((name) => ({
        name,
        status: 'verified',
        capabilities: { receiving: 'enabled' },
      })),
    );
    expect(await h.run(RESEND_INBOX.setup)).toEqual({ status: 'succeeded' });
    expect(h.kv.get('inbox')?.value).toMatchObject({ address: 'acme@inbox.example.com' });
  });

  it('needs exactly one usable receiving domain and reports the plan limit', async () => {
    const receiving = (name: string) => ({
      name,
      status: 'verified',
      capabilities: { receiving: 'enabled' },
    });
    for (const domains of [
      [],
      [{ ...receiving(DOMAIN), status: 'pending' }],
      [receiving('mail.example.com')],
      [receiving('a.example.com'), receiving('b.example.com')],
      [receiving('inbox.example.com'), receiving('inbox.example.org')],
      // Never the team's own mail domain when the inbox. one stops working or is gone.
      [receiving('mail.example.com'), { ...receiving('inbox.example.com'), status: 'failed' }],
      [
        receiving('mail.example.com'),
        { ...receiving('inbox.example.com'), capabilities: { receiving: 'disabled' } },
      ],
      [
        receiving('mail.example.com'),
        { ...receiving('example.com'), capabilities: { receiving: 'disabled' } },
      ],
    ]) {
      const h = harness();
      h.setDomains(domains);
      expect(await h.run(RESEND_INBOX.setup)).toEqual({
        status: 'failed',
        code: 'domain_not_configured',
      });
      expect(h.resendCalls.map((c) => c.method)).toEqual(['GET']);
    }
    const h = harness();
    h.failResend('POST /inboxes', 403);
    expect(await h.run(RESEND_INBOX.setup)).toEqual({ status: 'failed', code: 'inbox_limit' });
  });

  it('fails provider_not_configured without the operator key, before any request', async () => {
    const h = await installed();
    vi.stubEnv('RESEND_INBOX_API_KEY', ' ');
    h.reset();
    for (const [fn, input] of [
      [RESEND_INBOX.setup, {}],
      [RESEND_INBOX.poll, { scheduledAt: new Date(NOW).toISOString() }],
      [RESEND_INBOX.send, { to: 'dana@example.com', subject: 'Hi', body: 'Hello' }],
      [RESEND_INBOX.reply, { replyReference: randomUUID(), body: 'Hello' }],
    ] as const)
      expect(await h.run(fn, input)).toEqual({ status: 'failed', code: 'provider_not_configured' });
    expect(h.resendCalls).toEqual([]);
    // The address needs no key.
    expect(await h.run(RESEND_INBOX.info)).toEqual({
      status: 'succeeded',
      output: { address: `acme@${DOMAIN}` },
    });
  });

  it('never puts the key or a Resend answer in a result', async () => {
    const h = harness();
    h.failResend('GET /domains', 401);
    const result = await h.run(RESEND_INBOX.setup);
    expect(result).toEqual({ status: 'failed', code: 'provider_unauthorized' });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain('sensitive');
  });
});

describe('polling', () => {
  it('imports an empty inbox with one Resend request per poll', async () => {
    const h = await installed();
    h.reset();
    expect(await h.pollUntilDone()).toBe(1);
    expect(h.resendCalls).toHaveLength(1);
    h.reset();
    await h.pollUntilDone(NOW + 60_000);
    expect(h.resendCalls).toHaveLength(1);
    expectOnlyOwnPaths(h);
  });

  it('pages long threads across runs within the budget and reserves each email once', async () => {
    const h = await installed();
    const inbox = h.own().id;
    // Three threads; one longer than the ten-page budget (2 emails per fake page).
    const long = h.addThread(inbox, '2026-12-11T11:00:00.000Z', 23);
    h.addThread(inbox, '2026-12-11T10:00:00.000Z', 1);
    h.addThread(inbox, '2026-12-11T10:00:00.000Z', 2);
    h.reset();
    const runs = await h.pollUntilDone();
    expect(runs).toBeGreaterThan(1);
    expect(Math.max(...h.callsPerPoll)).toBe(10);
    expect(h.children).toHaveLength(26);
    expect(new Set(h.children.map((c) => c.input.sourceItemId)).size).toBe(26);
    expect(h.items.size).toBe(26);
    expect([...h.items.values()].filter((i) => i.externalId.startsWith(`${long}:`))).toHaveLength(
      23,
    );
    await h.importAll();
    expect(h.events).toHaveLength(26);
    expectOnlyOwnPaths(h);
  });

  it('reads more than four busy conversations in one poll', async () => {
    const h = await installed();
    const inbox = h.own().id;
    // Three list pages (2 threads per fake page) and five threads.
    for (let i = 0; i < 5; i++) h.addThread(inbox, '2026-12-11T11:59:00.000Z', 1);
    h.reset();
    expect(await h.pollUntilDone()).toBe(1);
    expect(h.children).toHaveLength(5);
    h.reset();
    await h.pollUntilDone(NOW + 60_000);
    expect(h.resendCalls.filter((call) => call.path.endsWith('/emails'))).toHaveLength(0);
  });

  it('reads a reply that arrives after the thread was listed during a multi-run poll', async () => {
    const h = await installed();
    const thread = h.addThread(h.own().id, '2026-12-11T11:59:00.000Z', 19);
    await h.run(RESEND_INBOX.poll, { scheduledAt: '' });
    expect(h.children).toHaveLength(18);
    const listed = h.threads.get(thread);
    if (!listed) throw new Error('Missing thread');
    listed.receivedAt = '2026-12-11T12:00:30.000Z';
    const reply = h.addEmail(thread, { received_at: listed.receivedAt });
    // Newest first: the cursor has already passed where this reply belongs.
    listed.emails.pop();
    listed.emails.unshift(reply);
    await h.pollUntilDone();
    await h.importAll();
    expect(h.events).toHaveLength(19);
    h.reset();
    await h.pollUntilDone(NOW + 60_000);
    expect(h.children).toHaveLength(1);
    expect(h.resendCalls.some((call) => call.path.includes(thread))).toBe(true);
    await h.importAll();
    expect(h.events).toHaveLength(20);
  });

  it('picks up a new reply in a months-old thread and skips what is already imported', async () => {
    const h = await installed();
    const inbox = h.own().id;
    const old = h.addThread(inbox, '2026-08-01T09:00:00.000Z', 2);
    const july = h.addThread(inbox, '2026-07-01T09:00:00.000Z', 1);
    await h.pollUntilDone();
    await h.importAll();
    expect(h.events).toHaveLength(3);
    // A reply arrives later: the thread's latest activity moves to now.
    const thread = h.threads.get(old);
    if (thread) thread.receivedAt = '2026-12-11T12:00:30.000Z';
    h.addEmail(old, { received_at: '2026-12-11T12:00:30.000Z' });
    h.reset();
    await h.pollUntilDone(NOW + 60_000);
    // Only the new email is queued; the July thread is below the floor and is not paged.
    expect(h.children).toHaveLength(1);
    expect(h.resendCalls.filter((c) => c.path.includes(july))).toEqual([]);
    await h.importAll();
    expect(h.events).toHaveLength(4);
  });

  it('retries an interrupted page on a thread previously read during the overlap', async () => {
    const h = await installed();
    const inbox = h.own().id;
    const id = h.addThread(inbox, '2026-12-11T11:59:00.000Z', 2);
    await h.pollUntilDone();
    await h.importAll();
    h.reset();
    const thread = h.threads.get(id);
    if (!thread) throw new Error('Missing thread');
    thread.receivedAt = '2026-12-11T12:00:20.000Z';
    h.addEmail(id);
    h.failResend(`GET /inboxes/${inbox}/threads/${id}/emails`, 503);
    expect(await h.run(RESEND_INBOX.poll, { scheduledAt: '' })).toMatchObject({
      status: 'retry',
      code: 'provider_unavailable',
    });
    await h.pollUntilDone(NOW + 60_000);
    expect(h.children).toHaveLength(1);
    await h.importAll();
    expect(h.events).toHaveLength(3);
  });

  it('keeps the same child keys when a checkpoint is lost after reservation', async () => {
    const h = await installed();
    h.addThread(h.own().id, '2026-12-11T11:00:00.000Z', 2);
    // The recovery pass and list page are saved; the email page's checkpoint fails after its reservation.
    h.failCheckpoint(3);
    await expect(h.run(RESEND_INBOX.poll, { scheduledAt: '' })).rejects.toMatchObject({
      name: 'RetryLater',
    });
    expect(h.items.size).toBe(2);
    expect(h.children).toEqual([]);
    await h.pollUntilDone();
    expect(h.children).toHaveLength(2);
    // Keys come from the saved scan and the item, so a replayed page queues the same jobs.
    expect(h.children.map((c) => c.dedupeKey)).toEqual(
      h.children.map((c) =>
        expect.stringMatching(new RegExp(`^import:[0-9a-f-]{36}:${c.input.sourceItemId}$`)),
      ),
    );
    expect(h.items.size).toBe(2);
    await h.importAll();
    expect(h.events).toHaveLength(2);
  });

  it('queues imports again that a disable or upgrade cancelled, a bounded pass per poll', async () => {
    const h = await installed();
    h.addThread(h.own().id, '2026-12-11T01:00:00.000Z', 450);
    await h.pollUntilDone(NOW, 80);
    // One email is imported; the other queued imports die with the old generation.
    const [done] = h.children.splice(0);
    if (!done) throw new Error('missing child');
    await h.run(done.functionId, done.input);
    const later = NOW + 3_600_000;
    await h.pollUntilDone(later);
    expect(h.children).toEqual([]);

    expect(await h.run(RESEND_INBOX.setup)).toEqual({ status: 'succeeded' });
    h.reset();
    await h.pollUntilDone(later + 60_000);
    expect(h.children.length).toBeGreaterThanOrEqual(399);
    expect(h.children.length).toBeLessThanOrEqual(400);
    // Recovery is local: the poll still costs one Resend request.
    expect(h.resendCalls).toHaveLength(1);
    await h.pollUntilDone(later + 120_000);
    expect(h.children).toHaveLength(449);
    expect(h.children.some((c) => c.input.sourceItemId === done.input.sourceItemId)).toBe(false);
    await h.importAll();
    expect(h.events).toHaveLength(450);
  });

  it('tries an import that failed for good again a day later', async () => {
    const h = await installed();
    h.addThread(h.own().id, '2026-12-11T01:00:00.000Z', 1);
    await h.pollUntilDone();
    h.children.splice(0);
    const day = 24 * 3_600_000;
    await h.pollUntilDone(NOW + day - 60_000);
    expect(h.children).toEqual([]);
    await h.pollUntilDone(NOW + day);
    await h.importAll();
    expect(h.events).toHaveLength(1);
  });

  it('rescans from the floor when the thread cursor becomes invalid', async () => {
    const h = await installed();
    const inbox = h.own().id;
    for (let i = 0; i < 10; i++) h.addThread(inbox, `2026-12-11T0${i}:00:00.000Z`, 1);
    // One run stops within the budget, with a list cursor saved.
    await h.run(RESEND_INBOX.poll, { scheduledAt: '' });
    const scan = h.kv.get('scan')?.value as { active: { listAfter: string } };
    h.threads.delete(scan.active.listAfter);
    await h.pollUntilDone();
    expect(h.items.size).toBe(9);
  });
});

describe('importing', () => {
  it('stores one event per email with the header, participants and reply reference', async () => {
    const h = await installed();
    const own = h.own();
    const thread = h.addThread(own.id, '2026-12-11T09:14:03.000Z', 1, {
      from: '"Dana Levi" <Dana@Example.com>',
      to: [own.address, 'Partner <partner@example.org>'],
      cc: ['not-an-address', `Self <${own.address.toUpperCase()}>`],
      attachments: [
        { filename: 'quote.pdf', size: 186_368 },
        { filename: 'logo.png', size: 4096 },
      ],
    });
    await h.pollUntilDone();
    await h.importAll();
    const [event] = h.events;
    const item = [...h.items.values()][0];
    expect(item?.externalId.startsWith(`${thread}:`)).toBe(true);
    expect(event).toMatchObject({
      sourceItemId: item?.sourceItemId,
      expectedRevisionId: null,
      outbound: false,
      event: {
        binding: 'email',
        title: 'Quote request',
        occurredAt: '2026-12-11T09:14:03.000Z',
        fields: { medium: 'email' },
        participants: [
          { email: 'dana@example.com', name: 'Dana Levi', contacted: false },
          { email: 'partner@example.org', name: 'Partner', contacted: false },
        ],
      },
    });
    expect(event?.event.content).toBe(
      [
        `Reply reference: ${item?.sourceItemId}`,
        'From: "Dana Levi" <Dana@Example.com>',
        `To: ${own.address}, Partner <partner@example.org>`,
        `Cc: not-an-address, Self <${own.address.toUpperCase()}>`,
        'Reply goes to: "Dana Levi" <Dana@Example.com>',
        'Date: 2026-12-11T09:14:03.000Z',
        'Direction: inbound',
        'Attachments: quote.pdf (182 KB), logo.png (4 KB)',
        '',
        'Could you send a quote?',
      ].join('\n'),
    );
  });

  it('imports HTML-only, attachment-only, long subjects and huge recipient lists', async () => {
    const h = await installed();
    const own = h.own();
    const many = Array.from({ length: 250 }, (_, i) => `p${i}@example.com`);
    h.addThread(own.id, '2026-12-11T09:00:00.000Z', 1, {
      text: null,
      html: '<html><head><style>x{}</style></head><body><p>Hi&nbsp;there &amp; welcome</p><script>alert(1)</script><img src="https://tracker.example/x.png"></body></html>',
    });
    h.addThread(own.id, '2026-12-11T08:00:00.000Z', 1, {
      text: null,
      html: null,
      subject: null,
      attachments: [{ filename: 'scan.pdf', size: null }],
    });
    h.addThread(own.id, '2026-12-11T07:00:00.000Z', 1, {
      subject: 's'.repeat(501),
      direction: 'outbound',
      from: own.address,
      to: many,
      reply_to: null as unknown as string[],
    });
    await h.pollUntilDone();
    await h.importAll();
    const [html, bare, big] = [...h.events].sort((a, b) =>
      b.event.occurredAt.localeCompare(a.event.occurredAt),
    );
    expect(html?.event.content.endsWith('\n\nHi there & welcome')).toBe(true);
    expect(html?.event.content).not.toContain('alert');
    expect(html?.event.content).not.toContain('tracker');
    expect(bare?.event.title).toBe('(no subject)');
    expect(bare?.event.content).toContain('Attachments: scan.pdf');
    expect(big?.event.title).toHaveLength(500);
    expect(big?.event.participants).toHaveLength(200);
    expect(big?.event.participants.every((p: { contacted: boolean }) => p.contacted)).toBe(true);
    expect(big?.event.content).toContain(`Reply goes to: ${many.join(', ')}`);
    expect(big?.event.content).toContain('Direction: outbound');
  });

  it('cuts the whole content at the event limit', () => {
    const email = resendEmail.parse({
      id: randomUUID(),
      direction: 'inbound',
      from: 'a@example.com',
      to: ['b@example.com'],
      text: 'x'.repeat(EVENT_CONTENT_MAX),
      received_at: '2026-12-11T09:00:00Z',
    });
    expect(emailContent(email, randomUUID())).toHaveLength(EVENT_CONTENT_MAX);
  });

  it('marks an email Resend no longer has as unavailable', async () => {
    const h = await installed();
    const thread = h.addThread(h.own().id, '2026-12-11T09:00:00.000Z', 1);
    await h.pollUntilDone();
    for (const id of h.threads.get(thread)?.emails ?? []) h.emails.delete(id);
    const [child] = h.children;
    expect(await h.run(RESEND_INBOX.import, child?.input)).toEqual({
      status: 'failed',
      code: 'email_unavailable',
    });
    expect([...h.items.values()][0]?.state).toBe('unavailable');
  });
});

describe('address and body helpers', () => {
  it('parses display names and rejects what the importer would refuse', () => {
    expect(parseAddress('Dana Levi <DANA@example.com>')).toEqual({
      email: 'dana@example.com',
      name: 'Dana Levi',
    });
    expect(parseAddress('dana@example.com')).toEqual({ email: 'dana@example.com' });
    expect(parseAddress('undisclosed-recipients:;')).toBeNull();
    expect(parseAddress(`${'a'.repeat(320)}@example.com`)).toBeNull();
    expect(parseAddress(`${'N'.repeat(300)} <n@example.com>`)?.name).toHaveLength(200);
  });
  it('dedupes participants and keeps the inbox itself out', () => {
    const email = resendEmail.parse({
      id: randomUUID(),
      direction: 'inbound',
      from: 'Dana <dana@example.com>',
      to: ['acme@inbox.example.com', 'dana@example.com'],
      cc: ['DANA@example.com'],
      received_at: '2026-12-11T09:00:00Z',
    });
    expect(emailParticipants(email, 'ACME@inbox.example.com')).toEqual([
      { email: 'dana@example.com', name: 'Dana', contacted: false },
    ]);
  });
  it('turns HTML into inert text', () => {
    expect(htmlText('<div>One<br>Two</div><p>&#x1F600; &lt;b&gt;</p>')).toBe('One\nTwo\n\n😀 <b>');
    expect(
      htmlText(
        '<head><title>T</title></head><h1>Big&nbsp;news &mdash; today</h1><a href="https://x.example/track">Open</a>',
      ),
    ).toBe('Big news — today\n\nOpen');
  });
  it('reads a UUIDv7 creation time', () => {
    expect(uuidv7Time(v7(NOW))).toBe(NOW);
    expect(uuidv7Time(randomUUID())).toBeNull();
  });
});

describe('sending', () => {
  async function withMail() {
    const h = await installed();
    const thread = h.addThread(h.own().id, '2026-12-11T09:00:00.000Z', 1);
    await h.pollUntilDone();
    await h.importAll();
    const item = [...h.items.values()][0];
    if (!item) throw new Error('missing item');
    h.reset();
    return { h, thread, reference: item.sourceItemId };
  }

  it('sends new mail as a draft, then sends it, with stable keys from the job', async () => {
    const h = await installed();
    h.reset();
    const runId = v7();
    const input = { to: 'dana@example.com', subject: 'Your quote', body: 'Attached below.' };
    const first = await h.run(RESEND_INBOX.send, input, runId);
    expect(first).toMatchObject({
      status: 'succeeded',
      output: { from: `acme@${DOMAIN}`, emailId: expect.any(String) },
    });
    expect(h.resendCalls.map((c) => [c.method, c.path, c.key])).toEqual([
      ['POST', `/inboxes/${h.own().id}/drafts`, `retainer-resend-inbox:${runId}:draft`],
      [
        'POST',
        expect.stringMatching(new RegExp(`^/inboxes/${h.own().id}/drafts/.+/send$`)),
        `retainer-resend-inbox:${runId}:send`,
      ],
    ]);
    expect(h.resendCalls[0]?.body).toEqual({
      to: ['dana@example.com'],
      subject: 'Your quote',
      text: 'Attached below.',
    });
    // The same job run again reuses its keys: still one delivered email.
    expect(await h.run(RESEND_INBOX.send, input, runId)).toEqual(first);
    expect(h.sends()).toBe(1);
    expectOnlyOwnPaths(h);
  });

  it('adds right-to-left HTML to Hebrew mail and replies, next to the plain text', async () => {
    const { h, reference } = await withMail();
    const body = 'שלום דנה,\nSee <you> soon\n03-6308888';
    const html =
      '<div dir="rtl" style="white-space:pre-wrap"><div dir="rtl">שלום דנה,</div>' +
      '<div dir="ltr">See &lt;you&gt; soon</div><div dir="rtl">03-6308888</div></div>';
    await h.run(RESEND_INBOX.send, { to: 'dana@example.com', subject: 'היי', body });
    await h.run(RESEND_INBOX.reply, { replyReference: reference, body });
    expect(h.resendCalls.map((c) => c.body).filter(Boolean)).toEqual([
      { to: ['dana@example.com'], subject: 'היי', text: body, html },
      { text: body, html },
    ]);
  });

  it('sends a designed copy as given, next to the plain text', async () => {
    const h = await installed();
    h.reset();
    const body = 'שלום דנה,\nהצעת הטיפול: https://example.com/p/1';
    const html = '<p dir="rtl">שלום דנה, <a href="https://example.com/p/1">הצעת הטיפול</a></p>\n';
    await h.run(RESEND_INBOX.send, { to: 'dana@example.com', subject: 'היי', body, html });
    expect(h.resendCalls.map((c) => c.body).filter(Boolean)).toEqual([
      { to: ['dana@example.com'], subject: 'היי', text: body, html },
    ]);
  });

  it('refuses a job older than the key window with no Resend request', async () => {
    const h = await installed();
    h.reset();
    const old = v7(NOW - 23 * 3_600_000 - 1);
    expect(
      await h.run(RESEND_INBOX.send, { to: 'dana@example.com', subject: 'Hi', body: 'x' }, old),
    ).toEqual({ status: 'failed', code: 'unknown_outcome' });
    expect(
      await h.run(RESEND_INBOX.reply, { replyReference: randomUUID(), body: 'x' }, old),
    ).toEqual({ status: 'failed', code: 'unknown_outcome' });
    expect(h.resendCalls).toEqual([]);
  });

  it('validates input and names no provider ID', async () => {
    const h = await installed();
    h.reset();
    for (const input of [
      { to: 'dana@example.com', subject: 'Two\nlines', body: 'x' },
      { to: 'dana@example.com, eve@example.com', subject: 'Hi', body: 'x' },
      { to: 'dana@example.com', subject: 'Hi', body: 'x', inboxId: h.own().id },
      { to: 'dana@example.com', subject: 's'.repeat(501), body: 'x' },
      { to: 'dana@example.com', subject: 'Hi', html: '<p>x</p>' },
      { to: 'dana@example.com', subject: 'Hi', body: 'x', html: ' ' },
      { to: 'dana@example.com', subject: 'Hi', body: 'x', html: 'x'.repeat(24_001) },
    ])
      expect(await h.run(RESEND_INBOX.send, input)).toEqual({
        status: 'failed',
        code: 'invalid_input',
      });
    expect(h.resendCalls).toEqual([]);
  });

  it('reports a refused send with a fixed reason', async () => {
    const h = await installed();
    h.failResend(`POST /inboxes/${h.own().id}/drafts`, 422);
    expect(
      await h.run(RESEND_INBOX.send, { to: 'dana@example.com', subject: 'Hi', body: 'x' }),
    ).toEqual({ status: 'failed', code: 'send_failed' });
  });

  it.each(['drafts', 'send'] as const)(
    'delivers one email when the answer to %s is lost',
    async (phase) => {
      const h = await installed();
      h.loseAnswer(phase, 2);
      expect(
        await h.run(RESEND_INBOX.send, { to: 'dana@example.com', subject: 'Hi', body: 'x' }),
      ).toMatchObject({ status: 'succeeded' });
      expect(h.sends()).toBe(1);
    },
  );

  it('delivers one reply when its answer is lost, and says unknown when none arrives', async () => {
    const { h, reference } = await withMail();
    h.loseAnswer('reply', 1);
    const input = { replyReference: reference, body: 'Sure.' };
    expect(await h.run(RESEND_INBOX.reply, input)).toMatchObject({ status: 'succeeded' });
    expect(h.sends()).toBe(1);
    h.reset();
    h.loseAnswer('reply', 3);
    expect(await h.run(RESEND_INBOX.reply, input)).toEqual({
      status: 'failed',
      code: 'unknown_outcome',
    });
    expect(h.resendCalls).toHaveLength(3);
    expect(new Set(h.resendCalls.map((c) => c.key)).size).toBe(1);
    expect(h.sends()).toBe(2);
  });

  it('replays nothing when too little of the run is left', async () => {
    const { h, reference } = await withMail();
    h.loseAnswer('reply', 1);
    expect(
      await h.run(
        RESEND_INBOX.reply,
        { replyReference: reference, body: 'Sure.' },
        v7(),
        NOW + 100_000,
      ),
    ).toEqual({ status: 'failed', code: 'unknown_outcome' });
    expect(h.resendCalls).toHaveLength(1);
  });

  it('replies in the thread named by its own reference, once per job', async () => {
    const { h, thread, reference } = await withMail();
    const runId = v7();
    const result = await h.run(
      RESEND_INBOX.reply,
      { replyReference: reference, body: 'Sure.' },
      runId,
    );
    expect(result).toMatchObject({ status: 'succeeded', output: { from: `acme@${DOMAIN}` } });
    const email = h.threads.get(thread)?.emails[0];
    expect(h.resendCalls.map((c) => [c.method, c.path, c.key, c.body])).toEqual([
      [
        'POST',
        `/inboxes/${h.own().id}/threads/${thread}/emails/${email}/reply`,
        `retainer-resend-inbox:${runId}:reply`,
        { text: 'Sure.' },
      ],
    ]);
    expect(
      await h.run(RESEND_INBOX.reply, { replyReference: reference, body: 'Sure.' }, runId),
    ).toEqual(result);
    expect(h.sends()).toBe(1);
  });

  it('refuses a reference that is not a live email of this inbox, before any Resend call', async () => {
    const { h, reference } = await withMail();
    expect(await h.run(RESEND_INBOX.reply, { replyReference: randomUUID(), body: 'x' })).toEqual({
      status: 'failed',
      code: 'not_in_inbox',
    });
    const item = h.items.get(reference);
    if (item) item.state = 'reserved';
    expect(await h.run(RESEND_INBOX.reply, { replyReference: reference, body: 'x' })).toEqual({
      status: 'failed',
      code: 'not_in_inbox',
    });
    expect(
      await h.run(RESEND_INBOX.reply, {
        replyReference: reference,
        body: 'x',
        threadId: randomUUID(),
      }),
    ).toEqual({ status: 'failed', code: 'invalid_input' });
    expect(h.resendCalls).toEqual([]);
  });
});
