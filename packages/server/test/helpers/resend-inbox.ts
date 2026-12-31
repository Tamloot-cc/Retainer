import { randomUUID } from 'node:crypto';
import { executeResendInbox } from '@retainer/runner/resend-inbox';
import { RESEND_INBOX, resendInboxManifest } from '@retainer/runner/resend-inbox-contract';
import { expect } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { ExecutionRegistry, ExtensionExecutor } from '../../src/worker/extensions.js';
import { startTestApp } from './app.js';
import type { TestDatabase } from './db.js';
import { testRunTokens } from './model.js';

export const DOMAIN = 'inbox.retainer.test';
export const ORIGIN = 'https://retainer.test';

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
  function deliver(
    inbox: string,
    email: Omit<Email, 'id' | 'received_at'> & { received_at?: string },
    thread?: string,
  ) {
    const id = thread ?? randomUUID();
    const record = threads.get(id) ?? { inbox, emails: [] };
    const stored = { received_at: new Date().toISOString(), ...email, id: randomUUID() };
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
export async function resendDeployment(
  db: TestDatabase,
  options: { overlapSetup?: boolean; newer?: string } = {},
) {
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
    /** Carries out the tool calls that wait, such as an agent's sends. */
    async function drainTools() {
      const waiting = await db.owner<{ id: string }[]>`select id from extension_jobs
        where installation_id=${id} and status='queued' and trigger_kind='tool'`;
      for (const { id: job } of waiting) {
        const claimed = await queue.claim(workspace.id, job, 'resend-inbox-tool');
        if (claimed) await executor.execute(claimed);
      }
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
      drainTools,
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
