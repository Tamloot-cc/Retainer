import { randomUUID } from 'node:crypto';
import { executeResendInbox } from '@retainer/runner/resend-inbox';
import { RESEND_INBOX, resendInboxManifest } from '@retainer/runner/resend-inbox-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { VERSION } from '../../src/version.js';
import { ExecutionRegistry, ExtensionExecutor } from '../../src/worker/extensions.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { testRunTokens } from '../helpers/model.js';

const db = useTestDatabase();
const DOMAIN = 'inbox.retainer.test';
const ORIGIN = 'https://retainer.test';

type Email = {
  id: string;
  direction: 'inbound' | 'outbound';
  from: string;
  to: string[];
  cc: string[];
  reply_to: string[];
  subject: string;
  text: string;
  html: null;
  attachments: [];
  received_at: string;
};
type Call = { method: string; path: string; key: string | null };

/**
 * One Resend team shared by every workspace of the deployment. Like the real
 * key, it answers any inbox's nested paths: isolation is the bundle's job
 * (spec §4.5, criterion 6).
 */
function fakeResend() {
  const inboxes = new Map<string, { id: string; name: string; address: string }>();
  const threads = new Map<string, { inbox: string; emails: Email[] }>();
  const calls: Call[] = [];
  const replayed = new Map<string, unknown>();
  /** Sends and replies whose answer is lost after Resend delivered. */
  const lost = { answers: 0 };
  const drafts = new Map<string, { inbox: string; to: string[]; subject: string; text: string }>();
  const latest = (thread: { emails: Email[] }) => thread.emails.at(-1)?.received_at ?? '';
  const inboxOf = (key: string) =>
    inboxes.get(key) ?? [...inboxes.values()].find((i) => i.address === key);
  const emailIn = (threadId: string, emailId: string) => {
    // Deliberately ignores which inbox the path named.
    return threads.get(threadId)?.emails.find((e) => e.id === emailId);
  };
  function deliver(inbox: string, email: Omit<Email, 'id' | 'received_at'>, thread?: string) {
    const id = thread ?? randomUUID();
    const record = threads.get(id) ?? { inbox, emails: [] };
    const stored = { ...email, id: randomUUID(), received_at: new Date().toISOString() };
    record.emails.push(stored);
    threads.set(id, record);
    return { thread: id, email: stored.id };
  }
  async function handle(url: URL, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer team-key');
    const key = headers.get('idempotency-key');
    calls.push({ method, path: url.pathname, key });
    if (key && replayed.has(key)) return Response.json(replayed.get(key));
    const remember = (value: unknown) => {
      if (key) replayed.set(key, value);
      return Response.json(value);
    };
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (url.pathname === '/domains')
      return Response.json({
        data: [{ name: DOMAIN, status: 'verified', capabilities: { receiving: 'enabled' } }],
        has_more: false,
      });
    if (method === 'POST' && url.pathname === '/inboxes') {
      if ([...inboxes.values()].some((i) => i.address === body.email_address))
        return Response.json({}, { status: 409 });
      const inbox = { id: randomUUID(), name: body.name, address: body.email_address };
      inboxes.set(inbox.id, inbox);
      return Response.json({ object: 'inbox', id: inbox.id });
    }
    const inbox = inboxOf(parts[1] ?? '');
    if (!inbox) return Response.json({}, { status: 404 });
    if (parts.length === 2) return Response.json({ id: inbox.id, name: inbox.name });
    if (parts[2] === 'threads' && parts.length === 3)
      return Response.json({
        has_more: false,
        data: [...threads.entries()]
          .filter(([, t]) => t.inbox === inbox.id)
          .sort((a, b) => latest(b[1]).localeCompare(latest(a[1])))
          .map(([id, t]) => ({ id, received_at: latest(t) })),
      });
    if (parts[2] === 'threads' && parts[4] === 'emails' && parts.length === 5)
      return Response.json({
        has_more: false,
        data: (threads.get(parts[3] ?? '')?.emails ?? []).map(({ id }) => ({ id })),
      });
    if (parts[2] === 'threads' && parts.length === 6) {
      const email = emailIn(parts[3] ?? '', parts[5] ?? '');
      return email ? Response.json(email) : Response.json({}, { status: 404 });
    }
    if (parts[2] === 'threads' && parts[6] === 'reply') {
      const original = emailIn(parts[3] ?? '', parts[5] ?? '');
      if (!original) return Response.json({}, { status: 404 });
      const sent = deliver(
        inbox.id,
        {
          direction: 'outbound',
          from: inbox.address,
          to: original.direction === 'inbound' ? [original.from] : original.to,
          cc: [],
          reply_to: [],
          subject: `Re: ${original.subject}`,
          text: body.text,
          html: null,
          attachments: [],
        },
        parts[3],
      );
      return remember({ id: sent.email });
    }
    if (parts[2] === 'drafts' && parts.length === 3) {
      const id = randomUUID();
      drafts.set(id, { inbox: inbox.id, ...body });
      return remember({ id });
    }
    if (parts[2] === 'drafts' && parts[4] === 'send') {
      const draft = drafts.get(parts[3] ?? '');
      if (!draft) return Response.json({}, { status: 404 });
      const sent = deliver(inbox.id, {
        direction: 'outbound',
        from: inbox.address,
        to: draft.to,
        cc: [],
        reply_to: [],
        subject: draft.subject,
        text: draft.text,
        html: null,
        attachments: [],
      });
      return remember({ id: sent.email });
    }
    return Response.json({}, { status: 404 });
  }
  async function flaky(url: URL, init?: RequestInit) {
    const answer = await handle(url, init);
    if (!lost.answers || !/\/(send|reply)$/.test(url.pathname)) return answer;
    lost.answers--;
    throw new TypeError('fetch failed');
  }
  return { inboxes, threads, calls, lost, deliver, handle: flaky };
}

