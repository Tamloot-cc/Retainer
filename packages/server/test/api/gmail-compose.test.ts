import { randomUUID } from 'node:crypto';
import { type ExecutionResult, type Invocation, RetryLater } from '@retainer/extension';
import { executeGmail } from '@retainer/runner/gmail';
import { GMAIL, gmailManifest } from '@retainer/runner/gmail-contract';
import { generateKeyPair } from 'jose';
import { afterEach, expect, it, vi } from 'vitest';
import { extensionMailboxes } from '../../src/agents/mail.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const origin = 'https://retainer.test';
const authConfigId = 'ac_retainer-gmail';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** The raw draft as Gmail would expose its headers and decoded MIME parts. */
function decode(raw: string) {
  const message = Buffer.from(raw, 'base64url').toString('utf8');
  const [head = ''] = message.split('\r\n\r\n', 1);
  const boundary = /multipart\/alternative; boundary="([^"]+)"/.exec(head)?.[1];
  const parts = (boundary ? message.split(`--${boundary}`).slice(1, -1) : [message]).map((part) => {
    const [headers = '', body = ''] = part.split('\r\n\r\n');
    return {
      mimeType: /^Content-Type: ([^;]+);/im.exec(headers)?.[1],
      body: { data: Buffer.from(body, 'base64').toString('base64url') },
    };
  });
  return { head, parts };
}

