import { randomUUID } from 'node:crypto';
import { type ExecutionResult, type Invocation, RetryLater } from '@retainer/extension';
import { executeGmail } from '@retainer/runner/gmail';
import { GMAIL, gmailManifest } from '@retainer/runner/gmail-contract';
import { generateKeyPair } from 'jose';
import { afterEach, expect, it, vi } from 'vitest';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const origin = 'https://retainer.test';
const readonly = 'https://www.googleapis.com/auth/gmail.readonly';
const compose = 'https://www.googleapis.com/auth/gmail.compose';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** The headers and decoded text of a `raw` message Gmail received. */
function decode(raw: string) {
  const [head = '', body = ''] = Buffer.from(raw, 'base64url').toString('utf8').split('\r\n\r\n');
  return { head, text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8') };
}

it('drafts and sends from a member mailbox that allowed it, once per tool call', async () => {
  const manifest = gmailManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    serverRange: '>=0.1.0 <0.2.0',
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

  // Gmail through Nango, as far as these tests need it.
  let tags: Record<string, string> = {};
  const drafts: { raw: string; threadId?: string }[] = [];
  const sends: string[] = [];
  let sendStatus = [200];
  const receivedAt = String(Date.now() - 3_600_000);
  vi.stubEnv('RETAINER_GMAIL_NANGO_CONTROL_KEY', 'control-test');
  vi.stubEnv('RETAINER_GMAIL_NANGO_PROXY_KEY', 'proxy-test');
  vi.stubEnv('RETAINER_GMAIL_NANGO_INTEGRATION_ID', 'retainer-gmail');
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('https://api.nango.dev');
    const { pathname, searchParams } = url;
    if (pathname === '/connect/sessions') {
      const request = JSON.parse(String(init.body));
      expect(
        request.integrations_config_defaults['retainer-gmail'].connection_config
          .oauth_scopes_override,
      ).toBe(`${readonly},${compose}`);
      tags = request.tags;
      return Response.json({
        data: {
          token: 'connect-token',
          connect_link: 'https://connect.nango.dev/test',
          expires_at: new Date(Date.now() + 600000).toISOString(),
        },
      });
    }
    const row = {
      connection_id: 'mailbox-test',
      provider: 'google-mail',
      provider_config_key: 'retainer-gmail',
      tags,
    };
    if (pathname === '/connections') return Response.json({ connections: [row] });
    if (pathname === '/connections/mailbox-test')
      return Response.json({
        ...row,
        credentials: { type: 'OAUTH2', raw: { scope: `${readonly} ${compose}` } },
      });
    expect(new Headers(init.headers).get('connection-id')).toBe('mailbox-test');
    const path = pathname.replace('/proxy/gmail/v1/users/me/', '');
    if (path === 'profile')
      return Response.json({ emailAddress: 'me@example.test', historyId: '100' });
    if (path === 'history') return Response.json({ historyId: '101' });
    if (path === 'messages')
      return Response.json({ messages: [{ id: 'inbound', threadId: 'thread-1' }] });
    if (path === 'messages/inbound')
      return Response.json({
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
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body));
    if (path === 'drafts') {
      drafts.push(body.message);
      const n = drafts.length;
      return Response.json({
        id: `draft-${n}`,
        message: { id: `draft-message-${n}`, threadId: body.message.threadId ?? `new-${n}` },
      });
    }
    if (path === 'drafts/send') {
      sends.push(body.id);
      const status = sendStatus.shift() ?? 200;
      if (status !== 200) return Response.json({ error: { code: status } }, { status });
      return Response.json({ id: `sent-${sends.length}`, threadId: 'thread-1' });
    }
    throw new Error(`unexpected Gmail call ${path}`);
  });

  // Allowing drafting and sending asks Google for gmail.compose as well.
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
  await queue.scheduleTick(workspace.id, id);
  await db.owner`update extension_schedules set next_due_at=clock_timestamp()-interval '1 second'
    where installation_id=${id} and function_id=${GMAIL.poll}`;
  await queue.scheduleTick(workspace.id, id);
  await runQueued('schedule');
  while (await queued('job')) await runQueued('job');
  const [inbound] = await db.owner<{ id: string }[]>`
    select message_id as id from gmail_deliveries where provider_message_id='inbound'`;
  if (!inbound) throw new Error('the inbound message was not imported');

  const [owner] = await db.owner<{ owner_id: string }[]>`
    select owner_id from extension_connections where id=${connectionId}`;
  const runtime = db.connect({ role: RUNTIME_ROLE });
  const toolQueue = new ExtensionQueue(runtime, catalog.runtime);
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
  expect(first.text).toBe('Hi Dana,\r\nThe draft.');

  // A worker that loses its lease leaves the call running; another worker
  // takes it over. A tool call does not retry, so this is when it runs twice.
  const takeOver = (job: string) =>
    db.owner`update extension_jobs set lease_until=clock_timestamp()-interval '1 second' where id=${job}`;

  // A reply in the thread. The first worker dies while Gmail is down as it
  // sends; the next finishes the same draft instead of writing another.
  sendStatus = [503, 200];
  const reply = await call(GMAIL.send, {
    to: [{ person: dana }],
    body: 'Following up.',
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
  expect(await db.owner`select state,draft_id from gmail_outbox where job_id=${reply}`).toEqual([
    { state: 'sent', draft_id: 'draft-2' },
  ]);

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

  // An outbox row goes with its job when job retention deletes it.
  await db.owner`delete from extension_jobs where id=${reply}`;
  expect(await db.owner`select 1 from gmail_outbox where job_id=${reply}`).toHaveLength(0);
  expect(await db.owner`select 1 from gmail_outbox where job_id=${lost}`).toHaveLength(1);
});
