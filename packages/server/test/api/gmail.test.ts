import { createHash, randomUUID } from 'node:crypto';
import type { Invocation } from '@retainer/extension';
import { executeGmail } from '@retainer/runner/gmail';
import { GMAIL, gmailManifest } from '@retainer/runner/gmail-contract';
import { generateKeyPair } from 'jose';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanGmailAuthorizations } from '../../src/extension-runtime/gmail-cleanup.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const origin = 'https://retainer.test';
const memberId = `member | ${'a'.repeat(256)}`;
const mailboxScope = 'https://mail.google.com/';
const authConfigId = 'ac_retainer-gmail';

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('connects with consent, imports qualifying Gmail text, backfills new People, and releases Composio on disconnect', async () => {
  const manifest = gmailManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    serverRange: '>=0.1.0 <0.3.0',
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
    { name: 'Gmail' },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
      member: { actor: { type: 'user', id: memberId }, scopes: ['read', 'write'] },
      other: { actor: { type: 'user', id: 'other' }, scopes: ['read', 'write'] },
    },
  );
  const install = {
    registrationId: GMAIL.registration,
    version: manifest.version,
    settings: { historyDays: 2 },
  };
  const preview = await t.request('/v1/extensions/preview', { key: keys.admin, body: install });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const installation = await t.request('/v1/extensions', {
    key: keys.admin,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { ...install, planDigest: preview.body.planDigest },
  });
  expect(installation.status, JSON.stringify(installation.body)).toBe(201);
  const id = installation.body.id as string;
  const previousId = randomUUID();
  await db.owner`insert into extension_connections
    (id, workspace_id, installation_id, owner, owner_id, state, settings)
    values(${previousId}, ${workspace.id}, ${id}, ${db.owner.json({ type: 'user', id: memberId })},
      ${memberId}, 'active', ${db.owner.json({ gmailAddress: 'mailbox@example.test' })})`;
  const legacy = await t.request(`/v1/extensions/${id}/connections`, { key: keys.member });
  expect(legacy.body.connections).toMatchObject([
    {
      id: previousId,
      settings: { requiresGmailReconnect: true },
    },
  ]);

  const base = `/v1/extensions/${id}`;
  const queue = new ExtensionQueue(t.sql, catalog.runtime);
  const jobId = async (trigger: string) => {
    const [job] = await db.owner<
      { id: string }[]
    >`select id from extension_jobs where installation_id=${id}
      and trigger_kind=${trigger} and status='queued' order by created_at,id limit 1`;
    return job?.id;
  };
  const claim = async (trigger: string) => {
    const job = await jobId(trigger);
    if (!job) throw new Error(`no queued ${trigger} job`);
    const run = await queue.claim(workspace.id, job, 'gmail-test');
    if (!run) throw new Error(`could not claim ${trigger} job`);
    return run;
  };
  const runWorker = async (
    trigger: string,
    expected: { status: string; code?: string } = { status: 'succeeded' },
  ) => {
    const run = await claim(trigger);
    const runToken = await tokens.issue(t.sql, run, GMAIL.registration, run.scopes);
    const invoke = () =>
      executeGmail(
        {
          protocolVersion: 1,
          runId: run.jobId,
          attempt: run.attempt,
          installationId: id,
          releaseDigest: run.releaseDigest,
          functionId: run.functionId,
          input: run.input as Invocation['input'],
          apiOrigin: origin,
          runToken,
          deadline: run.deadline.toISOString(),
        },
        AbortSignal.timeout(10000),
        (async (url: URL, init?: RequestInit) => {
          const response = await t.inProcessFetch(url, init);
          if (!response.ok && !String(url).endsWith('/runtime/gmail/proxy'))
            throw new Error(`${url.pathname}: ${response.status} ${await response.text()}`);
          return response;
        }) as typeof fetch,
      );
    const result = await invoke();
    expect(result).toEqual(expected);
    await queue.complete(run, result);
  };
  if (await jobId('install')) await queue.complete(await claim('install'), { status: 'succeeded' });
  const addPerson = async (email: string) => {
    const response = await t.request('/v1/objects/person/records', {
      key: keys.member,
      body: { values: { name: email, emails: email } },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.id as string;
  };
  await addPerson('existing@example.test');
  let userId = '';
  let scope = '';
  let pending = false;
  let staleHistory = false;
  let olderMessageAt = 0;
  let reportOldLabelChange = false;
  let inspectedOldLabel = false;
  let proxyFailure: { status: number; slug: string } | undefined;
  let profileReads = 0;
  const deleted: string[] = [];
  let connectedAccountId = 'ca_rejected-test';
  let failedDeletes = 2;
  const grants = new Map<string, { userId: string; scope: string }>();
  const readingGrant = gate();
  const finishReadingGrant = gate();
  const fullReads: string[] = [];
  const messageDate = Date.now() - 3_600_000;
  const from = {
    eligible: 'existing@example.test',
    ccOnly: 'unknown@example.test',
    targeted: 'new@example.test',
    olderTarget: 'new@example.test',
  } as const;
  vi.stubEnv('COMPOSIO_API_KEY', 'gmail-test');
  vi.stubEnv('RETAINER_GMAIL_COMPOSIO_AUTH_CONFIG_ID', authConfigId);
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('https://backend.composio.dev');
    const key = new Headers(init.headers).get('x-api-key');
    const pathname = url.pathname.replace('/api/v3.1', '');
    if (pathname === '/connected_accounts/link') {
      expect(key).toBe('gmail-test');
      const request = JSON.parse(String(init.body));
      expect(request.auth_config_id).toBe(authConfigId);
      userId = request.user_id;
      grants.set(connectedAccountId, { userId, scope });
      return Response.json({
        connected_account_id: connectedAccountId,
        redirect_url: 'https://connect.composio.dev/test',
        expires_at: new Date(Date.now() + 600000).toISOString(),
      });
    }
    const account = (id: string, owner: string) => ({
      id,
      user_id: owner,
      toolkit: { slug: 'gmail' },
      auth_config: { id: authConfigId },
      status: pending ? 'INITIATED' : 'ACTIVE',
      is_disabled: false,
    });
    if (pathname === '/connected_accounts') {
      expect(key).toBe('gmail-test');
      expect(url.searchParams.get('auth_config_ids')).toBe(authConfigId);
      // The service must independently enforce the user filter before deleting.
      return Response.json({
        items: [...grants].map(([id, grant]) => account(id, grant.userId)),
      });
    }
    if (pathname.startsWith('/connected_accounts/')) {
      const connectionId = pathname.split('/').at(-1) ?? '';
      const grant = grants.get(connectionId);
      if (!grant) return Response.json({ error: {} }, { status: 404 });
      if (init.method === 'DELETE') {
        expect(key).toBe('gmail-test');
        if (failedDeletes > 0) {
          failedDeletes--;
          return Response.json({ error: {} }, { status: 503 });
        }
        deleted.push(connectionId);
        grants.delete(connectionId);
        return Response.json({ success: true });
      }
      expect(key).toBe('gmail-test');
      if (connectionId === 'ca_racing-test') {
        readingGrant.resolve();
        await finishReadingGrant.promise;
      }
      return Response.json({
        ...account(connectionId, grant.userId),
        state: { val: { scope: grant.scope ? [grant.scope] : null } },
      });
    }
    expect(pathname).toBe('/tools/execute/proxy');
    expect(key).toBe('gmail-test');
    const proxy = JSON.parse(String(init.body));
    expect(proxy.connected_account_id).toBe('ca_dedicated-test');
    expect(proxy.user_id).toBe(userId);
    expect(proxy.method).toBe('GET');
    const endpoint = new URL(proxy.endpoint);
    expect(endpoint.origin).toBe('https://gmail.googleapis.com');
    const { searchParams } = endpoint;
    const path = endpoint.pathname.replace('/gmail/v1/users/me/', '');
    const reply = (data: unknown, status = 200) => Response.json({ status, data });
    if (proxyFailure)
      return Response.json({ error: { slug: proxyFailure.slug } }, { status: proxyFailure.status });
    if (path === 'profile') {
      profileReads++;
      return reply({ emailAddress: 'mailbox@example.test', historyId: '9007199254741001' });
    }
    if (path === 'history') {
      if (staleHistory) {
        staleHistory = false;
        return reply({ error: { code: 404 } }, 404);
      }
      return reply({
        historyId: '9007199254741002',
        ...(reportOldLabelChange
          ? { history: [{ labelsAdded: [{ message: { id: 'olderTarget' } }] }] }
          : {}),
      });
    }
    if (path === 'messages') {
      const ids = searchParams.get('q')?.includes('new@example.test')
        ? ['targeted']
        : ['eligible', 'ccOnly', 'targeted'];
      return reply({ messages: ids.map((id) => ({ id, threadId: 'thread' })) });
    }
    const message = path.split('/')[1] as keyof typeof from;
    expect(from[message]).toBeDefined();
    const full = searchParams.get('format') === 'FULL';
    if (full) fullReads.push(message);
    if (!full && message === 'olderTarget') inspectedOldLabel = true;
    return reply({
      id: message,
      threadId: 'thread',
      labelIds: ['INBOX'],
      internalDate: String(
        message === 'olderTarget' ? olderMessageAt : messageDate + (message === 'targeted' ? 1 : 0),
      ),
      payload: {
        headers: [
          { name: 'From', value: from[message] },
          {
            name: 'To',
            value: message === 'eligible' ? 'late@example.test' : 'mailbox@example.test',
          },
          { name: 'Cc', value: 'existing@example.test' },
          { name: 'Subject', value: 'Fixture conversation' },
          { name: 'Message-ID', value: `<${message}@example.test>` },
        ],
        ...(full
          ? {
              mimeType: 'text/plain',
              body: { data: Buffer.from(`Body for ${message}`).toString('base64url') },
            }
          : {}),
      },
    });
  });

  const authorize = `${base}/connections/gmail/authorize`;
  const complete = `${base}/connections/gmail/complete`;
  expect(
    (await t.request(authorize, { key: keys.member, body: { shareGmail: false, historyDays: 2 } }))
      .status,
  ).toBe(400);
  expect(
    (await t.request(authorize, { key: keys.member, body: { shareGmail: true, historyDays: 1 } }))
      .status,
  ).toBe(409);
  const attempt = await t.request(authorize, {
    key: keys.member,
    body: { shareGmail: true, historyDays: 2 },
  });
  expect(attempt.status, JSON.stringify(attempt.body)).toBe(201);
  expect(attempt.body.connectLink).toBe('https://connect.composio.dev/test');
  expect(userId).toEqual(
    'retainer-gmail-' +
      createHash('sha256')
        .update(JSON.stringify([workspace.id, memberId, attempt.body.attemptId]))
        .digest('hex'),
  );
  const cleanupSql = db.connect({ role: 'retainer_executor' });
  const makeDue = async (attemptId: string, final = false) => {
    await db.owner`update gmail_authorization_cleanups set next_attempt_at=clock_timestamp(),
      final_check_at=case when ${final} then clock_timestamp() else final_check_at end
      where attempt_id=${attemptId}`;
  };
  const start = async (id: string) => {
    connectedAccountId = id;
    const response = await t.request(authorize, {
      key: keys.member,
      body: { shareGmail: true, historyDays: 2 },
    });
    expect(response.status).toBe(201);
    return { attemptId: response.body.attemptId as string };
  };
  const rejected = { attemptId: attempt.body.attemptId };
  pending = true;
  expect((await t.request(complete, { key: keys.member, body: rejected })).body).toEqual({
    pending: true,
  });
  pending = false;
  expect((await t.request(complete, { key: keys.other, body: rejected })).status).toBe(409);
  expect((await t.request(complete, { key: keys.member, body: rejected })).body.error.code).toBe(
    'gmail_scope_invalid',
  );
  expect(deleted).toEqual([]);
  await makeDue(rejected.attemptId);
  await Promise.all([cleanGmailAuthorizations(cleanupSql), cleanGmailAuthorizations(cleanupSql)]);
  expect(deleted).toEqual([]);
  await cleanGmailAuthorizations(cleanupSql);
  expect(deleted).toEqual([]);
  await makeDue(rejected.attemptId);
  await cleanGmailAuthorizations(cleanupSql);
  expect(deleted).toEqual(['ca_rejected-test']);
  expect((await t.request(complete, { key: keys.member, body: rejected })).status).toBe(409);

  scope = mailboxScope;
  const abandoned = await start('ca_abandoned-test');
  const abandonedOwner = userId;
  const racing = await start('ca_racing-test');
  expect((await t.request(complete, { key: keys.member, body: abandoned })).status).toBe(409);
  await makeDue(abandoned.attemptId);
  await cleanGmailAuthorizations(cleanupSql);
  expect(deleted).toContain('ca_abandoned-test');
  // A Google callback can materialize a grant after the first cleanup pass.
  grants.set('ca_late-test', { userId: abandonedOwner, scope });
  await makeDue(abandoned.attemptId, true);
  await cleanGmailAuthorizations(cleanupSql);
  expect(deleted).toContain('ca_late-test');
  expect(
    await db.owner`select 1 from gmail_authorization_cleanups
    where attempt_id=${abandoned.attemptId}`,
  ).toHaveLength(0);

  const racingCompletion = t.request(complete, { key: keys.member, body: racing });
  try {
    await readingGrant.promise;
    await makeDue(racing.attemptId);
    await cleanGmailAuthorizations(cleanupSql);
  } finally {
    finishReadingGrant.resolve();
  }
  expect((await racingCompletion).status).toBe(409);
  expect(deleted).toContain('ca_racing-test');

  const expired = await start('ca_expired-test');
  await db.owner`update extension_authorizations set expires_at=clock_timestamp()-interval '1 second'
    where id=${expired.attemptId}`;
  expect((await t.request(complete, { key: keys.member, body: expired })).status).toBe(409);
  await makeDue(expired.attemptId);
  await cleanGmailAuthorizations(cleanupSql);
  expect(deleted).toContain('ca_expired-test');

  const body = await start('ca_dedicated-test');
  const grant = grants.get('ca_dedicated-test');
  if (!grant) throw new Error('missing account');
  grant.userId = 'someone-else';
  expect((await t.request(complete, { key: keys.member, body })).status).toBe(503);
  grant.userId = userId;
  const connection = await t.request(complete, { key: keys.member, body });
  expect(connection.status, JSON.stringify(connection.body)).toBe(200);
  expect(await db.owner`select state from extension_connections where id=${previousId}`).toEqual([
    { state: 'disconnected' },
  ]);
  expect((await t.request(complete, { key: keys.member, body })).status).toBe(409);
  grants.set('ca_unused-copy-test', { userId, scope });
  await makeDue(body.attemptId, true);
  await cleanGmailAuthorizations(cleanupSql);
  expect(deleted).toContain('ca_unused-copy-test');
  expect(deleted).not.toContain('ca_dedicated-test');
  const deletionsBeforeRelease = [...deleted];
  while (await jobId('disconnect')) await runWorker('disconnect');
  expect(deleted).toEqual(deletionsBeforeRelease);
  await runWorker('connect');

  const schedule = async () => {
    await queue.scheduleTick(workspace.id, id);
    await db.owner`update extension_schedules set next_due_at=clock_timestamp()-interval '1 second'
      where installation_id=${id} and function_id=${GMAIL.poll}`;
    await queue.scheduleTick(workspace.id, id);
  };
  const poll = async () => {
    await schedule();
    await runWorker('schedule');
    while (await jobId('job')) await runWorker('job');
  };
  await poll();
  expect(fullReads).toEqual(['eligible']);
  await addPerson('new@example.test');
  const [bounds] = await db.owner<{ mailbox_start: Date; contact_start: Date }[]>`
    select (c.settings->>'gmailConnectionStartedAt')::timestamptz - interval '48 hours' as mailbox_start,
      a.created_at - a.history_days * interval '24 hours' as contact_start
    from extension_connections c join gmail_contact_additions a on a.workspace_id=c.workspace_id
    where c.id=${connection.body.id} and a.email='new@example.test'`;
  if (!bounds) throw new Error('missing Gmail history bounds');
  olderMessageAt = bounds.mailbox_start.getTime();
  expect(olderMessageAt).toBeLessThan(bounds.contact_start.getTime());
  reportOldLabelChange = true;
  await poll();
  reportOldLabelChange = false;
  expect(inspectedOldLabel).toBe(true);
  expect(fullReads).toEqual(['eligible', 'targeted']);
  await poll();
  expect(fullReads).toEqual(['eligible', 'targeted']);

  staleHistory = true;
  await poll();
  expect(profileReads).toBe(2);
  await poll();
  expect(
    await db.owner`select 1 from event_bodies where workspace_id=${workspace.id}`,
  ).toHaveLength(2);

  proxyFailure = { status: 403, slug: 'APIKey_InsufficientPermissions' };
  await schedule();
  await runWorker('schedule', { status: 'retry', code: 'provider_unavailable' });
  const afterBrokerFailure = await t.request(`${base}/connections`, { key: keys.member });
  expect(
    afterBrokerFailure.body.connections.find(({ id }: { id: string }) => id === connection.body.id),
  ).toMatchObject({ health: 'ok' });
  await db.owner`update extension_jobs set available_at=clock_timestamp()
    where connection_id=${connection.body.id} and trigger_kind='schedule' and status='queued'`;
  proxyFailure = { status: 422, slug: 'TOOL_AUTH_BadConnectedAccountState' };
  await runWorker('schedule', { status: 'failed', code: 'provider_unauthorized' });
  const status = await t.request(`${base}/connections`, { key: keys.member });
  expect(
    status.body.connections.find(({ id }: { id: string }) => id === connection.body.id),
  ).toMatchObject({
    health: 'needs_reconnect',
    settings: { gmailAddress: 'mailbox@example.test' },
  });

  const [evidence] = await db.owner<{ id: string }[]>`select event_id as id from event_bodies
    where workspace_id=${workspace.id} order by occurred_at,event_id limit 1`;
  const read = await t.request(`/v1/events/${evidence?.id}/content`, { key: keys.member });
  expect(read.status).toBe(200);
  expect(read.body.parts.map((part: { text: string }) => part.text)).toEqual([
    'Body for eligible',
    'Body for targeted',
  ]);
  const disconnected = await t.request(`${base}/connections/${connection.body.id}`, {
    key: keys.member,
    method: 'DELETE',
  });
  expect(disconnected.status).toBe(200);
  await runWorker('disconnect');
  expect(deleted.at(-1)).toBe('ca_dedicated-test');
  expect(
    (await t.request(`/v1/events/${evidence?.id}/content`, { key: keys.member })).body.parts,
  ).toHaveLength(2);
});
