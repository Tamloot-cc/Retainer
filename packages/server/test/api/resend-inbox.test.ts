import { randomUUID } from 'node:crypto';
import { executeResendInbox } from '@retainer/runner/resend-inbox';
import { RESEND_INBOX, resendInboxManifest } from '@retainer/runner/resend-inbox-contract';
import {
  JOB_CALL_OPERATION,
  JOB_WHATSAPP_OPERATION,
  type JobEffectRequest,
  type JobFence,
  voiceAgentDefinition,
} from '@retainer/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extensionMailboxes } from '../../src/agents/mail.js';
import type { Caller } from '../../src/caller.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Extensions } from '../../src/extensions/service.js';
import { installedTools } from '../../src/extensions/tools.js';
import {
  appendJobInbox,
  createJob,
  findJobThreadOwner,
  saveReceipt,
} from '../../src/job-runtime/delivery.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import { closeJob, lockJob } from '../../src/job-runtime/state.js';
import type { JobAuthority, JobLease } from '../../src/job-runtime/types.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import { jobExtensionTools } from '../../src/jobs/extension-tools.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { jobRules } from '../../src/jobs/rules.js';
import { Jobs } from '../../src/jobs/service.js';
import { JobSources } from '../../src/jobs/sources.js';
import { jobToolBinding, jobToolGrant, jobToolReady } from '../../src/jobs/tool-contracts.js';
import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
} from '../../src/operator/customer-numbers.js';
import { changeWhatsAppTemplate } from '../../src/operator/whatsapp-templates.js';
import { listAutomationConversations } from '../../src/reads/automation-overview.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { AssignmentCapabilities } from '../../src/voice-agents/assignment.js';
import { outboundCalls } from '../../src/voice-agents/calls.js';
import { CustomerConversations } from '../../src/voice-agents/conversation.js';
import { type CustomerDialer, VoiceAgents } from '../../src/voice-agents/service.js';
import { OutboundWhatsApp } from '../../src/voice-agents/whatsapp-outbound.js';
import type { WhatsAppProvider } from '../../src/voice-agents/whatsapp-provider.js';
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
  /** Runs after Resend delivered a send, before its answer returns. */
  const delivered: { hook?: (sent: { thread: string; email: string }) => Promise<void> } = {};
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
      await delivered.hook?.(sent);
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
  return { inboxes, threads, calls, lost, delivered, deliver, handle: flaky };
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
async function deployment(options: { overlapSetup?: boolean; newer?: string } = {}) {
  const manifest = resendInboxManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
  });
  const manifests = [
    manifest,
    ...(options.newer
      ? [{ ...manifest, version: options.newer, packageDigest: 'c'.repeat(64) }]
      : []),
  ];
  const catalog = new ExtensionCatalog(
    manifests.map((entry) => ({
      manifest: entry,
      actorCeiling: 'integration',
      runtimeEnabled: true,
    })),
  );
  const activation = new Set(
    manifests.map((entry) => catalog.get(entry.universalId, entry.version).digest),
  );
  const { tokens } = await testRunTokens();
  const app = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: activation,
    runTokens: tokens,
    inboxDomain: DOMAIN,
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
      manifests.flatMap((entry) =>
        entry.functions.map((fn) => ({
          registrationId: entry.universalId,
          releaseDigest: catalog.get(entry.universalId, entry.version).digest,
          functionId: fn.universalId,
          handlerDigest: fn.handlerDigest,
          packageDigest: entry.packageDigest,
          runtimeVersion: 'node24',
          driverTarget: 'resend-inbox',
        })),
      ),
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

  /** Installs with `address`, or with the workspace's unique slug as the name. */
  async function workspace(name: string, address?: string) {
    const { workspace, keys } = await app.setupWorkspace(
      { name },
      { admin: { actor: { type: 'user', id: `admin-${randomUUID()}` }, scopes: ['admin'] } },
    );
    /** The two calls a person's install makes; the last answer, whatever it is. */
    async function install(chosen: string) {
      const body = {
        registrationId: manifest.universalId,
        version: manifest.version,
        settings: { createPeople: 'never', address: chosen },
      };
      const preview = await app.request('/v1/extensions/preview', { key: keys.admin, body });
      if (preview.status !== 200) return preview;
      return app.request('/v1/extensions', {
        key: keys.admin,
        body: { ...body, planDigest: preview.body.planDigest },
        headers: { 'Idempotency-Key': randomUUID() },
      });
    }
    const installed = await install(address ?? `${workspace.slug}@${DOMAIN}`);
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
    /** A tool call queued as a Job would, then run. */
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
    /** Claims and runs one queued extension job. */
    async function run(job: string) {
      const claimed = await queue.claim(workspace.id, job, 'resend-inbox-run');
      if (!claimed) throw new Error('missing claim');
      await executor.execute(claimed);
    }
    const detail = async () =>
      (await app.request(`/v1/extensions/${id}`, { key: keys.admin })).body;
    /** Saves settings with another address, as the extension page does. */
    async function rename(chosen: string) {
      const { settings, settingsRevision } = await detail();
      return app.request(`/v1/extensions/${id}/settings`, {
        method: 'PATCH',
        key: keys.admin,
        body: { expectedRevision: settingsRevision, settings: { ...settings, address: chosen } },
      });
    }
    const change = (action: 'disable' | 'enable' | 'uninstall') =>
      app.request(`/v1/extensions/${id}/${action}`, { key: keys.admin, body: {} });
    return {
      workspace,
      keys,
      id,
      install,
      detail,
      rename,
      change,
      drain,
      poll,
      pollOnly,
      run,
      tool,
      events,
      content,
      kvInbox,
    };
  }
  return { app, catalog, queue, resend, setups, workspace };
}