it('drafts and sends from a member mailbox that allowed it, once per tool call', async () => {
  const manifest = gmailManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const [release] = catalog.list();
  if (!release) throw new Error('missing Gmail release');
  const pair = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'test',
    signingKey: pair.privateKey,
    verificationKey: pair.publicKey,
  });
  const t = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: new Set([release.digest]),
    runTokens: tokens,
  });
  const { workspace, keys } = await t.setupWorkspace(
    { name: 'Gmail compose' },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
      member: { actor: { type: 'user', id: 'member' }, scopes: ['read', 'write'] },
    },
  );
  const release_ = {
    registrationId: GMAIL.registration,
    version: manifest.version,
    settings: { historyDays: 2 },
  };
  const preview = await t.request('/v1/extensions/preview', { key: keys.admin, body: release_ });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const installation = await t.request('/v1/extensions', {
    key: keys.admin,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { ...release_, planDigest: preview.body.planDigest },
  });
  expect(installation.status, JSON.stringify(installation.body)).toBe(201);
  const id = installation.body.id as string;
  const base = `/v1/extensions/${id}`;
  const queue = new ExtensionQueue(t.sql, catalog.runtime);
  const queued = async (trigger: string) => {
    const [job] = await db.owner<{ id: string }[]>`
      select id from extension_jobs where installation_id=${id} and trigger_kind=${trigger}
        and status='queued' order by created_at,id limit 1`;
    return job?.id;
  };
  const run = async (job: string, complete = true): Promise<ExecutionResult> => {
    await db.owner`update extension_jobs set available_at=clock_timestamp() where id=${job}`;
    const claimed = await queue.claim(workspace.id, job, 'compose-test');
    if (!claimed) throw new Error('could not claim the job');
    const runToken = await tokens.issue(t.sql, claimed, GMAIL.registration, claimed.scopes);
    // As the runner's entry point settles it: a thrown RetryLater is a retry.
    const result = await executeGmail(
      {
        protocolVersion: 1,
        runId: claimed.jobId,
        attempt: claimed.attempt,
        installationId: id,
        releaseDigest: claimed.releaseDigest,
        functionId: claimed.functionId,
        input: claimed.input as Invocation['input'],
        apiOrigin: origin,
        runToken,
        deadline: claimed.deadline.toISOString(),
      },
      AbortSignal.timeout(10000),
      ((url: URL, init?: RequestInit) => t.inProcessFetch(url, init)) as typeof fetch,
    ).catch((error: unknown): ExecutionResult => {
      if (error instanceof RetryLater) return { status: 'retry', code: error.code };
      throw error;
    });
    if (complete) await queue.complete(claimed, result);
    return result;
  };
  const runQueued = async (trigger: string) => {
    const job = await queued(trigger);
    if (!job) throw new Error(`no queued ${trigger} job`);
    expect(await run(job)).toEqual({ status: 'succeeded' });
  };
  const install = await queued('install');
  if (install) {
    const claimed = await queue.claim(workspace.id, install, 'compose-test');
    if (claimed) await queue.complete(claimed, { status: 'succeeded' });
  }
  const person = async (values: Record<string, unknown>) => {
    const response = await t.request('/v1/objects/person/records', {
      key: keys.member,
      body: { values },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.id as string;
  };
  const dana = await person({ name: 'Dana', emails: 'dana@example.test' });
  const nobody = await person({ name: 'No email' });

  // Model Google responses inside the Composio proxy envelope.
  let userId = '';
  const drafts: { raw: string; threadId?: string }[] = [];
  const sends: string[] = [];
  let sendStatus = [200];
  let sentReply: { id: string; parts: ReturnType<typeof decode>['parts'] } | undefined;
  const receivedAt = String(Date.now() - 3_600_000);
  const sentAt = String(Date.now() - 1000);
  vi.stubEnv('COMPOSIO_API_KEY', 'gmail-test');
  vi.stubEnv('RETAINER_GMAIL_COMPOSIO_AUTH_CONFIG_ID', authConfigId);
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('https://backend.composio.dev');
    const key = new Headers(init.headers).get('x-api-key');
    if (url.pathname === '/api/v3.1/connected_accounts/link') {
      expect(key).toBe('gmail-test');
      const request = JSON.parse(String(init.body));
      expect(request.auth_config_id).toBe(authConfigId);
      userId = request.user_id;
      return Response.json({
        connected_account_id: 'ca_mailbox-test',
        redirect_url: 'https://connect.composio.dev/test',
        expires_at: new Date(Date.now() + 600000).toISOString(),
      });
    }
    if (url.pathname === '/api/v3.1/connected_accounts/ca_mailbox-test') {
      expect(key).toBe('gmail-test');
      return Response.json({
        id: 'ca_mailbox-test',
        toolkit: { slug: 'gmail' },
        auth_config: { id: authConfigId },
        user_id: userId,
        status: 'ACTIVE',
        is_disabled: false,
        state: { val: { scope: 'https://mail.google.com/' } },
      });
    }
    expect(key).toBe('gmail-test');
    expect(url.pathname).toBe('/api/v3.1/tools/execute/proxy');
    const proxy = JSON.parse(String(init.body));
    expect(proxy.connected_account_id).toBe('ca_mailbox-test');
    expect(proxy.user_id).toBe(userId);
    const { pathname, searchParams } = new URL(proxy.endpoint);
    const path = pathname.replace('/gmail/v1/users/me/', '');
    const reply = (data: unknown, status = 200) => Response.json({ status, data });
    if (path === 'profile') return reply({ emailAddress: 'me@example.test', historyId: '100' });
    if (path === 'history')
      return reply({
        historyId: sentReply ? '102' : '101',
        ...(sentReply ? { history: [{ messagesAdded: [{ message: { id: sentReply.id } }] }] } : {}),
      });
    if (path === 'messages') return reply({ messages: [{ id: 'inbound', threadId: 'thread-1' }] });
    if (path === 'messages/inbound')
      return reply({
        id: 'inbound',
        threadId: 'thread-1',
        labelIds: ['INBOX'],
        internalDate: receivedAt,
        payload: {
          headers: [
            { name: 'From', value: 'dana@example.test' },
            { name: 'To', value: 'me@example.test' },
            { name: 'Subject', value: 'Renewal' },
            { name: 'Message-ID', value: '<inbound@example.test>' },
          ],
          ...(searchParams.get('format') === 'FULL'
            ? {
                mimeType: 'text/plain',
                body: { data: Buffer.from('Renew?').toString('base64url') },
              }
            : {}),
        },
      });
    if (sentReply && path === `messages/${sentReply.id}`)
      return reply({
        id: sentReply.id,
        threadId: 'thread-1',
        labelIds: ['SENT'],
        internalDate: sentAt,
        payload: {
          headers: [
            { name: 'From', value: 'me@example.test' },
            { name: 'To', value: 'dana@example.test' },
            { name: 'Subject', value: 'Re: Renewal' },
            { name: 'Message-ID', value: '<sent-reply@example.test>' },
          ],
          mimeType: 'multipart/alternative',
          parts: sentReply.parts,
        },
      });
    expect(proxy.method).toBe('POST');
    const body = proxy.body;
    if (path === 'drafts') {
      drafts.push(body.message);
      const n = drafts.length;
      return reply({
        id: `draft-${n}`,
        message: { id: `draft-message-${n}`, threadId: body.message.threadId ?? `new-${n}` },
      });
    }
    if (path === 'drafts/send') {
      sends.push(body.id);
      const status = sendStatus.shift() ?? 200;
      if (status !== 200) return reply({ error: { code: status } }, status);
      return reply({ id: `sent-${sends.length}`, threadId: 'thread-1' });
    }
    throw new Error(`unexpected Gmail call ${path}`);
  });

  // Allowing drafting and sending records separate consent in Retainer.
  const attempt = await t.request(`${base}/connections/gmail/authorize`, {
    key: keys.member,
    body: { shareGmail: true, historyDays: 2, allowSending: true },
  });
  expect(attempt.status, JSON.stringify(attempt.body)).toBe(201);
  const connected = await t.request(`${base}/connections/gmail/complete`, {
    key: keys.member,
    body: { attemptId: attempt.body.attemptId },
  });
  expect(connected.status, JSON.stringify(connected.body)).toBe(200);
  const connectionId = connected.body.id as string;
  await runQueued('connect');
  const poll = async () => {
    await queue.scheduleTick(workspace.id, id);
    await db.owner`update extension_schedules set next_due_at=clock_timestamp()-interval '1 second'
      where installation_id=${id} and function_id=${GMAIL.poll}`;
    await queue.scheduleTick(workspace.id, id);
    await runQueued('schedule');
    while (await queued('job')) await runQueued('job');
  };
  await poll();
  const [inbound] = await db.owner<{ id: string }[]>`
    select message_id as id from gmail_deliveries where provider_message_id='inbound'`;
  if (!inbound) throw new Error('the inbound message was not imported');

  const [owner] = await db.owner<{ owner_id: string }[]>`
    select owner_id from extension_connections where id=${connectionId}`;
  const runtime = db.connect({ role: RUNTIME_ROLE });
  const toolQueue = new ExtensionQueue(runtime, catalog.runtime);
  const gmail = extensionMailboxes(runtime, catalog.runtime, toolQueue).gmail;
  if (!gmail) throw new Error('missing Gmail adapter');
  await inWorkspace(runtime, workspace.id, async (tx) => {
    const mailbox = await gmail.mailbox(tx, workspace.id, connectionId);
    if (!mailbox) throw new Error('mailbox unavailable');
    const resolved = await gmail.resolve(tx, workspace.id, mailbox.account, {
      tool: 'email_reply',
      input: { replyTo: inbound.id, text: 'Thanks' },
    });
    expect(resolved.recipients).toEqual(['dana@example.test']);
  });
  const call = (functionId: string, input: Record<string, unknown>) =>
    inWorkspace(runtime, workspace.id, (tx) =>
      toolQueue.enqueueTool(tx, workspace.id, {
        installationId: id,
        connectionId,
        functionId,
        input,
        dedupeKey: randomUUID(),
        cause: [],
        depth: 0,
        expiresAt: new Date(Date.now() + 600_000),
        callerUserId: owner?.owner_id ?? null,
      }),
    );

  // A draft: Person and address recipients, a non-ASCII subject, nothing sent.
  const draft = await run(
    await call(GMAIL.draft, {
      to: [{ person: dana }],
      cc: [{ email: 'Copy@Example.test' }],
      subject: 'Renewal ✓',
      body: 'Hi Dana,\nThe draft.',
    }),
  );
  expect(draft).toMatchObject({
    status: 'succeeded',
    output: { draftId: 'draft-1', messageId: 'draft-message-1', threadId: 'new-1' },
  });
  if (draft.status !== 'succeeded') throw new Error('draft failed');
  expect((draft.output as { link: string }).link).toContain('authuser=me%40example.test');
  expect(sends).toEqual([]);
  const first = decode(drafts[0]?.raw ?? '');
  expect(first.head).toContain('To: dana@example.test');
  expect(first.head).toContain('Cc: copy@example.test');
  expect(first.head).toContain(
    `Subject: =?UTF-8?B?${Buffer.from('Renewal ✓').toString('base64')}?=`,
  );
  expect(first.head).not.toContain('In-Reply-To');
  expect(first.parts).toEqual([
    {
      mimeType: 'text/plain',
      body: { data: Buffer.from('Hi Dana,\r\nThe draft.').toString('base64url') },
    },
  ]);

  // A worker that loses its lease leaves the call running; another worker
  // takes it over. A tool call does not retry, so this is when it runs twice.
  const takeOver = (job: string) =>
    db.owner`update extension_jobs set lease_until=clock_timestamp()-interval '1 second' where id=${job}`;

  // A reply in the thread. The first worker dies while Gmail is down as it
  // sends; the next finishes the same draft instead of writing another.
  sendStatus = [503, 200];
  const replyBody = 'שלום דנה,\nתודה!\nSee you soon.';
  const reply = await call(GMAIL.send, {
    to: [{ person: dana }],
    body: replyBody,
    replyTo: inbound.id,
  });
  expect(await run(reply, false)).toEqual({ status: 'retry', code: 'api_unavailable' });
  await takeOver(reply);
  expect(await run(reply)).toEqual({
    status: 'succeeded',
    output: {
      messageId: 'sent-2',
      threadId: 'thread-1',
      link: expect.stringContaining('#all/sent-2'),
    },
  });
  expect(drafts).toHaveLength(2);
  expect(sends).toEqual(['draft-2', 'draft-2']);
  expect(drafts[1]?.threadId).toBe('thread-1');
  const second = decode(drafts[1]?.raw ?? '');
  expect(second.head).toContain('Subject: Re: Renewal');
  expect(second.head).toContain('In-Reply-To: <inbound@example.test>');
  expect(second.head).toContain('References: <inbound@example.test>');
  expect(second.parts.map((part) => part.mimeType)).toEqual(['text/plain', 'text/html']);
  expect(await db.owner`select state,draft_id from gmail_outbox where job_id=${reply}`).toEqual([
    { state: 'sent', draft_id: 'draft-2' },
  ]);

  // Gmail may report the same message in successive history reads. Import its
  // plain text once, even though there is also an HTML alternative.
  sentReply = { id: 'sent-2', parts: second.parts };
  await poll();
  await poll();
  expect(
    await db.owner`select b.body from gmail_deliveries d
      join event_bodies b on b.event_id=d.message_id
      where d.workspace_id=${workspace.id} and d.provider_message_id=${sentReply.id}`,
  ).toEqual([{ body: replyBody }]);
  expect(
    await db.owner`select body from event_bodies where workspace_id=${workspace.id}`,
  ).toHaveLength(2);

  // A draft that is gone by the retry was sent or deleted: never send again.
  sendStatus = [503, 404];
  const lost = await call(GMAIL.send, {
    to: [{ email: 'x@example.test' }],
    subject: 'S',
    body: 'B',
  });
  expect(await run(lost, false)).toEqual({ status: 'retry', code: 'api_unavailable' });
  await takeOver(lost);
  expect(await run(lost)).toEqual({ status: 'failed', code: 'gmail_send_unconfirmed' });
  expect(sends.slice(2)).toEqual(['draft-3', 'draft-3']);

  // Refusals the person can act on.
  const sent = drafts.length;
  expect(await run(await call(GMAIL.draft, { to: [{ person: nobody }], body: 'B' }))).toEqual({
    status: 'failed',
    code: 'person_without_email',
  });
  expect(
    await run(
      await call(GMAIL.send, { to: [{ email: 'x@example.test' }], body: 'B', replyTo: dana }),
    ),
  ).toEqual({ status: 'failed', code: 'not_an_email' });
  const company = await t.request('/v1/objects/company/records', {
    key: keys.member,
    body: { values: { name: 'Acme' } },
  });
  expect(company.status, JSON.stringify(company.body)).toBe(201);
  expect(
    await run(await call(GMAIL.send, { to: [{ person: company.body.id }], body: 'B' })),
  ).toEqual({ status: 'failed', code: 'not_a_person' });
  await db.owner`update extension_connections set settings=settings||'{"gmailCompose":false}'
    where id=${connectionId}`;
  expect(await run(await call(GMAIL.draft, { to: [{ person: dana }], body: 'B' }))).toEqual({
    status: 'failed',
    code: 'gmail_send_not_allowed',
  });
  expect(drafts).toHaveLength(sent);

  // Gmail authorization allocates a fresh connection ID for the same member.
  const replacement = randomUUID();
  await db.owner`update extension_connections set state='disconnected',generation=generation+1,disconnected_at=now() where id=${connectionId}`;
  await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,settings)
    select ${replacement},workspace_id,installation_id,owner,owner_id,'active','{"gmailCompose":true}' from extension_connections where id=${connectionId}`;
  const rebound = await inWorkspace(runtime, workspace.id, (tx) =>
    gmail.mailbox(tx, workspace.id, connectionId),
  );
  expect(rebound?.account.connectionId).toBe(replacement);

  // An outbox row goes with its job when job retention deletes it.
  await db.owner`delete from extension_jobs where id=${reply}`;
  expect(await db.owner`select 1 from gmail_outbox where job_id=${reply}`).toHaveLength(0);
  expect(await db.owner`select 1 from gmail_outbox where job_id=${lost}`).toHaveLength(1);
});