beforeEach(() => vi.stubEnv('RESEND_INBOX_API_KEY', 'team-key'));
afterEach(() => vi.unstubAllEnvs());

/** Holds the first two callers until both have arrived; later ones pass. */
function meetingPoint() {
  let arrived = 0;
  let open = () => {};
  const both = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    if (++arrived === 2) open();
    return both;
  };
}

/** `overlapSetup` runs each setup twice at once, both seeing no stored inbox. */
async function deployment(options: { overlapSetup?: boolean } = {}) {
  const manifest = resendInboxManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    serverRange: `=${VERSION}`,
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const release = catalog.get(manifest.universalId, manifest.version);
  const activation = new Set([release.digest]);
  const { tokens } = await testRunTokens();
  const app = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: activation,
    runTokens: tokens,
  });
  const resend = fakeResend();
  const bothRead = meetingPoint();
  const setups: unknown[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === 'https://api.resend.com') return resend.handle(url, init);
    if (url.origin === ORIGIN) {
      const answer = await app.inProcessFetch(url, init);
      if (options.overlapSetup && url.pathname.endsWith('/runtime/kv/inbox')) await bothRead();
      return answer;
    }
    throw new Error(`unexpected request to ${url.origin}`);
  };
  const executor = new ExtensionExecutor({
    sql: app.sql,
    discoverySql: db.owner,
    catalog,
    tokens,
    activation,
    apiOrigin: ORIGIN,
    owner: 'resend-inbox-test',
    registry: new ExecutionRegistry(
      manifest.functions.map((fn) => ({
        registrationId: manifest.universalId,
        releaseDigest: release.digest,
        functionId: fn.universalId,
        handlerDigest: fn.handlerDigest,
        packageDigest: manifest.packageDigest,
        runtimeVersion: 'node24',
        driverTarget: 'resend-inbox',
      })),
    ),
    driver: {
      invoke: async (_executable, invocation, signal) => {
        const run = () => executeResendInbox(invocation, signal, transport);
        if (!options.overlapSetup || invocation.functionId !== RESEND_INBOX.setup) return run();
        const both = await Promise.all([run(), run()]);
        setups.push(...both);
        return both[0];
      },
    },
  });
  const queue = executor.queue;

  async function workspace(name: string) {
    const { workspace, keys } = await app.setupWorkspace(
      { name },
      { admin: { actor: { type: 'user', id: `admin-${randomUUID()}` }, scopes: ['admin'] } },
    );
    const install = {
      registrationId: manifest.universalId,
      version: manifest.version,
      settings: { createPeople: 'never' },
    };
    const preview = await app.request('/v1/extensions/preview', { key: keys.admin, body: install });
    expect(preview.status).toBe(200);
    const installed = await app.request<{ id: string }>('/v1/extensions', {
      key: keys.admin,
      body: { ...install, planDigest: preview.body.planDigest },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(installed.status).toBe(201);
    const id = installed.body.id;
    const results: { functionId: string; status: string; code: string | null }[] = [];

    async function drain() {
      results.length = 0;
      for (let i = 0; i < 50; i++) {
        const [next] = await db.owner<{ id: string }[]>`select id from extension_jobs
          where installation_id=${id} and status='queued' and trigger_kind<>'tool'
          and available_at<=clock_timestamp() order by created_at,id limit 1`;
        if (!next) return [...results];
        const claimed = await queue.claim(workspace.id, next.id, 'resend-inbox-test');
        if (!claimed) throw new Error('missing claim');
        await executor.execute(claimed);
        const [row] = await db.owner<
          { function_id: string; status: string; code: string | null }[]
        >`
          select function_id,status,code from extension_jobs where id=${next.id}`;
        if (row) results.push({ functionId: row.function_id, status: row.status, code: row.code });
      }
      throw new Error('queue did not drain');
    }
    /** The scheduler firing the minute poll, then every import it queued. */
    async function tick() {
      await queue.scheduleTick(workspace.id, id);
      await db.owner`update extension_schedules set next_due_at=clock_timestamp()-interval '1 second'
        where installation_id=${id} and function_id=${RESEND_INBOX.poll}`;
      await queue.scheduleTick(workspace.id, id);
    }
    async function poll() {
      await tick();
      return drain();
    }
    /** Runs only the queued poll, leaving the imports it queued waiting. */
    async function pollOnly() {
      await tick();
      const [next] = await db.owner<{ id: string }[]>`select id from extension_jobs
        where installation_id=${id} and status='queued' and function_id=${RESEND_INBOX.poll}`;
      const claimed = next && (await queue.claim(workspace.id, next.id, 'resend-inbox-test'));
      if (!claimed) throw new Error('missing poll');
      await executor.execute(claimed);
    }
    /** A tool call queued as a Job or routine would, then run. */
    async function tool(functionId: string, input: unknown) {
      const job = await inWorkspace(app.sql, workspace.id, (tx) =>
        queue.enqueueTool(tx, workspace.id, {
          installationId: id,
          functionId,
          input,
          dedupeKey: randomUUID(),
          cause: [],
          depth: 0,
          expiresAt: new Date(Date.now() + 60_000),
        }),
      );
      const claimed = await queue.claim(workspace.id, job, 'resend-inbox-tool');
      if (!claimed) throw new Error('missing tool claim');
      await executor.execute(claimed);
      const [row] = await db.owner<{ status: string; code: string | null; output: unknown }[]>`
        select status,code,output from extension_jobs where id=${job}`;
      return row;
    }
    async function events() {
      return db.owner<{ event_id: string; item: string; external_id: string }[]>`
        select r.event_id, i.id as item, i.external_id from source_revisions r
        join source_items i on i.id=r.item_id
        where r.workspace_id=${workspace.id} and r.is_current order by i.created_at`;
    }
    async function content(eventId: string) {
      const response = await app.request(`/v1/events/${eventId}/content`, { key: keys.admin });
      expect(response.status).toBe(200);
      return (response.body.parts as { text: string }[]).map((p) => p.text).join('');
    }
    const kvInbox = async () =>
      (
        await db.owner<{ value: { id: string; address: string } }[]>`
          select value from extension_kv where installation_id=${id} and key='inbox'`
      )[0]?.value;
    return { workspace, keys, id, drain, poll, pollOnly, tool, events, content, kvInbox };
  }
  return { app, resend, setups, workspace };
}

describe('Resend Inbox through the real API, queue and RLS Postgres', () => {
  it('keeps two workspaces on one Resend key out of each other’s mail', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    const b = await workspace(`Beta ${randomUUID().slice(0, 8)}`);
    for (const w of [a, b])
      expect(await w.drain()).toEqual([
        { functionId: RESEND_INBOX.setup, status: 'succeeded', code: null },
      ]);
    const inboxA = await a.kvInbox();
    const inboxB = await b.kvInbox();
    if (!inboxA || !inboxB) throw new Error('missing inboxes');
    expect(inboxA.address).toBe(`${a.workspace.slug}@${DOMAIN}`);
    expect([...resend.inboxes.values()].map((i) => i.name).sort()).toEqual(
      [`retainer:${a.workspace.id}`, `retainer:${b.workspace.id}`].sort(),
    );

    // A known person in A is linked by address.
    const dana = await app.request('/v1/objects/person/records', {
      key: a.keys.admin,
      body: { values: { name: 'Dana', emails: 'dana@example.com' } },
    });
    expect(dana.status).toBe(201);

    // Both inboxes hold mail with the same participants.
    const both = [inboxA.address, inboxB.address];
    const mail = (to: string) => ({
      direction: 'inbound' as const,
      from: 'Dana Levi <dana@example.com>',
      to: [to],
      cc: both.filter((x) => x !== to),
      reply_to: [],
      subject: `Hello ${to}`,
      text: `Secret for ${to}`,
      html: null,
      attachments: [] as [],
    });
    const fromA = resend.deliver(inboxA.id, mail(inboxA.address));
    const fromB = resend.deliver(inboxB.id, mail(inboxB.address));
    for (const w of [a, b])
      expect((await w.poll()).every((r) => r.status === 'succeeded')).toBe(true);

    const [eventA] = await a.events();
    const [eventB] = await b.events();
    expect(await a.events()).toHaveLength(1);
    expect(eventA?.external_id).toBe(`${fromA.thread}:${fromA.email}`);
    expect(eventB?.external_id).toBe(`${fromB.thread}:${fromB.email}`);
    const textA = await a.content(eventA?.event_id ?? '');
    expect(
      textA.startsWith(`Reply reference: ${eventA?.item}\nFrom: Dana Levi <dana@example.com>`),
    ).toBe(true);
    expect(textA).toContain(`Secret for ${inboxA.address}`);
    expect(textA).not.toContain(`Secret for ${inboxB.address}`);
    const record = await app.request(`/v1/records/${eventA?.event_id}`, { key: a.keys.admin });
    expect(JSON.stringify(record.body)).toContain(dana.body.id);

    // B tries A's reference: refused before any Resend request.
    resend.calls.length = 0;
    expect(
      await b.tool(RESEND_INBOX.reply, { replyReference: eventA?.item, body: 'x' }),
    ).toMatchObject({
      status: 'failed',
      code: 'not_in_inbox',
    });
    expect(resend.calls).toEqual([]);
    // Provider IDs alongside a valid reference fail input validation before dispatch.
    await expect(
      b.tool(RESEND_INBOX.reply, {
        replyReference: eventB?.item,
        body: 'x',
        threadId: fromA.thread,
      }),
    ).rejects.toThrow();
    expect(resend.calls).toEqual([]);
    // The same in reverse.
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: eventB?.item, body: 'x' }),
    ).toMatchObject({
      status: 'failed',
      code: 'not_in_inbox',
    });
    expect(resend.calls).toEqual([]);

    // B's own reply works and touches only B's inbox.
    const replied = await b.tool(RESEND_INBOX.reply, {
      replyReference: eventB?.item,
      body: 'Hi Dana',
    });
    expect(replied).toMatchObject({
      status: 'succeeded',
      output: { from: inboxB.address, emailId: expect.any(String) },
    });
    expect(resend.calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', `/inboxes/${inboxB.id}/threads/${fromB.thread}/emails/${fromB.email}/reply`],
    ]);
    // The next poll imports it as an outbound event in the same thread.
    await b.poll();
    const afterReply = await b.events();
    expect(afterReply).toHaveLength(2);
    const reply = await b.content(afterReply[1]?.event_id ?? '');
    expect(reply).toContain('Direction: outbound');
    expect(reply).toContain('Reply goes to: Dana Levi <dana@example.com>');
    expect(await a.events()).toHaveLength(1);
    for (const call of resend.calls)
      expect(call.path.startsWith(`/inboxes/${inboxA.id}`)).toBe(false);
  });

  it('sends new mail from a tool, and resumes the same inbox across disable, reinstall and rename', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const inbox = await a.kvInbox();
    if (!inbox) throw new Error('missing inbox');
    expect(await a.tool(RESEND_INBOX.info, {})).toMatchObject({
      status: 'succeeded',
      output: { address: inbox.address },
    });
    const sent = await a.tool(RESEND_INBOX.send, {
      to: 'dana@example.com',
      subject: 'Your quote',
      body: 'Here it is.',
    });
    expect(sent).toMatchObject({ status: 'succeeded', output: { from: inbox.address } });
    await a.poll();
    const [outbound] = await a.events();
    const text = await a.content(outbound?.event_id ?? '');
    expect(text).toContain('Direction: outbound');
    expect(text).toContain('Reply goes to: dana@example.com');
    // A follow-up to an unanswered email: reply on outbound mail.
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: outbound?.item, body: 'Any news?' }),
    ).toMatchObject({ status: 'succeeded' });

    // Disable, receive mail, enable: it is imported, and the old reference still works.
    expect(
      (await app.request(`/v1/extensions/${a.id}/disable`, { key: a.keys.admin, body: {} })).status,
    ).toBe(200);
    resend.deliver(inbox.id, {
      direction: 'inbound',
      from: 'eve@example.com',
      to: [inbox.address],
      cc: [],
      reply_to: [],
      subject: 'While you were away',
      text: 'Hello',
      html: null,
      attachments: [],
    });
    expect(
      (await app.request(`/v1/extensions/${a.id}/enable`, { key: a.keys.admin, body: {} })).status,
    ).toBe(200);
    expect((await a.drain()).map((r) => r.status)).toEqual(['succeeded']);
    await a.poll();
    // The sent email, the follow-up and the mail that arrived while disabled.
    expect(await a.events()).toHaveLength(3);
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: outbound?.item, body: 'Still there?' }),
    ).toMatchObject({ status: 'succeeded' });

    // Rename the workspace, uninstall and reinstall: same inbox, events kept, mail caught up.
    await db.owner`update workspaces set name='Renamed' where id=${a.workspace.id}`;
    expect(
      (await app.request(`/v1/extensions/${a.id}/uninstall`, { key: a.keys.admin, body: {} }))
        .status,
    ).toBe(200);
    await a.drain();
    expect(
      (await db.owner`select state from extension_installations where id=${a.id}`)[0]?.state,
    ).toBe('uninstalled');
    expect(await a.events()).toHaveLength(3);
    resend.deliver(inbox.id, {
      direction: 'inbound',
      from: 'eve@example.com',
      to: [inbox.address],
      cc: [],
      reply_to: [],
      subject: 'After uninstall',
      text: 'Hello again',
      html: null,
      attachments: [],
    });
    const install = {
      registrationId: RESEND_INBOX.registration,
      version: '1.0.0',
      settings: { createPeople: 'never' },
    };
    const preview = await app.request('/v1/extensions/preview', {
      key: a.keys.admin,
      body: install,
    });
    expect(preview.status).toBe(200);
    const again = await app.request<{ id: string }>('/v1/extensions', {
      key: a.keys.admin,
      body: { ...install, planDigest: preview.body.planDigest },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(a.id);
    resend.calls.length = 0;
    expect((await a.drain()).map((r) => r.status)).toEqual(['succeeded']);
    expect(resend.calls).toEqual([]);
    expect(await a.kvInbox()).toEqual(inbox);
    expect(resend.inboxes.size).toBe(1);
    await a.poll();
    expect(await a.events()).toHaveLength(5);
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: outbound?.item, body: 'Back again' }),
    ).toMatchObject({ status: 'succeeded' });
  });

  it('converges on one inbox and one binding when two setups overlap', async () => {
    const { resend, setups, workspace } = await deployment({ overlapSetup: true });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    expect(setups).toEqual([{ status: 'succeeded' }, { status: 'succeeded' }]);
    // Both tried to create it; the loser adopted the winner's by name.
    expect(resend.calls.filter((c) => c.method === 'POST' && c.path === '/inboxes')).toHaveLength(
      2,
    );
    const [inbox] = [...resend.inboxes.values()];
    expect(resend.inboxes.size).toBe(1);
    expect(
      await db.owner`select value,revision::int from extension_kv
      where installation_id=${a.id} and key='inbox'`,
    ).toEqual([{ value: { id: inbox?.id, address: inbox?.address }, revision: 1 }]);
    expect(
      await db.owner`select id from source_accounts where workspace_id=${a.workspace.id}`,
    ).toHaveLength(1);
  });

  it('imports mail whose queued import was cancelled by a disable', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const inbox = await a.kvInbox();
    if (!inbox) throw new Error('missing inbox');
    const { thread } = resend.deliver(inbox.id, {
      direction: 'inbound',
      from: 'eve@example.com',
      to: [inbox.address],
      cc: [],
      reply_to: [],
      subject: 'An hour ago',
      text: 'Hello',
      html: null,
      attachments: [],
    });
    // Older than the overlap, so no later scan lists its thread again.
    const email = resend.threads.get(thread)?.emails[0];
    if (email) email.received_at = new Date(Date.now() - 3_600_000).toISOString();
    await a.pollOnly();
    for (const action of ['disable', 'enable'])
      expect(
        (await app.request(`/v1/extensions/${a.id}/${action}`, { key: a.keys.admin, body: {} }))
          .status,
      ).toBe(200);
    expect(
      await db.owner`select status from extension_jobs
        where installation_id=${a.id} and function_id=${RESEND_INBOX.import}`,
    ).toEqual([{ status: 'cancelled' }]);
    await a.drain();
    expect(await a.events()).toHaveLength(0);
    await a.poll();
    await a.poll();
    expect(await a.events()).toHaveLength(1);
  });

  it('delivers once when an answer is lost, and carries the longest body in any script', async () => {
    const { resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    resend.lost.answers = 1;
    const body = '\u6f22'.repeat(18_000);
    expect(
      await a.tool(RESEND_INBOX.send, { to: 'dana@example.com', subject: 'Quote', body }),
    ).toMatchObject({ status: 'succeeded' });
    await a.poll();
    const events = await a.events();
    expect(events).toHaveLength(1);
    resend.lost.answers = 1;
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: events[0]?.item, body }),
    ).toMatchObject({ status: 'succeeded' });
    await a.poll();
    expect(await a.events()).toHaveLength(2);
    expect([...resend.threads.values()].flatMap((t) => t.emails)).toHaveLength(2);
  });

  it('fails setup with provider_not_configured and keeps the key out of other bundles', async () => {
    vi.stubEnv('RESEND_INBOX_API_KEY', '');
    const { resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    expect(await a.drain()).toEqual([
      { functionId: RESEND_INBOX.setup, status: 'failed', code: 'provider_not_configured' },
    ]);
    expect(resend.calls).toEqual([]);
    expect(
      (await db.owner`select last_error from extension_installations where id=${a.id}`)[0]
        ?.last_error,
    ).toBe('provider_not_configured');
  });
});