describe('Resend Inbox through the real API, queue and RLS Postgres', () => {
  it('keeps two workspaces on one Resend key out of each other’s mail', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    const b = await workspace(`Bravo ${randomUUID().slice(0, 8)}`);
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

    // An agent may name the email by its event or by the reference its text shows, in its
    // own inbox only.
    const mailbox = extensionMailboxes(
      app.sql,
      { functions: [] } as never,
      {} as never,
    ).resend_inbox;
    const answer = (replyTo = '') =>
      inWorkspace(app.sql, a.workspace.id, async (tx) =>
        mailbox?.resolve(
          tx,
          a.workspace.id,
          {
            provider: 'resend-inbox',
            installationId: a.id,
            registrationId: randomUUID(),
            connectionId: null,
            ownerId: null,
            generation: null,
          },
          { tool: 'email_reply', input: { replyTo, text: 'Hi Dana' } },
        ),
      );
    const named = await answer(eventA?.event_id);
    expect(named).toMatchObject({
      input: { replyReference: eventA?.item },
      recipients: ['dana@example.com'],
    });
    expect(await answer(eventA?.item)).toEqual(named);
    await expect(answer(eventB?.item)).rejects.toMatchObject({ code: 'invalid_input' });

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
    const again = await a.install(inbox.address);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(a.id);
    resend.calls.length = 0;
    expect((await a.drain()).map((r) => r.status)).toEqual(['succeeded']);
    expect(resend.calls).toMatchObject([{ method: 'GET', path: `/inboxes/${inbox.id}` }]);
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

describe('The address an admin chooses (spec §11)', () => {
  const claims = () =>
    db.owner<{ workspace_id: string; name: string }[]>`
      select workspace_id,name from resend_inbox_addresses`;
  const nameOf = (address: string) => address.split('@')[0];

  it('creates the inbox at the chosen address and shows it everywhere', async () => {
    const { app, resend, workspace } = await deployment();
    const name = `clinic.${randomUUID().slice(0, 8)}`;
    // Input is lowercased.
    const a = await workspace(
      `Acme ${randomUUID().slice(0, 8)}`,
      `${name.toUpperCase()}@${DOMAIN}`,
    );
    await a.drain();
    const address = `${name}@${DOMAIN}`;
    expect([...resend.inboxes.values()].map((i) => i.address)).toEqual([address]);
    expect((await a.kvInbox())?.address).toBe(address);
    expect(await a.detail()).toMatchObject({ state: 'active', settings: { address } });
    const mcp = await app.mcpClient(a.keys.admin);
    const read = await mcp.call('get_extension', { id: a.id });
    expect(read.body.settings.address).toBe(address);
    await mcp.close();
    expect(await a.tool(RESEND_INBOX.info, {})).toMatchObject({ output: { address } });
  });

  it('asks for another name when Resend has the first, and frees the first', async () => {
    const { app, resend, workspace } = await deployment();
    const taken = `taken-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    resend.inboxes.set('x', { id: randomUUID(), name: 'someone else', address: taken });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`, taken);
    expect(await a.drain()).toMatchObject([{ status: 'failed', code: 'address_taken' }]);
    expect(await a.detail()).toMatchObject({ state: 'setup_failed', lastError: 'address_taken' });
    // Its own refused name is not offered back.
    const check = await app.request(`/v1/extensions/resend-inbox/address?name=${nameOf(taken)}`, {
      key: a.keys.admin,
    });
    expect(check.body).toMatchObject({ available: false, reason: 'unavailable' });

    // A blocked name is refused and leaves the claim alone.
    expect(await a.rename(`billing@${DOMAIN}`)).toMatchObject({
      status: 409,
      body: { error: { code: 'address_unavailable' } },
    });
    expect((await claims()).map((c) => c.name)).toContain(nameOf(taken));

    const second = `second-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const renamed = await a.rename(second);
    expect(renamed).toMatchObject({ status: 200, body: { state: 'installing', lastError: null } });
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect(await a.detail()).toMatchObject({ state: 'active', settings: { address: second } });
    expect((await a.kvInbox())?.address).toBe(second);
    const names = (await claims()).map((c) => c.name);
    expect(names).toContain(nameOf(second));
    expect(names).not.toContain(nameOf(taken));
    // Once it has an inbox, the exception is over.
    expect(await a.rename(taken)).toMatchObject({
      status: 409,
      body: { error: { code: 'address_permanent' } },
    });
  });

  it('drops the claim when uninstalled after Resend refused the address', async () => {
    const { resend, workspace } = await deployment();
    const taken = `taken-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    resend.inboxes.set('x', { id: randomUUID(), name: 'someone else', address: taken });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`, taken);
    await a.drain();
    expect((await a.change('uninstall')).status).toBe(200);
    await a.drain();
    expect((await claims()).map((c) => c.name)).not.toContain(nameOf(taken));
    expect((await a.detail()).settings).not.toHaveProperty('address');
    const other = `other-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    expect((await a.install(other)).status).toBe(201);
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect((await a.kvInbox())?.address).toBe(other);
  });

  it('still lets the admin choose another name, or start over, after disabling a refused setup', async () => {
    const { resend, workspace } = await deployment();
    const refused = async () => {
      const taken = `taken-${randomUUID().slice(0, 8)}@${DOMAIN}`;
      resend.inboxes.set(taken, { id: randomUUID(), name: 'someone else', address: taken });
      const w = await workspace(`Acme ${randomUUID().slice(0, 8)}`, taken);
      await w.drain();
      expect((await w.change('disable')).status).toBe(200);
      expect(await w.detail()).toMatchObject({ state: 'disabled', lastError: 'address_taken' });
      return w;
    };
    const next = () => `other-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const a = await refused();
    const first = next();
    expect((await a.rename(first)).status).toBe(200);
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect((await a.kvInbox())?.address).toBe(first);

    const b = await refused();
    expect((await b.change('uninstall')).status).toBe(200);
    await b.drain();
    const second = next();
    expect((await b.install(second)).status).toBe(201);
    expect(await b.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect((await b.kvInbox())?.address).toBe(second);
  });

  it('keeps the name after any other setup failure', async () => {
    vi.stubEnv('RESEND_INBOX_API_KEY', '');
    const { workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    expect(await a.detail()).toMatchObject({ lastError: 'provider_not_configured' });
    expect(await a.rename(`other-${randomUUID().slice(0, 8)}@${DOMAIN}`)).toMatchObject({
      status: 409,
      body: { error: { code: 'address_permanent' } },
    });
  });

  it('keeps the address and its inbox through an upgrade, and refuses another in one', async () => {
    const { app, catalog, resend, workspace } = await deployment({ newer: '1.1.0' });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const inbox = await a.kvInbox();
    if (!inbox) throw new Error('missing inbox');
    const all = catalog.list().map((release) => release.digest);
    // Without a domain, as in a worker: an unchanged address needs none.
    const extensions = new Extensions(app.sql, catalog, undefined, new Set(all));
    expect(await extensions.autoUpgrade(a.workspace.id, a.id)).toBe('upgraded');
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect(await a.detail()).toMatchObject({
      version: '1.1.0',
      state: 'active',
      settings: { address: inbox.address },
    });

    const back = (settings: object) =>
      app.request(`/v1/extensions/${a.id}/upgrade`, {
        key: a.keys.admin,
        body: {
          releaseDigest: catalog.get(RESEND_INBOX.registration, '1.0.0').digest,
          rollback: true,
          settings,
        },
      });
    expect(await back({ address: `other-${randomUUID().slice(0, 8)}@${DOMAIN}` })).toMatchObject({
      status: 409,
      body: { error: { code: 'address_permanent' } },
    });
    expect((await back({})).status).toBe(200);
    await a.drain();
    expect((await a.detail()).settings.address).toBe(inbox.address);
    expect(await a.kvInbox()).toEqual(inbox);
    expect(resend.inboxes.size).toBe(1);
  });

  it('gives a disabled installation without a claim a new inbox once its old one is deleted', async () => {
    const { app, catalog, resend, workspace } = await deployment({ newer: '1.1.0' });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const old = await a.kvInbox();
    if (!old) throw new Error('missing inbox');
    const receive = (inbox: string) =>
      resend.deliver(inbox, {
        direction: 'inbound',
        from: 'eve@example.com',
        to: [],
        cc: [],
        reply_to: [],
        subject: 'Hello',
        text: 'Hello',
        html: null,
        attachments: [],
      });
    receive(old.id);
    await a.poll();
    // As installed before addresses were chosen.
    await db.owner`delete from resend_inbox_addresses where workspace_id=${a.workspace.id}`;
    await db.owner`update extension_installations set settings=settings-'address' where id=${a.id}`;
    const all = catalog.list().map((release) => release.digest);
    await new Extensions(app.sql, catalog, undefined, new Set(all)).autoUpgrade(
      a.workspace.id,
      a.id,
    );
    expect((await a.change('disable')).status).toBe(200);
    const address = `chosen-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const { availableUpgrade } = await a.detail();
    expect(availableUpgrade).toMatchObject({ inputKeys: ['address'] });
    resend.inboxes.delete(old.id);
    const upgraded = await app.request(`/v1/extensions/${a.id}/upgrade`, {
      key: a.keys.admin,
      body: { releaseDigest: availableUpgrade.digest, settings: { address } },
    });
    expect(upgraded.status).toBe(200);
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect(await a.detail()).toMatchObject({
      version: '1.1.0',
      state: 'active',
      settings: { address },
    });
    const [inbox] = [...resend.inboxes.values()];
    expect(resend.inboxes.size).toBe(1);
    expect(await a.kvInbox()).toEqual({ id: inbox?.id, address, account: old.id });
    receive(inbox?.id ?? '');
    await a.poll();
    // Mail from before stays, and new mail joins it.
    expect(await a.events()).toHaveLength(2);
    expect(
      await a.tool(RESEND_INBOX.send, { to: 'eve@example.com', subject: 'Hi', body: 'Hi' }),
    ).toMatchObject({ status: 'succeeded', output: { from: address } });
  });

  it('refuses another address on every path, and keeps the first with its inbox', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const inbox = await a.kvInbox();
    if (!inbox) throw new Error('missing inbox');
    const other = `other-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const permanent = { status: 409, body: { error: { code: 'address_permanent' } } };
    expect(await a.rename(other)).toMatchObject(permanent);
    const reconnect = {
      registrationId: RESEND_INBOX.registration,
      version: '1.0.0',
      settings: { createPeople: 'never', address: other },
      reconnect: true,
      installationId: a.id,
    };
    expect(
      await app.request('/v1/extensions/preview', { key: a.keys.admin, body: reconnect }),
    ).toMatchObject(permanent);
    // A preview of the address it has does not let another one through.
    const reviewed = await app.request('/v1/extensions/preview', {
      key: a.keys.admin,
      body: { ...reconnect, settings: { createPeople: 'never', address: inbox.address } },
    });
    expect(reviewed.status).toBe(200);
    expect(
      await app.request(`/v1/extensions/${a.id}/reconnect`, {
        key: a.keys.admin,
        body: { ...reconnect, planDigest: reviewed.body.planDigest },
        headers: { 'Idempotency-Key': randomUUID() },
      }),
    ).toMatchObject(permanent);

    expect((await a.change('disable')).status).toBe(200);
    expect(await a.rename(other)).toMatchObject(permanent);
    expect((await a.change('enable')).status).toBe(200);
    await a.drain();
    expect((await a.change('uninstall')).status).toBe(200);
    await a.drain();
    expect(await a.install(other)).toMatchObject(permanent);
    // The check offers the workspace its own address.
    const suggested = await app.request('/v1/extensions/resend-inbox/address', {
      key: a.keys.admin,
    });
    expect(suggested.body).toEqual({ domain: DOMAIN, address: inbox.address, available: true });
    expect((await a.install(inbox.address)).status).toBe(201);
    await a.drain();
    expect(await a.kvInbox()).toEqual(inbox);
    expect(resend.inboxes.size).toBe(1);
  });
});

/** Jobs that write from one workspace's inbox, through the real action ledger. */
async function jobInbox(
  d: Awaited<ReturnType<typeof deployment>>,
  phone?: (sql: typeof d.app.sql) => Partial<ConstructorParameters<typeof JobActionBroker>[0]>,
) {
  const { app, catalog, queue, resend } = d;
  const { sql } = app;
  const w = await d.workspace(`Clinic ${randomUUID().slice(0, 8)}`);
  await w.drain();
  const workspaceId = w.workspace.id;
  const inbox = await w.kvInbox();
  if (!inbox) throw new Error('missing inbox');

  const userId = randomUUID();
  const actor = { type: 'user' as const, id: userId };
  await db.owner`insert into users(id,name,email) values(${userId},'Operator',${`${userId}@example.com`})`;
  await db.owner`insert into organization_members(organization_id,user_id,role)
    select organization_id,${userId},'member' from workspaces where id=${workspaceId}`;
  await db.owner`insert into workspace_members(organization_id,workspace_id,user_id,role)
    select organization_id,id,${userId},'admin' from workspaces where id=${workspaceId}`;

  const tools = (
    await inWorkspace(sql, workspaceId, (tx) => installedTools(tx, catalog.runtime))
  ).filter((tool) => tool.effect === 'send');
  const [account] = tools.map((tool) => jobToolBinding(tool));
  if (!account) throw new Error('missing send tools');
  const grants = tools.map(jobToolGrant);
  const engine = new JobEngine(sql, 'resend-inbox-ending-secret', { rules: jobRules });
  const sources = new JobSources(sql);
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: jobExtensionTools(catalog.runtime, queue),
    recordWrite: jobRecordActions(sql),
    ...phone?.(sql),
  });
  const types = Object.fromEntries(
    (
      await db.owner<{ id: string; name: string }[]>`
        select id,name_singular as name from object_types where workspace_id=${workspaceId}`
    ).map(({ id, name }) => [name, id]),
  );
  const limits = { maxRuns: 40, maxDays: 45, maxSends: 10, runSeconds: 300 };

  /** An approved shared plan that may send from the inbox, with an optional Conversation trigger. */
  async function plan(mode?: 'wake' | 'start', fence?: JobFence) {
    const planId = randomUUID();
    const versionId = randomUUID();
    const ceiling = {
      ...(fence ? { fence } : {}),
      records: [],
      model: false,
      tools: grants,
      triggerMember: { userId, accounts: [account] },
    };
    await db.owner.begin(async (tx) => {
      const by = tx.json(actor);
      await tx`insert into job_plans(id,workspace_id,kind,created_by)
        values(${planId},${workspaceId},'shared',${by})`;
      await tx`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
          source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,rules,validation,
          consented_by,consent_digest,consented_at,approved_by,approved_at,created_by)
        values(${versionId},${workspaceId},${planId},1,'Follow up','Get an answer','Answered','source',
          'digest','2','{"type":"object","properties":{}}',
          ${tx.json({
            send: { scope: 'job', operation: 'inbox_send_email' },
            reply: { scope: 'job', operation: 'inbox_reply' },
          })},${tx.json(ceiling as never)},${tx.json(limits)},'{}',
          '{"status":"valid","sourceDigest":"digest","sdkVersion":"2"}',
          ${userId},'consent',now(),${by},now(),${by})`;
      await tx`update job_plans set status='active',active_version_id=${versionId},
          feed_position=coalesce((select position from change_counters where workspace_id=${workspaceId}),0)
        where id=${planId}`;
      if (mode)
        await tx`insert into job_triggers(workspace_id,plan_id,mode,source_kind,source_spec,key_mode,
            after_position,created_by)
          values(${workspaceId},${planId},${mode},'record_event',${tx.json({
            kind: 'record_event',
            objectTypeId: types.conversation as string,
            ...(mode === 'start' ? { focus: { objectTypeId: types.person as string } } : {}),
          })},${mode === 'start' ? 'record' : null},
            (select feed_position from job_plans where id=${planId}),${by})`;
    });
    const authority: JobAuthority = {
      basis: 'shared_plan',
      trigger: true,
      principalUserId: userId,
      questionRecipientUserId: userId,
      scopes: ['read', 'write'],
      ...(fence ? { fence } : {}),
      records: [],
      model: false,
      tools: grants,
      accounts: [account as NonNullable<typeof account>],
    };
    return { planId, versionId, authority };
  }
  async function create(object: string, values: Record<string, unknown>) {
    const created = await app.request<{ id: string }>(`/v1/objects/${object}/records`, {
      key: w.keys.admin,
      body: { values },
    });
    expect(created.status).toBe(201);
    return created.body.id;
  }
  const person = (name: string, email?: string) =>
    create('person', { name, ...(email ? { emails: email } : {}) });
  async function claim(jobId: string) {
    const run = await engine.claim(workspaceId, jobId);
    if (!run) throw new Error('nothing to claim');
    return run;
  }
  /** A live job of the plan on a record, in its first run. */
  async function start(p: Awaited<ReturnType<typeof plan>>, focus: string) {
    const jobId = await inWorkspace(sql, workspaceId, async (tx) => {
      const job = await createJob(tx, workspaceId, {
        planId: p.planId,
        planKind: 'shared',
        versionId: p.versionId,
        keyMode: 'record',
        focusRecordId: focus,
        input: {},
        limits,
        authority: p.authority,
        startedBy: actor,
      });
      const receipt = await saveReceipt(
        tx,
        workspaceId,
        { planId: p.planId, sourceKind: 'test', sourceScope: 'test', sourceId: randomUUID() },
        'hash',
        'started',
        job.id,
      );
      await appendJobInbox(tx, workspaceId, job, receipt, 'start', { focusRecordId: focus });
      return job.id;
    });
    return { jobId, lease: (await claim(jobId)).lease };
  }
  const invoke = (lease: JobLease, step: 'send' | 'reply', input: Record<string, string>) =>
    broker.invoke(lease, {
      intent: { scope: 'job', step, item: randomUUID() },
      kind: 'tool',
      operation: step === 'send' ? 'inbox_send_email' : 'inbox_reply',
      input,
    });
  /** Sends as the job's code would and waits for the result. */
  async function send(lease: JobLease, step: 'send' | 'reply', input: Record<string, string>) {
    const { actionId } = await invoke(lease, step, input);
    const [row] = await db.owner<{ extension_job_id: string }[]>`
      select extension_job_id from job_actions where id=${actionId}`;
    if (!row) throw new Error('missing action');
    await w.run(row.extension_job_id);
    const result = await broker.poll(lease, actionId);
    expect(result.status).toBe('done');
    const { emailId } = result.result as { emailId: string };
    const thread = [...resend.threads].find(([, t]) => t.emails.some((e) => e.id === emailId))?.[0];
    if (!thread) throw new Error('missing thread');
    return { emailId, thread };
  }
  const settle = (lease: JobLease, ending: 'wait' | 'finish') =>
    engine.settle(lease, {
      ending: ending === 'wait' ? { kind: 'wait' } : { kind: 'finish', outcome: 'Done' },
      notes: {},
      log: '',
      changed: false,
    });
  const receive = (from: string, thread?: string, replyTo: string[] = []) =>
    resend.deliver(
      inbox.id,
      {
        direction: 'inbound',
        from,
        to: [inbox.address],
        cc: [],
        reply_to: replyTo,
        subject: 'Re: your visit',
        text: 'Thursday works.',
        html: null,
        attachments: [],
      },
      thread,
    );
  /** What reached a job after its start. */
  const woke = (jobId: string) =>
    db.owner<{ kind: string; payload: Record<string, unknown> }[]>`
      select kind,payload from job_inbox where job_id=${jobId} and kind<>'start' order by seq`;
  /** Every import, then the change feed, until both are quiet. */
  async function sync() {
    await w.poll();
    while (await sources.process(workspaceId));
  }
  const eventOf = async (email: string) =>
    (await w.events()).find(({ external_id }) => external_id.endsWith(`:${email}`));
  return {
    ...w,
    ...{ sql, workspaceId, inbox, account, engine, sources, broker, actor, grants },
    ...{ plan, create, person, claim, start, invoke, send, settle, receive, woke, sync, eventOf },
  };
}

describe('Replies to mail a Job sent from the inbox', () => {
  const visit = { subject: 'Your visit', body: 'When can you come?' };

  it('wakes only the job that sent the mail, whoever replied', async () => {
    const d = await deployment();
    const w = await jobInbox(d);
    const plan = await w.plan();
    const child = await w.person('Noa');
    await w.person('Dana', 'parent@example.com');
    const sender = await w.start(plan, child);
    const other = await w.start(plan, await w.person('Eli'));
    const { thread } = await w.send(sender.lease, 'send', { to: 'parent@example.com', ...visit });
    await w.settle(sender.lease, 'wait');
    await w.settle(other.lease, 'wait');
    await w.sync();
    expect(await w.woke(sender.jobId)).toEqual([]);

    const answer = w.receive('Dana Levi <parent@example.com>', thread);
    await w.sync();
    const event = await w.eventOf(answer.email);
    const reply = {
      kind: 'reply',
      payload: { eventId: event?.event_id, connectionId: null, threadId: thread },
    };
    expect(await w.woke(sender.jobId)).toEqual([reply]);
    expect(await w.woke(other.jobId)).toEqual([]);

    // The woken run answers in the thread, and the next message is a reply to it too.
    const run = await w.claim(sender.jobId);
    expect(run.deliveries).toEqual([expect.objectContaining(reply)]);
    expect((await w.broker.context(run.lease)).deliveries).toEqual([
      expect.objectContaining(reply),
    ]);
    await w.send(run.lease, 'reply', { replyReference: event?.item ?? '', body: 'See you then.' });
    await w.settle(run.lease, 'wait');
    w.receive('stranger@example.com', thread);
    await w.sync();
    expect((await w.woke(sender.jobId)).map(({ kind }) => kind)).toEqual(['reply', 'reply']);
    expect(await w.woke(other.jobId)).toEqual([]);

    // Importing the same mail again changes nothing.
    await w.sync();
    expect(await w.woke(sender.jobId)).toHaveLength(2);
  });

  it('delivers once with a wake trigger on, and its own mail never wakes the job', async () => {
    const w = await jobInbox(await deployment());
    const plan = await w.plan('wake');
    const watcher = await w.plan('wake');
    const noa = await w.person('Noa', 'noa@example.com');
    const { jobId, lease } = await w.start(plan, noa);
    const watching = await w.start(watcher, noa);
    const { thread } = await w.send(lease, 'send', { to: 'noa@example.com', ...visit });
    await w.settle(lease, 'wait');
    await w.settle(watching.lease, 'wait');
    await w.sync();
    expect(await w.woke(jobId)).toEqual([]);
    expect(await w.woke(watching.jobId)).toEqual([]);

    w.receive('noa@example.com', thread);
    await w.sync();
    expect((await w.woke(jobId)).map(({ kind }) => kind)).toEqual(['reply']);
    expect(await w.woke(watching.jobId)).toEqual([]);

    // A new thread belongs to no job, so both triggers see it.
    const fresh = w.receive('noa@example.com');
    await w.sync();
    const event = {
      kind: 'event',
      payload: { recordId: (await w.eventOf(fresh.email))?.event_id },
    };
    expect((await w.woke(jobId)).slice(1)).toEqual([event]);
    expect(await w.woke(watching.jobId)).toEqual([event]);

    // Each automation lists the emails its jobs received, however they arrived.
    const caller: Caller = {
      workspaceId: w.workspaceId,
      userId: w.actor.id,
      actor: w.actor,
      scopes: ['read', 'write', 'admin'],
    };
    const emails = async (planId: string) => {
      const { items, counts } = await listAutomationConversations(w.sql, caller, {
        id: planId,
        limit: 20,
      });
      expect(counts.email).toBe(items.length);
      return items.map(({ direction }) => direction).toSorted();
    };
    expect(await emails(plan.planId)).toEqual(['inbound', 'inbound', 'outbound']);
    expect(await emails(watcher.planId)).toEqual(['inbound']);
  });

  it('finds the job when the reply is imported before the sent mail', async () => {
    const w = await jobInbox(await deployment());
    const { jobId, lease } = await w.start(await w.plan('wake'), await w.person('Noa'));
    const sent = await w.send(lease, 'send', { to: 'parent@example.com', ...visit });
    await w.settle(lease, 'wait');
    const answer = w.receive('parent@example.com', sent.thread);
    await w.pollOnly();
    const imports = await db.owner<{ id: string; email: string }[]>`
      select j.id,split_part(i.external_id,':',2) as email from extension_jobs j
      join source_items i on i.id=j.source_item_id
      where j.installation_id=${w.id} and j.status='queued'`;
    expect(imports).toHaveLength(2);
    await w.run(imports.find(({ email }) => email === answer.email)?.id ?? '');
    expect(await w.eventOf(sent.emailId)).toBeUndefined();
    expect((await w.woke(jobId)).map(({ kind }) => kind)).toEqual(['reply']);
    await w.sync();
    expect(await w.eventOf(sent.emailId)).toBeDefined();
    expect(await w.woke(jobId)).toHaveLength(1);
  });

  it('holds a reply that arrives while the send is still being recorded', async () => {
    const d = await deployment();
    const w = await jobInbox(d);
    const noa = await w.person('Noa', 'noa@example.com');
    const { jobId, lease } = await w.start(await w.plan('wake'), noa);
    let answer = '';
    let imports: string[] = [];
    d.resend.delivered.hook = async ({ thread }) => {
      d.resend.delivered.hook = undefined;
      answer = w.receive('noa@example.com', thread).email;
      imports = (await w.poll())
        .filter(({ functionId }) => functionId === RESEND_INBOX.import)
        .map(({ status }) => status)
        .sort();
    };
    await w.send(lease, 'send', { to: 'noa@example.com', ...visit });
    // The sent mail is imported; the reply waits for another try.
    expect(imports).toEqual(['queued', 'succeeded']);
    expect(await w.eventOf(answer)).toBeUndefined();
    await w.settle(lease, 'wait');
    await db.owner`update extension_jobs set available_at=now()
      where installation_id=${w.id} and status='queued'`;
    await w.sync();
    expect((await w.woke(jobId)).map(({ kind }) => kind)).toEqual(['reply']);
  });

  it('gives one thread to one of two jobs that write in it at the same time', async () => {
    const w = await jobInbox(await deployment());
    const plan = await w.plan();
    const jobs = [
      await w.start(plan, await w.person('Noa')),
      await w.start(plan, await w.person('Eli')),
    ];
    const first = w.receive('parent@example.com');
    await w.sync();
    const replyReference = (await w.eventOf(first.email))?.item ?? '';
    const results = await Promise.allSettled(
      jobs.map(({ lease }) => w.invoke(lease, 'reply', { replyReference, body: 'Hello' })),
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'job_thread_owned' },
    });
    const winner = results.findIndex(({ status }) => status === 'fulfilled');
    for (const { lease } of jobs) await w.settle(lease, 'wait');
    w.receive('parent@example.com', first.thread);
    await w.sync();
    expect((await w.woke(jobs[winner]?.jobId ?? '')).map(({ kind }) => kind)).toEqual(['reply']);
    expect(await w.woke(jobs[1 - winner]?.jobId ?? '')).toEqual([]);
  });

  it('claims no thread for a reply to mail that is no longer available', async () => {
    const w = await jobInbox(await deployment());
    const { lease } = await w.start(await w.plan(), await w.person('Noa'));
    const first = w.receive('parent@example.com');
    await w.sync();
    const replyReference = (await w.eventOf(first.email))?.item ?? '';
    await db.owner`update source_items set state='unavailable' where id=${replyReference}`;
    const { actionId } = await w.invoke(lease, 'reply', { replyReference, body: 'Hello' });
    const [row] = await db.owner<{ extension_job_id: string }[]>`
      select extension_job_id from job_actions where id=${actionId}`;
    await w.run(row?.extension_job_id ?? '');
    expect(await w.broker.poll(lease, actionId)).toMatchObject({ errorCode: 'not_in_inbox' });
    expect(
      await db.owner`select 1 from job_threads where workspace_id=${w.workspaceId}`,
    ).toHaveLength(0);
  });

  it('refuses a reply in a thread another live job started with new mail', async () => {
    const w = await jobInbox(await deployment());
    const plan = await w.plan();
    const owner = await w.start(plan, await w.person('Noa'));
    const other = await w.start(plan, await w.person('Eli'));
    const { emailId } = await w.send(owner.lease, 'send', { to: 'parent@example.com', ...visit });
    await w.sync();
    const replyReference = (await w.eventOf(emailId))?.item ?? '';
    await expect(
      w.invoke(other.lease, 'reply', { replyReference, body: 'Hello' }),
    ).rejects.toMatchObject({ code: 'job_thread_owned' });
    await w.send(owner.lease, 'reply', { replyReference, body: 'Any news?' });
  });

  it('routes a reply after the job ended to the triggers, and the next writer takes the thread', async () => {
    const w = await jobInbox(await deployment());
    const plan = await w.plan('start');
    const noa = await w.person('Noa');
    const ended = await w.start(plan, noa);
    const { thread } = await w.send(ended.lease, 'send', { to: 'parent@example.com', ...visit });
    await w.settle(ended.lease, 'finish');
    const answer = w.receive('parent@example.com', thread);
    await w.sync();
    expect(await w.woke(ended.jobId)).toEqual([]);
    // Nobody knows the sender, so the event links to the ended job's record and starts a job on it.
    const event = await w.eventOf(answer.email);
    const started = await db.owner<{ id: string; focus_record_id: string }[]>`
      select id,focus_record_id from jobs where workspace_id=${w.workspaceId} and id<>${ended.jobId}`;
    expect(started).toEqual([{ id: expect.any(String), focus_record_id: noa }]);
    const next = await w.claim(started[0]?.id ?? '');
    expect(next.deliveries).toEqual([
      expect.objectContaining({
        kind: 'start',
        payload: expect.objectContaining({ eventId: event?.event_id }),
      }),
    ]);
    await w.send(next.lease, 'reply', { replyReference: event?.item ?? '', body: 'Great.' });
    await w.settle(next.lease, 'wait');
    w.receive('parent@example.com', thread);
    await w.sync();
    expect((await w.woke(started[0]?.id ?? '')).map(({ kind }) => kind)).toEqual(['reply']);
    expect(await w.woke(ended.jobId)).toEqual([]);
  });

  it('leaves a reply to the triggers when the job ends while it is imported', async () => {
    const d = await deployment();
    const w = await jobInbox(d);
    const noa = await w.person('Noa', 'noa@example.com');
    const { jobId, lease } = await w.start(await w.plan('start'), noa);
    const { thread } = await w.send(lease, 'send', { to: 'noa@example.com', ...visit });
    await w.settle(lease, 'wait');
    await w.sync();
    w.receive('noa@example.com', thread);
    // The ending holds the job's row, uncommitted, until the import waits for it.
    let importing: Promise<unknown> = Promise.resolve();
    await inWorkspace(d.app.sql, w.workspaceId, async (tx) => {
      const [self] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      const job = await lockJob(tx, w.workspaceId, jobId);
      if (!job || !self) throw new Error('missing job');
      await closeJob(tx, job, 'stopped', 'test');
      importing = w.poll();
      await vi.waitFor(
        async () => {
          const [row] = await db.owner<{ waiting: boolean }[]>`
            select exists(select 1 from pg_stat_activity
              where ${self.pid}=any(pg_blocking_pids(pid))) as waiting`;
          expect(row?.waiting).toBe(true);
        },
        { timeout: 10_000 },
      );
    });
    await importing;
    await w.sync();
    expect(await w.woke(jobId)).toEqual([]);
    expect(
      await db.owner`select focus_record_id from jobs
        where workspace_id=${w.workspaceId} and id<>${jobId}`,
    ).toEqual([{ focus_record_id: noa }]);
  });

  it('never finds a thread owner in another workspace', async () => {
    const d = await deployment();
    const a = await jobInbox(d);
    const b = await jobInbox(d);
    const jobA = await a.start(await a.plan(), await a.person('Noa'));
    const jobB = await b.start(await b.plan(), await b.person('Noa'));
    const { thread, emailId } = await a.send(jobA.lease, 'send', {
      to: 'parent@example.com',
      ...visit,
    });
    await a.settle(jobA.lease, 'wait');
    await b.settle(jobB.lease, 'wait');
    await a.sync();
    const owner = (workspaceId: string) =>
      inWorkspace(d.app.sql, workspaceId, (tx) =>
        findJobThreadOwner(
          tx,
          workspaceId,
          { provider: a.account.provider, accountId: a.id, providerThreadId: thread },
          [emailId],
        ),
      );
    expect(await owner(a.workspaceId)).toMatchObject({ jobId: jobA.jobId, live: true });
    expect(await owner(b.workspaceId)).toBeUndefined();

    // The same thread and message IDs in B's inbox are B's own mail.
    await db.owner`insert into source_items(workspace_id,account_id,external_id)
      select ${b.workspaceId},account_id,${`${thread}:${emailId}`} from source_bindings
      where installation_id=${b.id}`;
    const email = d.resend.threads.get(thread);
    if (!email) throw new Error('missing thread');
    email.inbox = b.inbox.id;
    const answer = b.receive('parent@example.com', thread);
    await b.sync();
    expect(await b.eventOf(answer.email)).toBeDefined();
    expect(await b.woke(jobB.jobId)).toEqual([]);
    expect(await a.woke(jobA.jobId)).toEqual([]);
  });
});

it('refuses a plan version whose inbox send step is not job scope', async () => {
  const d = await deployment();
  const w = await jobInbox(d);
  const jobs = new Jobs(d.app.sql, { catalog: d.catalog.runtime });
  const token = randomUUID();
  await db.owner`insert into sessions(token,user_id,expires_at)
    values(${token},${w.actor.id},now()+interval '1 hour')`;
  const caller: Caller = {
    workspaceId: w.workspaceId,
    userId: w.actor.id,
    actor: w.actor,
    scopes: ['read', 'write'],
    person: { id: w.actor.id, name: 'Operator', check: { kind: 'session', token } },
  };
  const plan = await jobs.createPlan(caller, 'shared');
  const save = (scope: 'batch' | 'job') =>
    jobs.createVersion(caller, plan.id, {
      name: 'Follow up',
      goal: 'Get an answer',
      completionCriteria: 'Answered',
      source: 'export async function main() {}',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      grantCeiling: { records: [], model: false, tools: w.grants },
      limits: { maxRuns: 2, maxDays: 1, maxSends: 1 },
      intentSteps: { follow_up: { scope, operation: 'inbox_send_email' } },
    });
  await expect(save('batch')).rejects.toMatchObject({
    message: 'step "follow_up" sends with inbox_send_email, so it must use job scope',
  });
  await expect(save('job')).resolves.toMatchObject({ plan_id: plan.id });
});

it('checks fenced inbox sends and the resolved reply recipient before dispatch', async () => {
  const d = await deployment();
  const w = await jobInbox(d);
  const plan = await w.plan(undefined, { family: [] });
  const patient = await w.person('Fictional patient', 'patient@example.com');
  await w.person('Other patient', 'other@example.com');
  const { lease } = await w.start(plan, patient);
  const message = { subject: 'Follow-up', body: 'A fictional message' };
  await expect(
    w.invoke(lease, 'send', { to: 'other@example.com', ...message }),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await w.send(lease, 'send', { to: 'patient@example.com', ...message });
  const allowed = w.receive('"Cohen, Dana" <patient@example.com>');
  const foreign = w.receive('Other patient <other@example.com>');
  const redirected = d.resend.deliver(w.inbox.id, {
    direction: 'inbound',
    from: 'patient@example.com',
    to: [w.inbox.address],
    cc: [],
    reply_to: ['outside@example.com'],
    subject: 'Reply',
    text: 'Redirected reply',
    html: null,
    attachments: [],
  });
  await w.sync();
  const allowedRef = (await w.eventOf(allowed.email))?.item ?? '';
  const otherRef = (await w.eventOf(foreign.email))?.item ?? '';
  const redirectedRef = (await w.eventOf(redirected.email))?.item ?? '';
  expect([allowedRef, otherRef, redirectedRef].every(Boolean)).toBe(true);
  await expect(
    w.invoke(lease, 'reply', { replyReference: otherRef, body: 'No' }),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    w.invoke(lease, 'reply', { replyReference: redirectedRef, body: 'No' }),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await w.send(lease, 'reply', { replyReference: allowedRef, body: 'See you then.' });
  // With email turned off it neither starts a thread nor answers one, and counts no send.
  const switched = (off: string) =>
    db.owner`update job_plans set channels_off=${off} where workspace_id=${w.workspaceId}`;
  await switched('{email}');
  const again = w.receive('"Cohen, Dana" <patient@example.com>');
  await w.sync();
  const replyReference = (await w.eventOf(again.email))?.item ?? '';
  expect(replyReference).not.toBe('');
  const sends = () => db.owner`select id,send_count from jobs where workspace_id=${w.workspaceId}`;
  const before = await sends();
  expect(await w.invoke(lease, 'send', { to: 'patient@example.com', ...message })).toMatchObject({
    status: 'failed',
    errorCode: 'channel_off',
  });
  expect(await w.invoke(lease, 'reply', { replyReference, body: 'Hello' })).toMatchObject({
    status: 'failed',
    errorCode: 'channel_off',
  });
  expect(await sends()).toEqual(before);
  // An email already waiting to go out stays here too, and gives its send back.
  await switched('{}');
  const waiting = await w.invoke(lease, 'send', { to: 'patient@example.com', ...message });
  const [queued] = await db.owner<{ extension_job_id: string }[]>`
    select extension_job_id from job_actions where id=${waiting.actionId}`;
  await switched('{email}');
  await expect(w.run(queued?.extension_job_id ?? '')).rejects.toThrow('missing claim');
  expect(await w.broker.poll(lease, waiting.actionId)).toMatchObject({
    status: 'failed',
    errorCode: 'channel_off',
  });
  expect(
    await db.owner`select status,code from extension_jobs
    where id=${queued?.extension_job_id ?? ''}`,
  ).toEqual([{ status: 'failed', code: 'channel_off' }]);
  expect(await sends()).toEqual(before);
  await switched('{whatsapp,phone}');
  await w.send(lease, 'reply', { replyReference, body: 'Hello' });
});

const imaging = { name: 'Example Imaging', email: 'scans@example.com' };
let serviceAgents = 0;

/** One agent with a phone, WhatsApp and the workspace's inbox. Every provider is a fake. */
async function serviceAgent() {
  // Numbers and their provider IDs are unique in the whole database.
  const digits = String(1000 + serviceAgents++);
  const number = `+1202555${digits}`;
  const voice = {
    secret: 'journey-voice-secret',
    origin: 'https://voice.example.test',
    model: { provider: 'fake', model: 'voice' },
  };
  const dialer = {
    place: vi.fn<CustomerDialer['place']>(async () => ({
      callSid: `CA${randomUUID().replaceAll('-', '')}`,
    })),
    end: vi.fn<CustomerDialer['end']>(async () => undefined),
  };
  const content = {
    name: 'visit_booked',
    language: 'en',
    header: null,
    body: 'Your visit is on {{1}}.',
    footer: null,
    variables: ['1'],
    buttons: [],
  };
  const whatsapp = {
    lookup: vi.fn<WhatsAppProvider['lookup']>(async () => content as never),
    send: vi.fn<WhatsAppProvider['send']>(async () => ({
      messageSid: `MM${'e'.repeat(32)}`,
      status: 'queued',
    })),
  };
  const parts: { agents?: VoiceAgents } = {};
  const w = await jobInbox(await deployment(), (sql) => {
    const agents = new VoiceAgents(sql, {
      accounts: false,
      catalog: new ExtensionCatalog().runtime,
      voice,
      twilio: { accountSid: `AC${'a'.repeat(32)}`, authToken: 'synthetic' },
      dialer,
    });
    parts.agents = agents;
    return {
      calls: outboundCalls(sql, agents, ORIGIN, jobRules),
      whatsapp: new OutboundWhatsApp(sql, agents, whatsapp, ORIGIN, jobRules),
    };
  });
  const agents = parts.agents as VoiceAgents;
  const { workspaceId } = w;
  const admin: Caller = { workspaceId, actor: w.actor, scopes: ['admin'] };
  const { objects } = await agents.capabilities(admin);
  const object = (name: string) => {
    const found = objects.find((entry) => entry.name === name);
    if (!found) throw new Error(`missing ${name}`);
    return found;
  };
  const field = (name: string) =>
    object('person').fields.find((entry) => entry.name === name)?.id as string;
  const definition = voiceAgentDefinition.parse({
    name: 'Service agent',
    instructions: 'Accompany people until their treatment starts.',
    language: 'English',
    event: object('conversation').id,
    voice: { greeting: 'Hello.', outboundGreeting: 'Hello, this is the clinic.' },
    records: { match: [field('phones')], brief: [field('name')] },
    actions: [{ kind: 'end', name: 'end', description: 'End the call', channels: ['voice'] }],
  });
  const { id: agentId, updatedAt } = await inWorkspace(w.sql, workspaceId, async (tx) => {
    await lockSchemaShared(tx, workspaceId);
    return agents.propose(tx, admin, definition);
  });
  await agents.publish(admin, agentId, updatedAt);
  await assignCustomerNumber(db.owner, {
    number,
    providerId: `PN${randomUUID().replaceAll('-', '')}`,
    workspace: workspaceId,
    agent: agentId,
    confirmWorkspace: workspaceId,
  });
  await setCustomerNumberWhatsApp(db.owner, number, true);
  const [line] = await db.owner<{ id: string }[]>`
    select id from customer_numbers where number=${number}`;
  const numberId = line?.id as string;
  const { template } = (await changeWhatsAppTemplate(db.owner, workspaceId, {
    add: `HX${'d'.repeat(32)}`,
    provider: whatsapp,
  })) as { template: string };

  const plan = await w.plan(undefined, { family: [], outsideContacts: [imaging] });
  await inWorkspace(w.sql, workspaceId, (tx) =>
    runSchemaChange(tx, {
      ...admin,
      operations: [
        {
          op: 'create_object',
          object: {
            nameSingular: 'appointment',
            namePlural: 'appointments',
            labelSingular: 'Appointment',
            labelPlural: 'Appointments',
            fields: [
              { name: 'title', label: 'Title', type: 'text' },
              { name: 'startsAt', label: 'Starts', type: 'date_time' },
              { name: 'minutes', label: 'Minutes', type: 'number' },
              { name: 'doctor', label: 'Doctor', type: 'member' },
              {
                name: 'patient',
                label: 'Patient',
                type: 'relation',
                settings: { targetObject: 'person' },
              },
            ],
            labelField: 'title',
            calendar: {
              start: 'startsAt',
              duration: { field: 'minutes', unit: 'minutes' },
              blocks: { field: 'doctor' },
            },
          },
        },
      ],
    }),
  );
  const types = Object.fromEntries(
    (
      await db.owner<{ id: string; name: string }[]>`
        select id,name_singular as name from object_types where workspace_id=${workspaceId}`
    ).map(({ id, name }) => [name, id]),
  );
  const grants = {
    calendar: true as const,
    calls: { agentId, numberId },
    messages: { numberId, templates: [template] },
    records: [
      { operation: 'records.get', objectTypeId: types.person as string },
      { operation: 'records.get', objectTypeId: types.conversation as string },
      { operation: 'records.query', objectTypeId: types.conversation as string },
      { operation: 'records.upsert', objectTypeId: types.task as string },
      { operation: 'records.upsert', objectTypeId: types.appointment as string },
      { operation: 'records.patch', objectTypeId: types.appointment as string },
    ],
  };
  await db.owner`update job_plans set agent_id=${agentId} where id=${plan.planId}`;
  await db.owner`update job_plan_versions set grant_ceiling=grant_ceiling||${db.owner.json(grants)},
      intent_steps=intent_steps||${db.owner.json({
        message: { scope: 'job', operation: JOB_WHATSAPP_OPERATION },
        call: { scope: 'job', operation: JOB_CALL_OPERATION },
        task: { scope: 'job', operation: 'records.upsert' },
        book: { scope: 'job', operation: 'records.upsert' },
        move: { scope: 'job', operation: 'records.patch' },
      })} where id=${plan.versionId}`;
  const effect = (
    run: JobLease,
    kind: string,
    operation: string,
    step: string,
    input: Record<string, unknown>,
    item = 'first',
  ) =>
    w.broker.invoke(run, {
      kind,
      operation,
      intent: { scope: 'job', step, item },
      input,
    } as JobEffectRequest);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const day = (hour: number) => `${tomorrow}T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const book = (run: JobLease, patient: string, startsAt: string, item: string) =>
    effect(
      run,
      'record_write',
      'records.upsert',
      'book',
      {
        object: 'appointment',
        values: { title: 'Visit', startsAt, minutes: 60, doctor: w.actor.id, patient },
      },
      item,
    );
  return {
    ...w,
    effect,
    book,
    day,
    agents,
    admin,
    agentId,
    number,
    template,
    voiceSecret: voice.secret,
    conversations: new CustomerConversations(agents),
    dialer,
    whatsapp,
    plan: { ...plan, authority: { ...plan.authority, ...grants } as JobAuthority },
  };
}

it('accompanies one person by email, WhatsApp and phone, as one agent with one assignment', async () => {
  const w = await serviceAgent();
  const phone = '+12025550123';
  const created = await w.create('person', {
    name: { first: 'Noa', last: 'Example' },
    emails: 'noa@example.com',
    phones: { primary: { number: phone } },
  });
  const { jobId, lease } = await w.start(w.plan, created);
  const { effect, book, day } = w;

  // It writes first, and the answer brings it back to the same assignment.
  const { thread } = await w.send(lease, 'send', {
    to: 'noa@example.com',
    subject: 'Your visit',
    body: 'When can you come?',
  });
  await w.settle(lease, 'wait');
  w.receive('Noa <noa@example.com>', thread);
  await w.sync();
  const second = await w.claim(jobId);
  expect(second.deliveries).toEqual([expect.objectContaining({ kind: 'reply' })]);

  // It sees when the doctor is busy, never with whom, and books a free time.
  const other = await w.create('person', { name: { first: 'Eli', last: 'Private' } });
  await w.create('appointment', {
    title: 'Eli Private',
    startsAt: day(9),
    minutes: 60,
    doctor: w.actor.id,
    patient: other,
  });
  const calendar = await w.broker.read(second.lease, {
    operation: 'calendar.get',
    args: { from: day(8), to: day(17) },
  });
  expect(calendar).toMatchObject({
    availability: [{ coverage: 'complete', busy: [{ start: day(9), end: day(10) }] }],
  });
  expect(JSON.stringify(calendar)).not.toContain('Private');
  await expect(book(second.lease, created, day(9), 'taken')).rejects.toMatchObject({
    code: 'slot_unavailable',
  });
  await expect(book(second.lease, created, day(10), 'free')).resolves.toMatchObject({
    status: 'done',
  });

  // The same assignment can arrange a scan and answer the center in its own thread.
  const scan = await w.send(second.lease, 'send', {
    to: imaging.email,
    subject: 'A scan',
    body: 'Any openings?',
  });
  await w.settle(second.lease, 'wait');
  const answer = w.receive(imaging.email, scan.thread);
  const redirect = w.receive(imaging.email, scan.thread, ['unlisted@example.com']);
  await w.sync();
  const scanRun = await w.claim(jobId);
  const event = await w.eventOf(answer.email);
  if (!event) throw new Error('missing answer');
  const redirected = await w.eventOf(redirect.email);
  if (!redirected) throw new Error('missing redirected reply');
  expect((await w.broker.context(scanRun.lease)).deliveries.map(({ payload }) => payload)).toEqual(
    expect.arrayContaining(
      [event, redirected].map(({ event_id }) => expect.objectContaining({ eventId: event_id })),
    ),
  );
  await expect(
    w.invoke(scanRun.lease, 'reply', { replyReference: redirected.item, body: 'No' }),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  expect(
    await w.broker.read(scanRun.lease, {
      operation: 'events.content',
      args: { object: 'conversation', id: event.event_id },
    }),
  ).toContain('Thursday works.');
  await w.send(scanRun.lease, 'reply', { replyReference: event.item, body: 'Thursday is good.' });

  // It confirms on WhatsApp, with an approved template.
  await expect(
    effect(scanRun.lease, 'whatsapp', JOB_WHATSAPP_OPERATION, 'message', {
      object: 'person',
      id: created,
      template: w.template,
      variables: { '1': 'Thursday' },
    }),
  ).resolves.toMatchObject({ status: 'done' });
  expect(w.whatsapp.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ to: phone, from: w.number }),
  );
  await w.settle(scanRun.lease, 'wait');

  // Noa calls. The agent on the phone knows the assignment, and the assignment hears about the call.
  const open = await w.conversations.admitPhone({
    to: w.number,
    from: phone,
    callSid: `CA${randomUUID().replaceAll('-', '')}`,
    key: 'fixture',
  });
  if (!open || !('admission' in open) || !open.admission) throw new Error('nobody answered');
  const inbound = await w.conversations.claim(open.id, open.admission, w.voiceSecret);
  expect(inbound.session.instructions).toContain('"assignment":');
  const heard = await w.conversations.finish(open.id, inbound.token, {
    outcome: 'answered',
    summary: 'Noa asks for a person to call about the price.',
    transcript: [],
  });
  const third = await w.claim(jobId);
  expect(third.deliveries).toEqual([
    expect.objectContaining({ kind: 'event', payload: { recordId: heard.eventId } }),
  ]);

  // It hands the question to the team as a task about Noa, then calls to remind.
  await expect(
    effect(third.lease, 'record_write', 'records.upsert', 'task', {
      object: 'task',
      values: { title: 'Call Noa about the price', person: created },
    }),
  ).resolves.toMatchObject({ status: 'done' });
  await expect(
    effect(third.lease, 'call', JOB_CALL_OPERATION, 'call', {
      object: 'person',
      id: created,
      goal: 'Remind Noa about the visit.',
    }),
  ).resolves.toMatchObject({ status: 'done' });
  await w.settle(third.lease, 'wait');
  const placed = w.dialer.place.mock.lastCall?.[0];
  if (!placed) throw new Error('nobody was called');
  expect(placed).toMatchObject({ from: w.number, to: phone });
  const outbound = await w.conversations.claim(
    placed.stream.id,
    placed.stream.admission,
    w.voiceSecret,
  );
  await w.conversations.finish(placed.stream.id, outbound.token, {
    outcome: 'answered',
    summary: 'Noa is coming.',
    transcript: [],
  });

  // One assignment heard everything, once each, and ends.
  const last = await w.claim(jobId);
  expect(last.deliveries).toEqual([expect.objectContaining({ kind: 'call' })]);
  await w.settle(last.lease, 'finish');
  await w.sync();
  expect((await w.woke(jobId)).map(({ kind }) => kind)).toEqual([
    'reply',
    'reply',
    'reply',
    'event',
    'call',
  ]);
  expect(
    await db.owner`select count(*)::integer as n from jobs where plan_id=${w.plan.planId}`,
  ).toEqual([{ n: 1 }]);
});

it('runs an agent’s email capability as a queued tool, and searches only its own conversations', async () => {
  const d = await deployment();
  const w = await jobInbox(d);
  const { workspaceId, sql } = w;
  const admin: Caller = { workspaceId, actor: w.actor, scopes: ['admin'] };
  const agents = new VoiceAgents(sql, { accounts: false, catalog: d.catalog.runtime });
  const { objects } = await agents.capabilities(admin);
  const person = objects.find(({ name }) => name === 'person');
  const event = objects.find(({ name }) => name === 'conversation');
  const field = (name: string) => person?.fields.find((f) => f.name === name)?.id as string;
  const caller = (argument: string) => ({ source: 'caller', argument, type: 'string' });
  const definition = voiceAgentDefinition.parse({
    name: 'Mail agent',
    instructions: 'Help.',
    language: 'English',
    event: event?.id,
    voice: { greeting: 'Hello.' },
    records: { match: [field('phones')], brief: [field('name')] },
    actions: [
      { kind: 'conversations', name: 'past_conversations', description: 'Earlier conversations' },
      {
        kind: 'tool',
        name: 'email_patient',
        description: 'Email the patient',
        tool: 'inbox_send_email',
        inputs: { to: caller('to'), subject: caller('subject'), body: caller('body') },
        outputs: ['from'],
        example: { emailId: 'example', from: 'clinic@example.com' },
      },
    ],
  });
  const proposal = await inWorkspace(sql, workspaceId, async (tx) => {
    await lockSchemaShared(tx, workspaceId);
    return agents.propose(tx, admin, definition);
  });
  const { versionId } = await agents.publish(admin, proposal.id, proposal.updatedAt);
  const plan = await w.plan(undefined, { family: [], outsideContacts: [imaging] });
  await db.owner`update job_plans set agent_id=${proposal.id} where id=${plan.planId}`;
  const capabilities = new AssignmentCapabilities(
    sql,
    agents,
    { ready: jobToolReady, grant: jobToolGrant, binding: jobToolBinding },
    w.broker,
  );
  const use = (lease: JobLease, name: string, input: object) =>
    capabilities.use(lease, { name, versionId }, input, async () => {});

  // Another assignment writes to an outside contact, whose answer copies Dana.
  const dana = await w.person('Dana', 'dana@example.com');
  const other = await w.start(plan, await w.person('Noa', 'noa@example.com'));
  const scan = { to: imaging.email, subject: 'Scan', body: 'For Noa' };
  const { thread } = await w.send(other.lease, 'send', scan);
  d.resend.deliver(
    w.inbox.id,
    {
      direction: 'inbound',
      from: imaging.email,
      to: [w.inbox.address],
      cc: ['dana@example.com'],
      reply_to: [],
      subject: 'Private scan result',
      text: 'About Noa.',
      html: null,
      attachments: [],
    },
    thread,
  );
  w.receive('Dana <dana@example.com>');
  await w.sync();

  // The plan itself grants no tool: only the capability allows this one.
  const bare = { ...plan, authority: { ...plan.authority, tools: [], accounts: [] } };
  const { lease } = await w.start(bare, dana);
  const [leaked] = await db.owner`select 1 from event_links l join records r on r.id=l.event_id
    where l.record_id=${dana} and r.data::text like '%Private scan result%'`;
  expect(leaked).toBeDefined();
  const past = await use(lease, 'past_conversations', {});
  expect(past).toMatchObject({ output: { conversations: [{ title: 'Re: your visit' }] } });

  const message = { to: 'dana@example.com', subject: 'Your visit', body: 'See you.' };
  const queued = await use(lease, 'email_patient', message);
  if (!('effect' in queued)) throw new Error('missing effect');
  expect(queued.effect.status).toBe('pending');
  const [row] = await db.owner<{ extension_job_id: string }[]>`
    select extension_job_id from job_actions where id=${queued.effect.actionId}`;
  await w.run(row?.extension_job_id ?? '');
  const done = await use(lease, 'email_patient', message);
  expect(done).toMatchObject({ effect: { status: 'done', actionId: queued.effect.actionId } });
  // Only the published output, however the result is read.
  const [stored] = await db.owner<{ result: object }[]>`
    select result from job_actions where id=${queued.effect.actionId}`;
  expect(Object.keys(stored?.result ?? {})).toContain('emailId');
  for (const effect of [
    'effect' in done ? done.effect : undefined,
    await w.broker.poll(lease, queued.effect.actionId),
  ])
    expect(Object.keys(effect?.result ?? {})).toEqual(['from']);

  // A capability withdrawn while its tool waits ends the tool, and nothing goes out.
  const waiting = await use(lease, 'email_patient', { ...message, body: 'Again.' });
  if (!('effect' in waiting)) throw new Error('missing effect');
  const [late] = await db.owner<{ extension_job_id: string }[]>`
    select extension_job_id from job_actions where id=${waiting.effect.actionId}`;
  await db.owner`update voice_agents set pause_reason='admin' where id=${proposal.id}`;
  await expect(w.run(late?.extension_job_id ?? '')).rejects.toThrow('missing claim');
  expect(
    await db.owner`select status from extension_jobs where id=${late?.extension_job_id ?? ''}`,
  ).toEqual([{ status: 'cancelled' }]);
});

it('keeps simultaneous replies from one outside person private to the sending assignments', async () => {
  const w = await serviceAgent();
  const contact = await w.person(imaging.name, imaging.email);
  const observer = await w.start(w.plan, contact);
  const jobs = [];
  for (const name of ['A', 'B']) {
    const person = await w.person(name);
    const job = await w.start(w.plan, person);
    const message = { subject: 'Scan', body: `For patient ${name}` };
    await expect(
      w.invoke(job.lease, 'send', { ...message, to: 'other@example.com' }),
    ).rejects.toMatchObject({ code: 'job_family_fence' });
    const sent = await w.send(job.lease, 'send', { ...message, to: imaging.email });
    await w.settle(job.lease, 'wait');
    jobs.push({ ...job, ...sent, person });
  }
  const unrelated = w.receive(imaging.email);
  await w.sync();
  const replies = jobs.map(({ thread }) => w.receive(imaging.email, thread));
  // The inbox imports both arrivals in one poll, serially on its installation.
  await w.sync();
  const content = (lease: JobLease, id: string) =>
    w.broker.read(lease, { operation: 'events.content', args: { object: 'conversation', id } });
  expect(await w.woke(observer.jobId)).toEqual([]);
  for (const [index, job] of jobs.entries()) {
    const own = await w.eventOf(replies[index]?.email ?? '');
    const sent = await w.eventOf(job.emailId);
    const other = await w.eventOf(replies[1 - index]?.email ?? '');
    const stranger = await w.eventOf(unrelated.email);
    if (!own || !sent || !other || !stranger) throw new Error('missing thread events');
    expect(await w.woke(job.jobId)).toMatchObject([
      { kind: 'reply', payload: { eventId: own.event_id } },
    ]);
    const { lease } = await w.claim(job.jobId);
    expect((await w.broker.context(lease)).deliveries).toMatchObject([
      { kind: 'reply', payload: { eventId: own.event_id } },
    ]);
    expect(await content(lease, own.event_id)).toContain('Thursday works.');
    expect(await content(lease, sent.event_id)).toContain('For patient');
    expect(await content(observer.lease, own.event_id)).toBeNull();
    expect(await content(lease, other.event_id)).toBeNull();
    expect(await content(lease, stranger.event_id)).toBeNull();
    expect(
      await w.broker.read(lease, {
        operation: 'records.get',
        args: { object: 'person', id: contact },
      }),
    ).toBeNull();
    expect(
      await w.broker.read(lease, { operation: 'records.query', args: { object: 'conversation' } }),
    ).toMatchObject({ count: 2 });
    await expect(
      w.invoke(lease, 'reply', { replyReference: other.item, body: 'No' }),
    ).rejects.toMatchObject({ code: 'job_thread_owned' });
    await expect(
      w.invoke(lease, 'reply', { replyReference: stranger.item, body: 'No' }),
    ).rejects.toMatchObject({ code: 'job_family_fence' });
    const cite = (source: string) =>
      w.effect(lease, 'record_write', 'records.upsert', 'task', {
        object: 'task',
        values: { title: 'Confirm Thursday', person: job.person },
        source,
      });
    await expect(cite(other.event_id)).rejects.toMatchObject({ code: 'job_family_fence' });
    await expect(cite(own.event_id)).resolves.toMatchObject({ status: 'done' });
    await w.send(lease, 'reply', { replyReference: own.item, body: 'Confirmed.' });
  }
});

it('gives one slot to one of two assignments that book it at the same time', async () => {
  const w = await serviceAgent();
  const people = [
    await w.create('person', { name: { first: 'Noa', last: 'Example' } }),
    await w.create('person', { name: { first: 'Dana', last: 'Example' } }),
  ];
  const runs = await Promise.all(
    people.map(async (id) => ({ id, ...(await w.start(w.plan, id)) })),
  );
  const results = await Promise.allSettled(
    runs.map(({ id, lease }) => w.book(lease, id, w.day(9), 'race')),
  );
  expect(results.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
  expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
    reason: { code: 'slot_unavailable' },
  });
  const booked = await db.owner<
    { id: string; patient: string }[]
  >`select r.id,l.target_record_id as patient
    from records r join record_links l on l.source_record_id=r.id
    where r.workspace_id=${w.workspaceId} and r.label='Visit'`;
  expect(booked).toHaveLength(1);

  // Moving a visit checks the new time, and never collides with itself.
  const [visit] = booked;
  const run = runs.find(({ id }) => id === visit?.patient);
  if (!visit || !run) throw new Error('nobody booked');
  const move = (startsAt: string, item: string) =>
    w.effect(
      run.lease,
      'record_write',
      'records.patch',
      'move',
      { object: 'appointment', id: visit.id, values: { startsAt } },
      item,
    );
  await w.create('appointment', {
    title: 'Taken',
    startsAt: w.day(13),
    minutes: 60,
    doctor: w.actor.id,
  });
  await expect(move(w.day(13), 'taken')).rejects.toMatchObject({ code: 'slot_unavailable' });
  // The answer about other people's time is only for a write the plan may make.
  await db.owner`update jobs set authority=jsonb_set(authority,'{records}','[]') where id=${run.jobId}`;
  for (const [hour, item] of [
    [13, 'busy'],
    [15, 'open'],
  ] as const)
    await expect(move(w.day(hour), item)).rejects.toMatchObject({
      code: 'job_operation_forbidden',
    });
  await db.owner`update jobs set authority=jsonb_set(authority,'{records}',${db.owner.json(w.plan.authority.records)})
    where id=${run.jobId}`;
  const later = w.day(9).replace(':00:00', ':30:00');
  await expect(move(later, 'later')).resolves.toMatchObject({ status: 'done' });
  // A time too long to confirm is refused like a taken one.
  const months = { minutes: 63 * 24 * 60 };
  await expect(
    w.effect(run.lease, 'record_write', 'records.patch', 'move', {
      object: 'appointment',
      id: visit.id,
      values: months,
    }),
  ).rejects.toMatchObject({ code: 'slot_unavailable' });
  // A visit already under way counts only from now on.
  const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();
  await w.create('appointment', {
    title: 'Over',
    startsAt: hours(-3),
    minutes: 60,
    doctor: w.actor.id,
  });
  await expect(w.book(run.lease, run.id, hours(-2.5), 'over')).resolves.toMatchObject({
    status: 'done',
  });
  await expect(
    w.effect(
      run.lease,
      'record_write',
      'records.upsert',
      'book',
      {
        object: 'appointment',
        values: {
          title: 'Long visit',
          startsAt: hours(-2.8),
          minutes: 180,
          doctor: w.actor.id,
          patient: run.id,
        },
      },
      'under-way',
    ),
  ).resolves.toMatchObject({ status: 'done' });
  // The same request twice at once is one booking with one answer.
  const twice = await Promise.all([
    w.book(run.lease, run.id, w.day(15), 'twice'),
    w.book(run.lease, run.id, w.day(15), 'twice'),
  ]);
  expect(twice[0]).toMatchObject({ status: 'done' });
  expect(twice[1]?.result).toEqual(twice[0]?.result);
});
