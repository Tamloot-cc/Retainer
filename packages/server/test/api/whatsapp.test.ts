import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { WHATSAPP } from '@retainer/extension/whatsapp-provider';
import { verifyWebhook } from '@retainer/runner/webhooks';
import { executeWhatsApp } from '@retainer/runner/whatsapp';
import { whatsappManifest } from '@retainer/runner/whatsapp-contract';
import { RetainerApiError } from '@retainer/sdk';
import { generateKeyPair } from 'jose';
import { afterEach, expect, it, vi } from 'vitest';
import { createApiKey } from '../../src/auth/keys.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace, lockSchemaExclusive, lockWhatsAppAuthorization } from '../../src/db/tx.js';
import { AppError } from '../../src/errors.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { SecretBroker, SecretCipher } from '../../src/extension-runtime/secrets.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog, hash } from '../../src/extensions/catalog.js';
import { Extensions } from '../../src/extensions/service.js';
import { VERSION } from '../../src/version.js';
import { Webhooks } from '../../src/webhooks/service.js';
import { ExecutionRegistry } from '../../src/worker/extensions.js';
import { restoreWorkspace } from '../../src/workspaces/deletion.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { holdLock, useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase({ perTestPools: true });
const business = '+14155550100';
const recipient = '+972501234567';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function workspace(name: string) {
  const sql = db.connect({ role: RUNTIME_ROLE, max: 5 });
  const manifest = whatsappManifest({
    version: '1.0.0',
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    verifierDigest: 'c'.repeat(64),
    serverRange: `=${VERSION}`,
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const [release] = catalog.list();
  if (!release) throw new Error('Missing WhatsApp release');
  const pair = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: ORIGIN,
    keyId: 'whatsapp',
    signingKey: pair.privateKey,
    verificationKey: pair.publicKey,
  });
  const broker = new SecretBroker(
    db.connect({ role: 'retainer_secret_broker' }),
    new SecretCipher('test', new Map([['test', randomBytes(32)]])),
  );
  const webhooks = new Webhooks({
    sql,
    catalog,
    broker,
    publicOrigin: ORIGIN,
    driver: { verify: async (_, input) => verifyWebhook(input) },
    registry: new ExecutionRegistry(
      manifest.functions.map((fn) => ({
        registrationId: WHATSAPP.registration,
        releaseDigest: release.digest,
        functionId: fn.universalId,
        handlerDigest: fn.handlerDigest,
        packageDigest: manifest.packageDigest,
        runtimeVersion: 'node24',
        driverTarget: 'whatsapp',
      })),
    ),
  });
  const app = startAccountsApp(db, {
    extensionCatalog: catalog,
    runTokens: tokens,
    extensionSecrets: broker,
    extensionActivation: new Set([release.digest]),
    webhooks,
  });
  const member = await app.signIn({ email: `${name}@example.test` });
  const result = await app.account('/account/workspaces', {
    method: 'POST',
    cookie: member.cookie,
    body: { name, template: 'starter' },
  });
  expect(result.status).toBe(201);
  const { id } = (await result.json()) as { id: string };
  const request = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
    app.v1(path, { workspace: id, cookie: member.cookie, method, body });
  const queue = new ExtensionQueue(sql, catalog.runtime);
  async function prepareInstall(cookie = member.cookie) {
    const input = {
      registrationId: WHATSAPP.registration,
      version: manifest.version,
      settings: {},
    };
    const preview = await app.v1('/v1/extensions/preview', {
      workspace: id,
      cookie,
      method: 'POST',
      body: input,
    });
    expect(preview.status, await preview.clone().text()).toBe(200);
    const { planDigest } = (await preview.json()) as { planDigest: string };
    return () =>
      app.api.request(`${ORIGIN}/v1/extensions`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          cookie,
          'x-retainer-client': 'web',
          'x-retainer-workspace': id,
          'idempotency-key': randomUUID(),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ...input, planDigest }),
      });
  }
  async function install() {
    const approve = await prepareInstall();
    return approve();
  }
  async function claim(functionId: string) {
    const [job] = await db.owner<{ id: string }[]>`select id from extension_jobs
      where workspace_id=${id} and function_id=${functionId} and status='queued'
      order by created_at,id limit 1`;
    if (!job) throw new Error(`No queued WhatsApp job for ${functionId}`);
    const run = await queue.claim(id, job.id, 'fixture-whatsapp');
    if (!run) throw new Error('WhatsApp job could not be claimed');
    const token = await tokens.issue(sql, run, WHATSAPP.registration, run.scopes);
    return { run, token };
  }
  async function execute(functionId: string, revoked = false) {
    const { run, token } = await claim(functionId);
    const controller = new AbortController();
    const result = await executeWhatsApp(
      {
        protocolVersion: 1,
        runId: run.jobId,
        attempt: run.attempt,
        installationId: run.installationId,
        releaseDigest: run.releaseDigest,
        functionId: run.functionId,
        input: run.input as never,
        apiOrigin: ORIGIN,
        runToken: token,
        deadline: run.deadline.toISOString(),
      },
      controller.signal,
      async (url, init) => app.api.request(String(url), init),
    ).catch((error: unknown) => {
      if (
        !revoked ||
        !(error instanceof RetainerApiError) ||
        !['lease_expired', 'installation_disabled'].includes(error.code)
      )
        throw error;
      return { status: 'failed' as const, code: 'fixture_revoked' };
    });
    await queue.complete(run, result).catch((error: unknown) => {
      if (!revoked || !(error instanceof AppError) || error.code !== 'lease_expired') throw error;
    });
    return result;
  }
  async function poll() {
    const [installation] = await db.owner<
      { id: string }[]
    >`select id from extension_installations where workspace_id=${id}`;
    if (!installation) throw new Error('Missing WhatsApp installation');
    await queue.scheduleTick(id, installation.id);
    // Move this occurrence into the past without changing database time.
    await db.owner`update extension_schedules set next_due_at=clock_timestamp()-interval '1 second'
      where installation_id=${installation.id} and function_id=${WHATSAPP.poll}`;
    await queue.scheduleTick(id, installation.id);
    return execute(WHATSAPP.poll);
  }
  const suspended = startAccountsApp(db, {
    extensionCatalog: new ExtensionCatalog([
      { manifest, actorCeiling: 'integration', runtimeEnabled: false },
    ]),
    extensionActivation: new Set([release.digest]),
  });
  const requestSuspended = (path: string, body?: unknown) =>
    suspended.v1(path, {
      workspace: id,
      cookie: member.cookie,
      method: body === undefined ? 'GET' : 'POST',
      body,
    });
  return {
    app,
    id,
    request,
    member,
    install,
    prepareInstall,
    claim,
    execute,
    poll,
    requestSuspended,
  };
}

it('verifies a dedicated setup and atomically claims a canonical number across workspaces', async () => {
  const a = await workspace('coexistence-alpha');
  const b = await workspace('coexistence-beta');
  vi.stubEnv('KAPSO_API_KEY', 'test-key');
  const idForCustomer = new Map<string, string>();
  const links = new Set<string>();
  const subscriptions = new Map<string, unknown>();
  const alternate = '+14155550123';
  let alternateCustomer: string | undefined;
  const signingSecrets: string[] = [];
  let teardownStarted = 0;
  let numberGone = false;
  const teardown = deferred();
  const permitTeardown = deferred();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const payload = init.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith('/customers')) {
        if (init.method === 'POST') {
          const external = payload.customer.external_customer_id as string;
          const id = `cust-${external}`;
          idForCustomer.set(external, id);
          return Response.json({ data: { id, external_customer_id: external } });
        }
        const external = url.searchParams.get('external_customer_id') ?? '';
        const id = idForCustomer.get(external);
        return Response.json({ data: id ? [{ id, external_customer_id: external }] : [] });
      }
      if (url.pathname.endsWith('/setup_links')) {
        const customer = url.pathname.split('/').at(-2) ?? '';
        const link = {
          id: `link-${customer}`,
          url: 'https://app.kapso.ai/whatsapp/setup/opaque',
          status: 'used',
          whatsapp_setup_status: 'completed',
        };
        if (init.method === 'POST') {
          expect(payload.setup_link.allowed_connection_types).toEqual(['coexistence']);
          expect(payload.setup_link.success_redirect_url).toMatch(
            /\/app\/w\/coexistence-.+\/extensions\?whatsapp=refresh$/,
          );
          links.add(customer);
          return Response.json({ data: link });
        }
        return Response.json({ data: links.has(customer) ? [link] : [] });
      }
      if (url.pathname.endsWith('/phone_numbers')) {
        const customer = url.searchParams.get('customer_id');
        const otherNumber = customer === alternateCustomer;
        return Response.json({
          data: [
            {
              phone_number_id: otherNumber ? '9033' : '9001',
              customer_id: customer,
              display_phone_number_normalized: (otherNumber ? alternate : business).slice(1),
              is_coexistence: true,
              status: 'CONNECTED',
            },
          ],
        });
      }
      if (url.pathname.endsWith('/9001')) {
        if (init.method === 'DELETE') {
          teardownStarted++;
          teardown.resolve();
          await permitTeardown.promise;
          return new Response(null, { status: 204 });
        }
        if (numberGone) return new Response(null, { status: 404 });
        const [connection] = await db.owner<
          { customer: string }[]
        >`select customer from whatsapp_connections where business=${business} and installation_id is not null`;
        return Response.json({
          data: {
            phone_number_id: '9001',
            customer_id: connection?.customer,
            display_phone_number_normalized: business.slice(1),
            is_coexistence: true,
            status: 'CONNECTED',
          },
        });
      }
      if (url.pathname.endsWith('/9033')) {
        return Response.json({
          data: {
            phone_number_id: '9033',
            customer_id: alternateCustomer,
            display_phone_number_normalized: alternate.slice(1),
            is_coexistence: true,
            status: 'CONNECTED',
          },
        });
      }
      if (url.pathname.endsWith('/webhooks/wh-1') && init.method === 'DELETE') {
        subscriptions.delete('9001');
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith('/webhooks')) {
        const phone = url.pathname.split('/').at(-2) ?? '';
        if (init.method === 'POST') {
          const { url, events, buffer_enabled, active, secret_key } = payload.whatsapp_webhook;
          if (phone === '9001') signingSecrets.push(secret_key);
          expect(buffer_enabled).toBe(false);
          expect(events).toContain('whatsapp.message.failed');
          const subscription = {
            id: phone === '9001' ? 'wh-1' : 'wh-other',
            url,
            events,
            buffer_enabled,
            active,
            project_id: 'project-1',
            phone_number_id: phone,
          };
          subscriptions.set(phone, subscription);
          return Response.json({ data: subscription });
        }
        const subscription = subscriptions.get(phone);
        return Response.json({ data: subscription ? [subscription] : [] });
      }
      throw new Error('Unexpected provider call');
    }),
  );
  expect((await a.request('/v1/whatsapp/setup', { history: false })).status).toBe(200);
  // Kapso cannot tie onboarding history to a setup attempt (#279).
  expect((await b.request('/v1/whatsapp/setup', { history: true })).status).toBe(400);
  expect((await b.request('/v1/whatsapp/setup', { history: false })).status).toBe(200);
  expect((await a.request('/v1/whatsapp/verify', {})).status).toBe(200);
  expect((await b.request('/v1/whatsapp/verify', {})).status).toBe(200);
  const claims = await Promise.all([a.install(), b.install()]);
  expect(claims.map((r) => r.status).sort()).toEqual([201, 409]);
  const [winner, waiting] = claims[0]?.status === 201 ? [a, b] : [b, a];
  expect(await winner.execute(WHATSAPP.setup)).toEqual({ status: 'succeeded' });
  expect(
    await db.owner`select state,replies from whatsapp_connections where installation_id is not null`,
  ).toEqual([{ state: 'active', replies: false }]);
  const cancelled = await workspace('coexistence-cancelled');
  expect((await cancelled.request('/v1/whatsapp/setup', { history: false })).status).toBe(200);
  expect((await cancelled.request('/v1/whatsapp/verify', {})).status).toBe(200);
  expect((await cancelled.install()).status).toBe(409);
  expect((await cancelled.request('/v1/whatsapp', undefined, 'DELETE')).status).toBe(200);
  const [retired] = await db.owner<{ customer: string }[]>`
    select customer from whatsapp_connections where workspace_id=${cancelled.id} and state='retired'`;
  expect(retired?.customer).toBeTruthy();
  expect((await cancelled.request('/v1/whatsapp/setup', { history: false })).status).toBe(200);
  const [replacement] = await db.owner<{ customer: string }[]>`
    select customer from whatsapp_connections where workspace_id=${cancelled.id} and state='setup'`;
  alternateCustomer = replacement?.customer;
  expect(alternateCustomer).toBeTruthy();
  expect(alternateCustomer).not.toBe(retired?.customer);
  expect((await cancelled.request('/v1/whatsapp/verify', {})).status).toBe(200);
  expect((await cancelled.install()).status).toBe(201);
  expect(await cancelled.execute(WHATSAPP.setup)).toEqual({ status: 'succeeded' });
  expect(teardownStarted).toBe(0);
  expect(
    await db.owner`select state from whatsapp_connections
    where workspace_id=${winner.id} and business=${business}`,
  ).toEqual([{ state: 'active' }]);

  const [old] = await db.owner<
    { callback_id: string }[]
  >`select callback_id from whatsapp_connections
    where workspace_id=${winner.id}`;
  if (!old) throw new Error('Expected a registered callback');
  expect((await winner.request('/v1/whatsapp', undefined, 'DELETE')).status).toBe(200);
  expect((await waiting.install()).status).toBe(409);
  const cleanup = winner.execute(WHATSAPP.cleanup);
  await Promise.race([
    teardown.promise,
    cleanup.then(() => {
      throw new Error('Cleanup skipped provider release');
    }),
  ]);
  try {
    expect((await waiting.install()).status).toBe(409);
  } finally {
    permitTeardown.resolve();
  }
  expect(await cleanup).toMatchObject({ status: 'retry' });
  expect(teardownStarted).toBe(1);
  numberGone = true;
  await db.owner`update extension_jobs set available_at=now() where workspace_id=${winner.id}
    and function_id=${WHATSAPP.cleanup} and status='queued'`;
  expect(await winner.execute(WHATSAPP.cleanup)).toEqual({ status: 'succeeded' });
  numberGone = false;
  expect((await waiting.install()).status).toBe(201);
  expect(await waiting.execute(WHATSAPP.setup)).toEqual({ status: 'succeeded' });
  expect(
    await db.owner`select workspace_id from whatsapp_number_claims
    where workspace_id in (${winner.id},${waiting.id})`,
  ).toEqual([{ workspace_id: waiting.id }]);
  expect(teardownStarted).toBe(1);
  expect(new Set(signingSecrets).size).toBe(2);
  expect(
    (
      await winner.app.api.request(`/extensions/hooks/installations/${old.callback_id}/messages`, {
        method: 'POST',
      })
    ).status,
  ).toBe(404);
});

it('deduplicates signed callbacks and a live recovery scan, then fences reassignment and disconnect', async () => {
  const business = '+14155550101';
  const t = await workspace('coexistence-inbox');
  const addPerson = async (name: string, primary = recipient) => {
    const reply = await t.request('/v1/objects/person/upsert', {
      values: {
        name: { first: name },
        phones: {
          primary: { number: primary },
          additional: primary === recipient ? [] : [{ number: recipient }],
        },
      },
    });
    expect(reply.status, await reply.clone().text()).toBe(201);
    return ((await reply.json()) as { id: string }).id;
  };
  const alice = await addPerson('Alice', '+972501234560');
  await db.owner`update whatsapp_phone_periods set began=now()-interval '10 minutes' where person=${alice}`;
  await db.owner`insert into whatsapp_connections
    (workspace_id,created_by,state,history,expires_at,customer,phone_id,business)
    values(${t.id},${db.owner.json({ type: 'user', id: t.member.userId })},'verified',false,now()+interval '1 hour',
      'customer-inbox','9002',${business})`;
  const timestamp = Math.floor(Date.now() / 1000) - 10;
  const makeMessage = (id: string, origin = 'cloud_api') => ({
    id,
    type: 'text',
    timestamp: String(timestamp),
    from: recipient.slice(1),
    text: { body: id },
    kapso: { direction: 'inbound', origin, phone_number_id: '9002' },
  });
  const received = makeMessage('wamid.received');
  const recovered = makeMessage('wamid.recovered');
  const history = makeMessage('wamid.history', 'history_sync');
  let listed = [recovered, history, received];
  let firstPage = true;
  let sent = 0;
  let outbound:
    | {
        id: string;
        timestamp: string;
        type: string;
        text: unknown;
        to: string;
        kapso: Record<string, unknown>;
      }
    | undefined;
  let lostResponse = false;
  const lookupStarted = deferred();
  const permitLookup = deferred();
  const providerSendStarted = deferred();
  const permitProviderSend = deferred();
  let pauseSend = false;
  let signing: string | undefined;
  let callback: string | undefined;
  vi.stubEnv('KAPSO_API_KEY', 'test-key');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/whatsapp/messages')) {
        if (firstPage)
          return Response.json({ data: [recovered], paging: { next: 'saved-cursor' } });
        if (url.searchParams.get('after') === 'saved-cursor')
          return Response.json({ data: [history, received] });
        return Response.json({ data: listed });
      }
      if (url.pathname.endsWith('/9002/webhooks')) {
        if (init?.method !== 'POST') return Response.json({ data: [] });
        const { whatsapp_webhook: hook } = JSON.parse(String(init.body));
        signing = hook.secret_key;
        callback = new URL(hook.url).pathname;
        return Response.json({
          data: {
            ...hook,
            id: 'wh-2',
            project_id: 'project-2',
            phone_number_id: '9002',
          },
        });
      }
      if (url.pathname.endsWith('/9002'))
        return Response.json({
          data: {
            phone_number_id: '9002',
            customer_id: 'customer-inbox',
            display_phone_number_normalized: business.slice(1),
            is_coexistence: true,
            status: 'CONNECTED',
          },
        });
      if (url.pathname.endsWith('/9002/messages') && init?.method === 'POST') {
        const request = JSON.parse(String(init.body));
        expect(request.to).toBe(recipient.slice(1));
        sent++;
        if (pauseSend) {
          providerSendStarted.resolve();
          await permitProviderSend.promise;
        }
        if (lostResponse) throw new Error('Connection lost');
        outbound = {
          id: pauseSend ? 'wamid.in-flight-reply' : 'wamid.outbound',
          timestamp: String(Math.floor(Date.now() / 1000)),
          type: 'text',
          text: request.text,
          to: request.to,
          kapso: { direction: 'outbound', origin: 'cloud_api', status: 'sent' },
        };
        return Response.json({ messages: [{ id: outbound.id }] });
      }
      if (url.pathname.endsWith('/wamid.outbound')) return Response.json(outbound);
      if (url.pathname.includes('/9002/messages/')) {
        if (url.pathname.endsWith('wamid.in-flight')) {
          lookupStarted.resolve();
          await permitLookup.promise;
        }
        return Response.json(listed.find((m) => url.pathname.endsWith(m.id)));
      }
      throw new Error('Unexpected provider call');
    }),
  );
  const installed = await t.install();
  expect(installed.status, await installed.clone().text()).toBe(201);
  const { id: installationId } = (await installed.json()) as { id: string };
  expect(await t.execute(WHATSAPP.setup)).toEqual({ status: 'succeeded' });
  const [connection] = await db.owner<{ id: string }[]>`update whatsapp_connections
    set active_at=now()-interval '5 minutes' where workspace_id=${t.id} returning id`;
  if (!connection || !callback || !signing) throw new Error('Expected a registered callback');
  const callbackPath = callback,
    secret = signing;
  const send = (value: unknown, event = 'whatsapp.message.received') => {
    const body = JSON.stringify(value);
    return t.app.api.request(callbackPath, {
      method: 'POST',
      body,
      headers: {
        'x-webhook-event': event,
        'x-webhook-signature': createHmac('sha256', secret).update(body).digest('hex'),
      },
    });
  };
  const envelope = { phone_number_id: '9002', message: received };
  const copies = await Promise.all([send(envelope), send(envelope)]);
  expect(copies.map((r) => r.status)).toEqual([200, 200]);
  expect((await send({ phone_number_id: '9002', messages: [received] })).status).toBe(400);
  expect(
    (
      await send({
        phone_number_id: '9003',
        message: {
          ...received,
          kapso: {
            ...received.kapso,
            phone_number_id: '9003',
          },
        },
      })
    ).status,
  ).toBe(400);
  expect(
    await db.owner`select id from extension_jobs where installation_id=${installationId} and function_id=${WHATSAPP.sync}`,
  ).toHaveLength(1);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  await t.poll();
  expect(
    await db.owner`select scan->>'cursor' as cursor from whatsapp_connections where id=${connection.id}`,
  ).toEqual([{ cursor: 'saved-cursor' }]);
  firstPage = false;
  await t.poll();
  expect(
    await db.owner`select scan->>'boundary' as boundary from whatsapp_connections where id=${connection.id}`,
  ).toEqual([{ boundary: recovered.id }]);
  const visible = await db.owner<
    { event_id: string; message_id: string }[]
  >`select event_id,message_id from whatsapp_messages
    where workspace_id=${t.id} order by message_id`;
  expect(visible.map((m) => m.message_id)).toEqual([received.id, recovered.id]);
  const [first] = visible;
  expect(
    await db.owner`select distinct actor->>'id' as actor from field_assertions
    where workspace_id=${t.id} and actor->>'type'='integration'`,
  ).toEqual([{ actor: installationId }]);
  if (!first) throw new Error('Expected imported content');
  const content = await t.request(`/v1/events/${first.event_id}/content`);
  expect(content.status).toBe(200);
  expect(
    ((await content.json()) as { parts: { text: string }[] }).parts.map((p) => p.text),
  ).toEqual([received.id, recovered.id]);

  const conversation = `/v1/whatsapp/conversations/${first.event_id}`;
  const consent = (affirmative: boolean) =>
    t.request(`${conversation}/consent`, {
      affirmative,
      givenAt: new Date().toISOString(),
      evidence: 'Confirmed by phone',
    });
  const primaryChange = await t.request('/v1/objects/person/upsert', {
    id: alice,
    values: {
      phones: { primary: { number: '+972501234561' }, additional: [{ number: recipient }] },
    },
  });
  expect(primaryChange.status).toBe(200);
  expect(await (await t.request(conversation)).json()).toMatchObject({ recipient, open: true });
  const request = { requestId: crypto.randomUUID(), text: 'A reply' };
  expect((await t.request(`${conversation}/send`, request)).status).toBe(409);
  expect((await t.request('/v1/whatsapp/replies', { enabled: true }, 'PATCH')).status).toBe(200);
  expect((await t.request(`${conversation}/send`, request)).status).toBe(409);
  expect(await (await consent(true)).json()).toEqual({ consent: 'opted_in' });
  const attempts = await Promise.all([
    t.request(`${conversation}/send`, request),
    t.request(`${conversation}/send`, request),
  ]);
  expect(attempts.map((r) => r.status)).toEqual([200, 200]);
  expect(sent).toBe(1);
  expect(await (await t.request(`${conversation}/send`, request)).json()).toMatchObject({
    state: 'accepted',
  });
  expect(
    (await send({ phone_number_id: '9002', message: outbound }, 'whatsapp.message.sent')).status,
  ).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  expect(
    await db.owner`select event_id from whatsapp_messages where workspace_id=${t.id} and message_id='wamid.outbound'`,
  ).toHaveLength(1);
  if (!outbound) throw new Error('Expected a provider send');
  // The message that opened the window arrived after this attempt's dispatch.
  await db.owner`update whatsapp_attempts set dispatched=to_timestamp(${timestamp - 1})
    where workspace_id=${t.id} and request_id=${request.requestId}`;
  outbound = {
    ...outbound,
    kapso: {
      ...outbound.kapso,
      status: 'failed',
      statuses: [{ id: outbound.id, status: 'failed', errors: [{ code: 131047 }] }],
    },
  };
  expect(
    (await send({ phone_number_id: '9002', message: outbound }, 'whatsapp.message.failed')).status,
  ).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  expect(await (await t.request(conversation)).json()).toMatchObject({
    open: true,
    attempts: [{ id: request.requestId, state: 'failed', text: request.text }],
  });
  const failed = await t.request(`/v1/events/${first.event_id}/content`);
  expect(await failed.json()).toMatchObject({
    parts: expect.arrayContaining([
      expect.objectContaining({
        text: request.text,
        whatsapp: { direction: 'outbound', sender: business, failed: true },
      }),
    ]),
  });

  expect(await (await consent(false)).json()).toEqual({ consent: 'withdrawn' });
  expect(
    (await t.request(`${conversation}/send`, { ...request, requestId: crypto.randomUUID() }))
      .status,
  ).toBe(409);
  expect(await (await consent(true)).json()).toEqual({ consent: 'opted_in' });
  const paused = await t.requestSuspended(conversation);
  expect(await paused.json()).toMatchObject({ reason: 'The business number is disconnected.' });
  expect(
    (await t.requestSuspended(`${conversation}/send`, { ...request, requestId: randomUUID() }))
      .status,
  ).toBe(409);
  lostResponse = true;
  const lostRequest = { ...request, requestId: randomUUID() };
  expect(await (await t.request(`${conversation}/send`, lostRequest)).json()).toMatchObject({
    state: 'unconfirmed',
  });
  expect(
    (await t.request(`${conversation}/send`, { ...request, requestId: crypto.randomUUID() }))
      .status,
  ).toBe(409);
  expect(
    (await t.request(`${conversation}/acknowledge-send`, { requestId: lostRequest.requestId }))
      .status,
  ).toBe(200);
  expect(await (await t.request(`${conversation}/send`, lostRequest)).json()).toMatchObject({
    state: 'acknowledged',
  });
  expect(await (await t.request(conversation)).json()).toMatchObject({ unresolved: false });
  expect(
    await db.owner`select acknowledged_by->>'id' as actor from whatsapp_attempts
    where workspace_id=${t.id} and request_id=${lostRequest.requestId} and acknowledged_at is not null`,
  ).toEqual([{ actor: t.member.userId }]);
  const formerRequest = randomUUID();
  const formerSender = randomUUID();
  await db.owner`insert into whatsapp_attempts(workspace_id,request_id,generation,thread,conversation,actor,body,state)
    select workspace_id,${formerRequest},generation,thread,conversation,
      ${db.owner.json({ type: 'user', id: formerSender })},body,'unconfirmed'
    from whatsapp_attempts where workspace_id=${t.id} and request_id=${lostRequest.requestId}`;
  expect(await (await t.request(conversation)).json()).toMatchObject({
    unresolved: true,
    acknowledgeableSendId: formerRequest,
  });
  expect(
    (await t.request(`${conversation}/acknowledge-send`, { requestId: formerRequest })).status,
  ).toBe(200);
  expect(
    await db.owner`select actor->>'id' as sender,acknowledged_by->>'id' as acknowledgement
    from whatsapp_attempts where workspace_id=${t.id} and request_id=${formerRequest}`,
  ).toEqual([{ sender: formerSender, acknowledgement: t.member.userId }]);
  expect(sent).toBe(2);

  const bob = await addPerson('Bob');
  const change = await t.request('/v1/objects/person/upsert', {
    id: alice,
    values: { phones: null },
  });
  expect(change.status, await change.clone().text()).toBe(200);
  expect(
    await db.owner`select person from whatsapp_phone_periods where workspace_id=${t.id} and ended is null`,
  ).toEqual([{ person: bob }]);
  const late = makeMessage('wamid.after-reassignment');
  listed = [late, ...listed];
  expect((await send({ phone_number_id: '9002', message: late })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  expect(
    await db.owner`select message_id from whatsapp_messages where workspace_id=${t.id} and message_id=${late.id}`,
  ).toEqual([]);
  // Bob needs his own live contact and consent after taking ownership.
  await db.owner`update whatsapp_phone_periods set began=now()-interval '3 seconds'
    where workspace_id=${t.id} and person=${bob} and ended is null`;
  const fresh = { ...makeMessage('wamid.bob'), timestamp: String(Math.floor(Date.now() / 1000)) };
  const inFlight = { ...fresh, id: 'wamid.in-flight' };
  listed = [fresh, inFlight, ...listed];
  expect((await send({ phone_number_id: '9002', message: fresh })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const [bobMessage] = await db.owner<
    { event_id: string }[]
  >`select event_id from whatsapp_messages where message_id=${fresh.id}`;
  if (!bobMessage) throw new Error('Missing newly matched Conversation');
  const bobConversation = `/v1/whatsapp/conversations/${bobMessage.event_id}`;
  expect(
    (
      await t.request(`${bobConversation}/consent`, {
        affirmative: true,
        evidence: 'Fixture opt-in',
        givenAt: new Date().toISOString(),
      })
    ).status,
  ).toBe(200);

  expect((await send({ phone_number_id: '9002', message: inFlight })).status).toBe(200);
  const importing = t.execute(WHATSAPP.sync, true);
  await Promise.race([
    lookupStarted.promise,
    importing.then(() => {
      throw new Error('Import skipped lookup');
    }),
  ]);
  lostResponse = false;
  pauseSend = true;
  const sending = t.request(`${bobConversation}/send`, {
    requestId: randomUUID(),
    text: 'In flight',
  });
  await Promise.race([
    providerSendStarted.promise,
    sending.then(async (r) => {
      throw new Error(await r.text());
    }),
  ]);
  const delivery = { phone_number_id: '9002', message: { ...fresh, id: 'wamid.during-send' } };
  try {
    // A signed receipt and its replay must commit while the provider send is still paused.
    expect((await send(delivery)).status).toBe(200);
    expect((await send(delivery)).status).toBe(200);
  } catch (error) {
    permitProviderSend.resolve();
    permitLookup.resolve();
    throw error;
  }
  const disconnecting = t.request('/v1/whatsapp', undefined, 'DELETE');
  permitProviderSend.resolve();
  expect((await sending).status).toBe(200);
  expect((await disconnecting).status).toBe(200);
  permitLookup.resolve();
  expect(await importing).toMatchObject({ status: 'failed' });
  expect(
    await db.owner`select event_id from whatsapp_messages where message_id=${inFlight.id}`,
  ).toHaveLength(0);
  expect(
    (
      await t.request(`${bobConversation}/send`, {
        requestId: randomUUID(),
        text: 'After disconnect',
      })
    ).status,
  ).toBe(409);
  expect(sent).toBe(3);
  expect(
    await db.owner`select m.origin,b.body from whatsapp_messages m
    join event_bodies b on b.workspace_id=m.workspace_id and b.event_id=m.event_id
    where m.workspace_id=${t.id} and m.message_id='wamid.in-flight-reply'`,
  ).toEqual([{ origin: 'accepted', body: 'In flight' }]);

  expect((await send(envelope)).status).toBe(404);
  expect(
    await db.owner`select state,business from whatsapp_connections where id=${connection.id}`,
  ).toEqual([{ state: 'cleanup', business }]);
});

async function syncFixture(
  name: string,
  business: string,
  respond: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  history = false,
) {
  const t = await workspace(name);
  const person = await t.request('/v1/objects/person/upsert', {
    values: { name: { first: 'Customer' }, phones: { primary: { number: recipient } } },
  });
  expect(person.status).toBe(201);
  await db.owner`update whatsapp_phone_periods set began=now()-interval '10 minutes' where workspace_id=${t.id}`;
  await db.owner`insert into whatsapp_connections
    (workspace_id,created_by,state,history,expires_at,customer,phone_id,business)
    values(${t.id},${db.owner.json({ type: 'user', id: t.member.userId })},'verified',${history},
      now()+interval '1 hour','fixture-customer','9010',${business})`;
  let callback: { path: string; secret: string } | undefined;
  vi.stubEnv('KAPSO_API_KEY', 'test-key');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (!url.pathname.endsWith('/9010/webhooks')) return respond(url, init);
      if (init?.method !== 'POST') return Response.json({ data: [] });
      const { whatsapp_webhook: hook } = JSON.parse(String(init.body));
      callback = { path: new URL(hook.url).pathname, secret: hook.secret_key };
      return Response.json({
        data: {
          ...hook,
          id: 'fixture-webhook',
          phone_number_id: '9010',
        },
      });
    }),
  );
  const installed = await t.install();
  expect(installed.status, await installed.clone().text()).toBe(201);
  expect(await t.execute(WHATSAPP.setup)).toEqual({ status: 'succeeded' });
  const [connection] = await db.owner<{ id: string }[]>`update whatsapp_connections
    set active_at=now()-interval '5 minutes' where workspace_id=${t.id} returning id`;
  if (!connection || !callback) throw new Error('Expected an active WhatsApp fixture');
  const { path, secret } = callback;
  const webhook = (input: unknown, event = 'whatsapp.message.received') => {
    const body = JSON.stringify(input);
    return t.app.api.request(path, {
      method: 'POST',
      body,
      headers: {
        'x-webhook-event': event,
        'x-webhook-signature': createHmac('sha256', secret).update(body).digest('hex'),
      },
    });
  };
  return { ...t, connection: connection.id, webhook };
}

function syncPhoneData(business: string) {
  return {
    phone_number_id: '9010',
    customer_id: 'fixture-customer',
    display_phone_number_normalized: business,
    is_coexistence: true,
    status: 'CONNECTED',
  };
}

function syncPhone(business: string) {
  return Response.json({ data: syncPhoneData(business) });
}

function syncMessage(id: string) {
  return {
    id,
    type: 'text',
    timestamp: String(Math.floor(Date.now() / 1000) - 10),
    from: recipient.slice(1),
    text: { body: id },
    kapso: { direction: 'inbound', origin: 'cloud_api', phone_number_id: '9010' },
  };
}

it.each(['expired', 'unavailable'])(
  'resumes provider cleanup after restoring a workspace whose cleanup was %s',
  async (stop) => {
    const name = `coexistence-restored-${stop}`;
    const business = '+14155550125';
    let numberGone = false;
    let releases = 0;
    const t = await syncFixture(name, business, (url, init) => {
      if (url.pathname.endsWith('/9010/webhooks/fixture-webhook'))
        return new Response(null, { status: 204 });
      if (url.pathname.endsWith('/9010')) {
        if (init?.method === 'DELETE') {
          releases++;
          return new Response(null, { status: 204 });
        }
        return numberGone ? new Response(null, { status: 404 }) : syncPhone(business);
      }
      throw new Error('Unexpected provider call');
    });
    const [installation] = await db.owner<{ id: string }[]>`
      select installation_id as id from whatsapp_connections where id=${t.connection}`;
    if (!installation) throw new Error('Expected the installed WhatsApp connection');
    expect((await t.request('/v1/whatsapp/replies', { enabled: true }, 'PATCH')).status).toBe(200);
    expect(
      (
        await t.app.account(`/account/workspaces/${t.id}`, {
          cookie: t.member.cookie,
          method: 'DELETE',
          body: { name },
        })
      ).status,
    ).toBe(200);
    const expectClaim = async () =>
      expect(
        await db.owner`select connection_id from whatsapp_number_claims
        where number_hash=${hash(business)}`,
      ).toEqual([{ connection_id: t.connection }]);
    expect(
      await db.owner`select state,replies from whatsapp_connections where id=${t.connection}`,
    ).toEqual([{ state: 'cleanup', replies: false }]);
    await expectClaim();
    if (stop === 'expired')
      await db.owner`update extension_installations set cleanup_deadline=now()-interval '1 second'
        where id=${installation.id}`;
    // Maintenance has no runnable bundle during this pass.
    const queue = new ExtensionQueue(
      db.connect({ role: RUNTIME_ROLE }),
      new ExtensionCatalog([]).runtime,
    );
    await queue.maintain(db.owner);
    expect(
      await db.owner`select state,last_error from extension_installations where id=${installation.id}`,
    ).toEqual([
      {
        state: 'uninstalled',
        last_error: stop === 'expired' ? 'cleanup_deadline_expired' : 'cleanup_unavailable',
      },
    ]);
    await restoreWorkspace(db.owner, t.id);
    expect((await t.request('/v1/whatsapp', undefined, 'DELETE')).status).toBe(200);
    expect(
      await db.owner`select state from extension_installations where id=${installation.id}`,
    ).toEqual([{ state: 'uninstalling' }]);
    expect(await t.execute(WHATSAPP.cleanup)).toMatchObject({ status: 'retry' });
    expect(releases).toBe(1);
    await expectClaim();
    numberGone = true;
    await db.owner`update extension_jobs set available_at=now() where installation_id=${installation.id}
      and function_id=${WHATSAPP.cleanup} and status='queued'`;
    expect(await t.execute(WHATSAPP.cleanup)).toEqual({ status: 'succeeded' });
    expect(await db.owner`select state from whatsapp_connections where id=${t.connection}`).toEqual(
      [{ state: 'disconnected' }],
    );
    expect(
      await db.owner`select 1 from whatsapp_number_claims where number_hash=${hash(business)}`,
    ).toHaveLength(0);
  },
);

it.each([false, true])(
  'retains a claim while cleaning up a completed signup before approval (expired=%s)',
  async (expired) => {
    const t = await workspace(`coexistence-abandon-${expired}`);
    const number = expired ? '+14155550140' : '+14155550141';
    const [attempt] = await db.owner<{ id: string }[]>`insert into whatsapp_connections
    (workspace_id,created_by,state,history,expires_at,customer,phone_id,business)
    values(${t.id},${db.owner.json({ type: 'user', id: t.member.userId })},'verified',false,
      now()+${expired ? '-1 hour' : '1 hour'}::interval,'fixture-customer','9010',${number}) returning id`;
    if (!attempt) throw new Error('Missing signup fixture');
    let released = false;
    const deletes: string[] = [];
    vi.stubEnv('KAPSO_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/whatsapp/phone_numbers'))
          return Response.json({ data: released ? [] : [syncPhoneData(number)] });
        if (!url.pathname.endsWith('/whatsapp/phone_numbers/9010'))
          throw new Error('Unexpected request');
        if (init?.method === 'DELETE') {
          deletes.push(url.pathname);
          return new Response(null, { status: 204 });
        }
        return released ? new Response(null, { status: 404 }) : syncPhone(number);
      }),
    );
    const cancel = () => t.request('/v1/whatsapp', undefined, 'DELETE');
    const first = expired
      ? await t.request('/v1/whatsapp/setup', { history: false })
      : await cancel();
    expect(first.status, await first.clone().text()).toBe(expired ? 409 : 200);
    expect(await db.owner`select state from whatsapp_connections where id=${attempt.id}`).toEqual([
      { state: 'cleanup' },
    ]);
    expect(
      await db.owner`select 1 from whatsapp_number_claims where connection_id=${attempt.id}`,
    ).toHaveLength(1);
    expect((await cancel()).status).toBe(200);
    expect(deletes).toHaveLength(1);
    released = true;
    expect((await cancel()).status).toBe(200);
    expect(
      await db.owner`select 1 from whatsapp_number_claims where connection_id=${attempt.id}`,
    ).toHaveLength(0);
    expect(await db.owner`select state from whatsapp_connections where id=${attempt.id}`).toEqual([
      { state: 'disconnected' },
    ]);
  },
);

it('rechecks workspace membership at the disconnect transition after the selected connection was read', async () => {
  const number = '+14155550142';
  const t = await syncFixture('coexistence-demote', number, () => syncPhone(number));
  const original = Extensions.prototype.transition;
  vi.spyOn(Extensions.prototype, 'transition').mockImplementation(async function (
    this: Extensions,
    ...args
  ) {
    await db.owner`update organization_members set role='member' where user_id=${t.member.userId}
      and organization_id=(select organization_id from workspaces where id=${t.id})`;
    await db.owner`insert into workspace_members(workspace_id,user_id,organization_id,role)
      select id,${t.member.userId},organization_id,'viewer' from workspaces where id=${t.id}
      on conflict(workspace_id,user_id) do update set role='viewer'`;
    return original.apply(this, args);
  });
  expect((await t.request('/v1/whatsapp', undefined, 'DELETE')).status).toBe(403);
  expect(await db.owner`select state from whatsapp_connections where id=${t.connection}`).toEqual([
    { state: 'active' },
  ]);
});

it('records a withdrawal after acquiring the consent write lock', async () => {
  const number = '+14155550143';
  const message = syncMessage('wamid.consent-lock');
  const t = await syncFixture('coexistence-consent-lock', number, (url) =>
    url.pathname.endsWith(message.id) ? Response.json(message) : syncPhone(number),
  );
  expect((await t.webhook({ phone_number_id: '9010', message })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const [event] = await db.owner<{ event_id: string }[]>`select event_id from whatsapp_messages
    where workspace_id=${t.id} and message_id=${message.id}`;
  if (!event) throw new Error('Missing WhatsApp conversation');
  const locked = deferred(),
    release = deferred();
  const holder = inWorkspace(db.connect({ role: RUNTIME_ROLE }), t.id, async (tx) => {
    await lockSchemaExclusive(tx, t.id);
    locked.resolve();
    await release.promise;
  });
  await locked.promise;
  const write = t.request(`/v1/whatsapp/conversations/${event.event_id}/consent`, {
    affirmative: false,
    evidence: 'Fixture withdrawal',
    givenAt: new Date().toISOString(),
  });
  let cutoff: string | undefined;
  try {
    await vi.waitFor(async () => {
      expect(
        await db.owner`select 1 from pg_locks where locktype='advisory' and not granted
        and classid=21076 and objid::bigint=(hashtext(${t.id})::bigint & 4294967295)`,
      ).toHaveLength(1);
    });
    const [clock] = await db.owner<
      { checked_at: string }[]
    >`select clock_timestamp()::text as checked_at`;
    cutoff = clock?.checked_at;
  } finally {
    release.resolve();
    await holder;
  }
  expect(cutoff).toBeDefined();
  expect(await (await write).json()).toEqual({ consent: 'withdrawn' });
  expect(
    await db.owner`select 1 from whatsapp_consent where workspace_id=${t.id}
    and recorded_at > ${cutoff ?? ''}::timestamptz`,
  ).toHaveLength(1);
});

it.each([
  ['disconnect', '+14155550144'],
  ['status', '+14155550160'],
  ['echo', '+14155550161'],
  ['scan', '+14155550162'],
])('repairs a durable accepted reply with its human author by %s', async (repair, number) => {
  const inbound = syncMessage('wamid.journal-inbound');
  const outbound = {
    ...syncMessage('wamid.journal-outbound'),
    to: recipient.slice(1),
    text: { body: 'Fixture Activity failure' },
    kapso: {
      direction: 'outbound',
      origin: 'cloud_api',
      phone_number_id: '9010',
      status: 'delivered',
    },
  };
  const providerCopy = { ...outbound, text: { body: 'Provider response text' } };
  let released = false;
  const t = await syncFixture(`coexistence-journal-repair-${repair}`, number, (url) => {
    if (url.pathname.endsWith(inbound.id)) return Response.json(inbound);
    if (url.pathname.endsWith(outbound.id)) return Response.json(providerCopy);
    if (url.pathname.endsWith('/9010/messages'))
      return Response.json({ messages: [{ id: outbound.id }] });
    if (url.pathname.endsWith('/whatsapp/messages'))
      return Response.json({ data: repair === 'scan' ? [providerCopy] : [] });
    return released ? new Response(null, { status: 404 }) : syncPhone(number);
  });
  expect((await t.webhook({ phone_number_id: '9010', message: inbound })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const [event] = await db.owner<{ event_id: string }[]>`select event_id from whatsapp_messages
    where workspace_id=${t.id} and message_id=${inbound.id}`;
  if (!event) throw new Error('Missing Conversation fixture');
  const path = `/v1/whatsapp/conversations/${event.event_id}`;
  expect((await t.request('/v1/whatsapp/replies', { enabled: true }, 'PATCH')).status).toBe(200);
  expect(
    (
      await t.request(`${path}/consent`, {
        affirmative: true,
        evidence: 'Fixture opt-in',
        givenAt: new Date().toISOString(),
      })
    ).status,
  ).toBe(200);
  await db.owner`create function fixture_reject_whatsapp_body() returns trigger language plpgsql as $$
    begin raise exception 'fixture Activity insert failure'; end $$`;
  await db.owner`create trigger fixture_reject_whatsapp_body before insert on event_bodies
    for each row when (new.body='Fixture Activity failure') execute function fixture_reject_whatsapp_body()`;
  const requestId = randomUUID();
  try {
    const result = await t.request(`${path}/send`, { requestId, text: outbound.text.body });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ state: 'accepted' });
  } finally {
    await db.owner`drop trigger fixture_reject_whatsapp_body on event_bodies`;
    await db.owner`drop function fixture_reject_whatsapp_body()`;
  }
  const [dispatch] = await db.owner`select message_id,actor from whatsapp_attempts
    where workspace_id=${t.id} and request_id=${requestId}`;
  if (!dispatch) throw new Error('Missing durable accepted attempt');
  expect(dispatch).toMatchObject({
    message_id: outbound.id,
    actor: { type: 'user', id: t.member.userId },
  });
  expect(
    await db.owner`select 1 from whatsapp_messages where workspace_id=${t.id}
    and message_id=${outbound.id}`,
  ).toHaveLength(0);
  if (repair === 'disconnect') {
    expect((await t.request('/v1/whatsapp', undefined, 'DELETE')).status).toBe(200);
    released = true;
    expect(await t.execute(WHATSAPP.cleanup)).toEqual({ status: 'succeeded' });
  } else if (repair === 'echo') {
    expect(
      (await t.webhook({ phone_number_id: '9010', message: providerCopy }, 'whatsapp.message.sent'))
        .status,
    ).toBe(200);
    expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  } else {
    if (repair === 'status')
      await db.owner`update whatsapp_attempts set next_check=now() where workspace_id=${t.id}
        and request_id=${requestId}`;
    expect(await t.poll()).toEqual({ status: 'succeeded' });
  }
  const [record] = await db.owner<{ event_id: string; body: string }[]>`
    select m.event_id,b.body from whatsapp_messages m
    join event_bodies b on b.workspace_id=m.workspace_id and b.event_id=m.event_id
    where m.workspace_id=${t.id}
    and m.message_id=${outbound.id}`;
  if (!record) throw new Error('Missing repaired Activity fixture');
  expect(record.body).toBe(outbound.text.body);
  expect(
    await db.owner`select distinct actor from field_assertions where workspace_id=${t.id}
    and record_id=${record.event_id}`,
  ).toEqual([{ actor: dispatch.actor }]);
});

it('keeps a cancelled signup while its provider link can still complete', async () => {
  const t = await workspace('coexistence-open-cancellation');
  const [attempt] = await db.owner<{ id: string }[]>`insert into whatsapp_connections
    (workspace_id,created_by,state,history,expires_at,customer,setup_link)
    values(${t.id},${db.owner.json({ type: 'user', id: t.member.userId })},'setup',false,
      now()+interval '1 hour','fixture-customer','pending-link') returning id`;
  if (!attempt) throw new Error('Missing signup fixture');
  let expired = false;
  const requests: string[] = [];
  vi.stubEnv('KAPSO_API_KEY', 'test-key');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      requests.push(init?.method ?? 'GET');
      const url = new URL(input);
      if (url.pathname.endsWith('/whatsapp/phone_numbers')) return Response.json({ data: [] });
      if (url.pathname.endsWith('/setup_links'))
        return Response.json({
          data: [
            {
              id: 'pending-link',
              url: 'https://kapso.ai/signup',
              status: expired ? 'expired' : 'active',
              whatsapp_setup_status: 'pending',
            },
          ],
        });
      throw new Error('Unexpected provider request');
    }),
  );
  const cancel = () => t.request('/v1/whatsapp', undefined, 'DELETE');
  expect((await cancel()).status).toBe(200);
  expect(await db.owner`select state from whatsapp_connections where id=${attempt.id}`).toEqual([
    { state: 'cleanup' },
  ]);
  expect((await t.request('/v1/whatsapp/setup', { history: false })).status).toBe(409);
  expired = true;
  expect((await cancel()).status).toBe(200);
  expect(await db.owner`select state from whatsapp_connections where id=${attempt.id}`).toEqual([
    { state: 'disconnected' },
  ]);
  expect(requests).not.toContain('PATCH');
});

it.each(['no number', 'number appeared', 'revocation unconfirmed'] as const)(
  'reconciles a cancelled, failed signup after revocation: %s',
  async (outcome) => {
    const t = await workspace(`coexistence-revoke-${outcome.replaceAll(' ', '-')}`);
    const business = '+14155550170';
    const [attempt] = await db.owner<{ id: string }[]>`insert into whatsapp_connections
      (workspace_id,created_by,state,history,expires_at,customer,setup_link)
      values(${t.id},${db.owner.json({ type: 'user', id: t.member.userId })},'setup',false,
        now()+interval '1 hour','fixture-customer','failed-link') returning id`;
    if (!attempt) throw new Error('Missing signup fixture');
    let revoked = false;
    let released = false;
    const revokeStarted = deferred();
    const allowRevoke = deferred();
    const patch = vi.fn(async (_method: string | undefined, _body: unknown) => {
      revokeStarted.resolve();
      await allowRevoke.promise;
      revoked = outcome !== 'revocation unconfirmed';
      throw new Error('The response was lost');
    });
    const release = vi.fn(() => new Response(null, { status: 204 }));
    vi.stubEnv('KAPSO_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/customers/fixture-customer/setup_links/failed-link')) {
          return patch(init?.method, JSON.parse(String(init?.body)));
        }
        if (url.pathname.endsWith('/customers/fixture-customer/setup_links'))
          return Response.json({
            data: [
              {
                id: 'failed-link',
                url: 'https://kapso.ai/signup',
                status: revoked ? 'revoked' : 'active',
                whatsapp_setup_status: 'failed',
              },
            ],
          });
        if (url.pathname.endsWith('/whatsapp/phone_numbers'))
          return Response.json({
            data:
              revoked && outcome === 'number appeared' && !released
                ? [syncPhoneData(business)]
                : [],
          });
        if (url.pathname.endsWith('/whatsapp/phone_numbers/9010')) {
          if (init?.method === 'DELETE') return release();
          return released ? new Response(null, { status: 404 }) : syncPhone(business);
        }
        throw new Error('Unexpected provider request');
      }),
    );
    const cancel = () => t.request('/v1/whatsapp', undefined, 'DELETE');
    const first = cancel();
    await revokeStarted.promise;
    const second = cancel();
    allowRevoke.resolve();
    expect((await Promise.all([first, second])).map((response) => response.status)).toEqual([
      200, 200,
    ]);
    expect(patch).toHaveBeenCalledTimes(outcome === 'revocation unconfirmed' ? 2 : 1);
    for (const call of patch.mock.calls)
      expect(call).toEqual(['PATCH', { setup_link: { status: 'revoked' } }]);
    expect(await db.owner`select state from whatsapp_connections where id=${attempt.id}`).toEqual([
      { state: outcome === 'no number' ? 'disconnected' : 'cleanup' },
    ]);
    if (outcome === 'number appeared') {
      expect(release).toHaveBeenCalledOnce();
      expect(
        await db.owner`select 1 from whatsapp_number_claims where connection_id=${attempt.id}`,
      ).toHaveLength(1);
      released = true;
      expect((await cancel()).status).toBe(200);
      expect(
        await db.owner`select 1 from whatsapp_number_claims where connection_id=${attempt.id}`,
      ).toHaveLength(0);
    }
  },
);

it('preserves a signed conversation phone and rejects a conflicting lookup', async () => {
  const business = '+14155550110';
  const message = syncMessage('wamid.counterparty');
  const lookup = { ...message, from: null, kapso: { ...message.kapso, phone_number: recipient } };
  const t = await syncFixture('coexistence-counterparty', business, (url) =>
    url.pathname.endsWith('/9010') ? syncPhone(business) : Response.json(lookup),
  );
  const envelope = {
    phone_number_id: '9010',
    conversation: { phone_number: '14155550111' },
    message: { ...message, from: null },
  };
  expect((await t.webhook(envelope)).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  expect(await db.owner`select 1 from whatsapp_messages where workspace_id=${t.id}`).toHaveLength(
    0,
  );
  expect(await db.owner`select 1 from whatsapp_windows where workspace_id=${t.id}`).toHaveLength(0);

  expect((await t.webhook({ ...envelope, conversation: { phone_number: recipient } })).status).toBe(
    200,
  );
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  expect(await db.owner`select 1 from whatsapp_messages where workspace_id=${t.id}`).toHaveLength(
    1,
  );
  expect(await db.owner`select 1 from whatsapp_windows where workspace_id=${t.id}`).toHaveLength(1);
});

// Kapso marks history rows only with origin `history_sync` and the number's ID.
// That cannot show Meta released them for this signup, so the admin's choice
// alone must not admit them, even when a late row falls inside the live interval.
it('keeps history_sync rows out when the admin chose history (#279)', async () => {
  const business = '+14155550115';
  const live = syncMessage('wamid.live-after-history-choice');
  const history = {
    ...syncMessage('wamid.history-after-history-choice'),
    kapso: { direction: 'inbound', origin: 'history_sync', phone_number_id: '9010' },
  };
  const rows = [history, live];
  const t = await syncFixture(
    'coexistence-history-choice',
    business,
    (url) => {
      if (url.pathname.endsWith('/9010')) return syncPhone(business);
      if (url.pathname.endsWith('/whatsapp/messages')) return Response.json({ data: rows });
      const row = rows.find((m) => url.pathname.endsWith(`/messages/${m.id}`));
      return row ? Response.json(row) : new Response(null, { status: 404 });
    },
    true,
  );
  const admitted = () =>
    db.owner<{ message_id: string }[]>`select message_id from whatsapp_messages
      where workspace_id=${t.id} order by message_id`;

  expect((await t.webhook({ phone_number_id: '9010', message: history })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  expect(await admitted()).toEqual([]);
  expect(await db.owner`select 1 from whatsapp_windows where workspace_id=${t.id}`).toHaveLength(0);

  expect((await t.webhook({ phone_number_id: '9010', message: live })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  expect(await t.poll()).toEqual({ status: 'succeeded' });
  expect(await admitted()).toEqual([{ message_id: live.id }]);
  expect(await (await t.request('/v1/whatsapp')).json()).toMatchObject({
    connection: { state: 'active', history: 'unavailable' },
  });
});

it('keeps the subscription warning when an in-flight scan cursor expires', async () => {
  const business = '+14155550114';
  const listing = deferred();
  const continueListing = deferred();
  const t = await syncFixture('coexistence-subscription-cursor', business, async (url) => {
    if (url.pathname.endsWith('/9010')) return syncPhone(business);
    if (!url.searchParams.has('after'))
      return Response.json({ data: [], paging: { next: 'saved-cursor' } });
    listing.resolve();
    await continueListing.promise;
    return new Response(null, { status: 400 });
  });
  await t.poll();
  const scan = t.poll();
  try {
    await listing.promise;
    expect(
      (await t.webhook({ phone_number_id: '9010', messages: [syncMessage('wamid.batch')] })).status,
    ).toBe(400);
  } finally {
    continueListing.resolve();
    await scan;
  }
  expect(await db.owner`select scan from whatsapp_connections where id=${t.connection}`).toEqual([
    { scan: { issue: 'subscription' } },
  ]);
});

it('keeps its number claim and disables replies when the provider revokes access during paging', async () => {
  const business = '+14155550112';
  let forbidden = false;
  let pages = 0;
  const t = await syncFixture('coexistence-denied-scan', business, (url) => {
    if (url.pathname.endsWith('/9010'))
      return forbidden ? new Response(null, { status: 403 }) : syncPhone(business);
    pages++;
    return Response.json({
      data: [syncMessage('wamid.scan-first')],
      paging: { next: 'scan-cursor' },
    });
  });
  expect((await t.request('/v1/whatsapp/replies', { enabled: true }, 'PATCH')).status).toBe(200);
  expect(await t.poll()).toEqual({ status: 'succeeded' });
  const connection = () => db.owner`select state,replies,scan->>'cursor' as cursor
    from whatsapp_connections where id=${t.connection}`;
  expect(await connection()).toEqual([{ state: 'active', replies: true, cursor: 'scan-cursor' }]);

  forbidden = true;
  expect(await t.poll()).toEqual({ status: 'succeeded' });
  expect(await connection()).toEqual([
    { state: 'attention', replies: false, cursor: 'scan-cursor' },
  ]);
  expect(pages).toBe(1);
  expect(
    await db.owner`select connection_id from whatsapp_number_claims where workspace_id=${t.id}`,
  ).toEqual([{ connection_id: t.connection }]);
});

it('materializes failure-first evidence and lets later provider status checks progress', async () => {
  const business = '+14155550113';
  const inbound = syncMessage('wamid.check-inbound');
  const outbound = {
    ...syncMessage('wamid.lagging'),
    from: undefined,
    to: recipient.slice(1),
    kapso: { direction: 'outbound', origin: 'cloud_api', phone_number_id: '9010', status: 'sent' },
  };
  const failed = (id: string) => ({
    ...outbound,
    id,
    kapso: {
      ...outbound.kapso,
      status: 'failed',
      statuses: [{ id, status: 'failed', errors: [{ code: 131047 }] }],
    },
  });
  const t = await syncFixture('coexistence-check-batch', business, (url) => {
    if (url.pathname.endsWith('/9010')) return syncPhone(business);
    if (url.pathname.endsWith('/whatsapp/messages')) return Response.json({ data: [] });
    if (url.pathname.endsWith(inbound.id)) return Response.json(inbound);
    if (url.pathname.endsWith(outbound.id)) return Response.json(outbound);
    if (url.pathname.endsWith('/wamid.newer')) return Response.json(failed('wamid.newer'));
    return new Response(null, { status: 404 });
  });
  expect((await t.webhook({ phone_number_id: '9010', message: inbound })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  await db.owner`insert into whatsapp_attempts
    (workspace_id,request_id,generation,thread,conversation,actor,body,state,dispatched,message_id,next_check)
    select m.workspace_id,uuidv7(),${t.connection},m.thread,m.event_id,
      ${db.owner.json({ type: 'user', id: t.member.userId })},'fixture reply',
      case when i between 1 and 11 then 'failed' else 'accepted' end,
      now()-interval '1 minute',
      case i when 0 then 'wamid.lagging' when 12 then 'wamid.newer' else 'wamid.unavailable-'||i end,
      now()-make_interval(secs=>13-i)
    from whatsapp_messages m cross join generate_series(0,12) i
    where m.workspace_id=${t.id} and m.message_id=${inbound.id}`;
  expect(
    (
      await t.webhook(
        { phone_number_id: '9010', message: failed(outbound.id) },
        'whatsapp.message.failed',
      )
    ).status,
  ).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const attempts = () => db.owner`select message_id,state,error_code,next_check is null as done
    from whatsapp_attempts where workspace_id=${t.id} and message_id in (${outbound.id},'wamid.newer')
    order by message_id`;
  expect(await attempts()).toEqual([
    { message_id: outbound.id, state: 'failed', error_code: 131047, done: false },
    { message_id: 'wamid.newer', state: 'accepted', error_code: null, done: false },
  ]);
  expect(await t.poll()).toEqual({ status: 'succeeded' });
  expect(
    await db.owner`select message_id from whatsapp_messages where workspace_id=${t.id} and message_id=${outbound.id}`,
  ).toEqual([{ message_id: outbound.id }]);
  expect(await t.poll()).toEqual({ status: 'succeeded' });
  expect(await attempts()).toEqual([
    { message_id: outbound.id, state: 'failed', error_code: 131047, done: true },
    { message_id: 'wamid.newer', state: 'failed', error_code: 131047, done: true },
  ]);
});

it('settles an admitted failure past the cleanup lookup batch without appending provider content', async () => {
  const business = '+14155550117';
  const inbound = syncMessage('wamid.cleanup-inbound');
  const outgoing = {
    ...syncMessage('wamid.cleanup-fifth'),
    from: undefined,
    to: recipient.slice(1),
    kapso: { direction: 'outbound', origin: 'cloud_api', phone_number_id: '9010', status: 'sent' },
  };
  let released = false;
  const lookedUp: string[] = [];
  const t = await syncFixture('coexistence-cleanup-receipts', business, (url, init) => {
    if (url.pathname.endsWith('/9010')) {
      if (init?.method === 'DELETE') released = true;
      return released ? new Response(null, { status: 404 }) : syncPhone(business);
    }
    if (url.pathname.includes('/webhooks/')) return new Response(null, { status: 204 });
    const messageId = url.pathname.split('/').at(-1) ?? '';
    lookedUp.push(messageId);
    return Response.json(messageId === inbound.id ? inbound : { ...outgoing, id: messageId });
  });
  expect((await t.webhook({ phone_number_id: '9010', message: inbound })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const [root] = await db.owner<{ event_id: string; thread: string }[]>`select event_id,thread
    from whatsapp_messages where workspace_id=${t.id} and message_id=${inbound.id}`;
  if (!root) throw new Error('Expected the inbound Conversation');
  for (let index = 0; index < 5; index++) {
    await db.owner`insert into whatsapp_attempts
      (workspace_id,request_id,generation,thread,conversation,actor,body,state,dispatched,message_id,next_check)
      values(${t.id},uuidv7(),${t.connection},${root.thread},${root.event_id},
        ${db.owner.json({ type: 'user', id: t.member.userId })},'fixture accepted reply',
        'accepted',now()-interval '1 minute',${index === 4 ? outgoing.id : `wamid.cleanup-${index}`},
        now()-make_interval(secs=>${5 - index}))`;
  }

  const failed = (id: string, to: string) => ({
    ...outgoing,
    id,
    to,
    kapso: {
      ...outgoing.kapso,
      status: 'failed',
      statuses: [{ id, status: 'failed', errors: [{ code: 131047 }] }],
    },
  });
  expect(
    (
      await t.webhook(
        { phone_number_id: '9010', message: failed('wamid.cleanup-3', '14155550123') },
        'whatsapp.message.failed',
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await t.webhook(
        { phone_number_id: '9010', message: failed(outgoing.id, outgoing.to) },
        'whatsapp.message.failed',
      )
    ).status,
  ).toBe(200);
  // A previously admitted job may have succeeded without applying its evidence
  // when it ran while the connection needed attention.
  await db.owner`update extension_jobs set status='succeeded' where workspace_id=${t.id}
    and function_id=${WHATSAPP.sync} and status='queued'`;
  expect((await t.request('/v1/whatsapp', undefined, 'DELETE')).status).toBe(200);
  expect(await t.execute(WHATSAPP.cleanup)).toMatchObject({ status: 'retry' });
  expect(released).toBe(true);
  await db.owner`update extension_jobs set available_at=now()
    where workspace_id=${t.id} and function_id=${WHATSAPP.cleanup}`;
  expect(await t.execute(WHATSAPP.cleanup)).toEqual({ status: 'succeeded' });

  expect(lookedUp).not.toContain(outgoing.id);
  expect(
    await db.owner`select message_id,state,error_code from whatsapp_attempts
    where workspace_id=${t.id} and message_id in (${outgoing.id},'wamid.cleanup-3') order by message_id`,
  ).toEqual([
    { message_id: 'wamid.cleanup-3', state: 'accepted', error_code: null },
    { message_id: outgoing.id, state: 'failed', error_code: 131047 },
  ]);
  expect(
    await db.owner`select m.message_id,b.body from whatsapp_messages m
      join event_bodies b on b.workspace_id=m.workspace_id and b.event_id=m.event_id
      where m.workspace_id=${t.id} and m.direction='outbound' order by m.message_id`,
  ).toEqual(
    Array.from({ length: 5 }, (_, index) => ({
      message_id: index === 4 ? outgoing.id : `wamid.cleanup-${index}`,
      body: 'fixture accepted reply',
    })),
  );
});

it('uses confirmed outbound provider time for transcript cursors and the Activity date', async () => {
  const business = '+14155550118';
  const base = Math.floor(Date.now() / 1000) - 30;
  const outgoing = {
    ...syncMessage('wamid.z-reconciled'),
    from: undefined,
    to: recipient.slice(1),
    timestamp: String(base),
    kapso: { direction: 'outbound', origin: 'cloud_api', phone_number_id: '9010', status: 'sent' },
  };
  const inbound = [1, 2, 3, 4, 5].map((offset) => ({
    ...syncMessage(`wamid.a-inbound-${offset}`),
    timestamp: String(base + offset),
  }));
  const messages = new Map([outgoing, ...inbound].map((message) => [message.id, message]));
  const t = await syncFixture('coexistence-reconciled-date', business, (url) => {
    if (url.pathname.endsWith('/9010')) return syncPhone(business);
    if (url.pathname.endsWith('/whatsapp/messages')) return Response.json({ data: inbound });
    return Response.json(messages.get(url.pathname.split('/').at(-1) ?? ''));
  });
  expect(
    (await t.webhook({ phone_number_id: '9010', message: outgoing }, 'whatsapp.message.sent'))
      .status,
  ).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const [sent] = await db.owner<
    { event_id: string }[]
  >`update whatsapp_messages set origin='accepted'
    where workspace_id=${t.id} and message_id=${outgoing.id} returning event_id`;
  if (!sent) throw new Error('Expected provisional outbound evidence');
  expect(await t.poll()).toEqual({ status: 'succeeded' });

  const confirmed = { ...outgoing, timestamp: String(base + 5) };
  messages.set(confirmed.id, confirmed);
  expect(
    (await t.webhook({ phone_number_id: '9010', message: confirmed }, 'whatsapp.message.sent'))
      .status,
  ).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });

  const contentUrl = `/v1/events/${sent.event_id}/content`;
  const first = await t.request(contentUrl);
  expect(first.status).toBe(200);
  const page = (await first.json()) as { parts: { text: string }[]; nextAfter: string | null };
  expect(page.parts.map(({ text }) => text)).toEqual(inbound.map(({ id }) => id));
  expect(page.nextAfter).toBeTruthy();
  const last = await t.request(`${contentUrl}?after=${page.nextAfter}`);
  expect(await last.json()).toMatchObject({
    parts: [
      {
        id: sent.event_id,
        text: outgoing.id,
        originalDate: new Date((base + 5) * 1000).toISOString(),
      },
    ],
    nextAfter: null,
  });

  const feed = await t.request('/v1/feed/query', { mode: 'events', channel: 'whatsapp' });
  expect(await feed.json()).toMatchObject({
    items: [
      {
        record: {
          id: sent.event_id,
          event: { occurredAt: new Date((base + 5) * 1000).toISOString() },
        },
      },
    ],
  });
});

it('checks every outstanding accepted send before releasing the provider number', async () => {
  const business = '+14155550151';
  const inbound = syncMessage('wamid.cleanup-pass-inbound');
  const acceptedIds = Array.from({ length: 5 }, (_, index) => `wamid.cleanup-pass-${index}`);
  const lastId = 'wamid.cleanup-pass-4';
  const lateId = 'wamid.cleanup-pass-0';
  let released = false,
    lateFailure = false;
  const checked: string[] = [];
  const t = await syncFixture('coexistence-cleanup-pass', business, (url, init) => {
    if (url.pathname.endsWith('/9010')) {
      if (init?.method === 'DELETE') {
        released = true;
        return new Response(null, { status: 204 });
      }
      return syncPhone(business);
    }
    if (url.pathname.includes('/webhooks/')) return new Response(null, { status: 204 });
    const id = url.pathname.split('/').at(-1) ?? '';
    if (id === inbound.id) return Response.json(inbound);
    checked.push(id);
    const failed = id === lastId || (id === lateId && lateFailure);
    return Response.json({
      ...syncMessage(id),
      from: undefined,
      to: recipient.slice(1),
      kapso: {
        direction: 'outbound',
        origin: 'cloud_api',
        phone_number_id: '9010',
        status: failed ? 'failed' : 'sent',
        statuses: failed ? [{ id, status: 'failed', errors: [{ code: 131047 }] }] : [],
      },
    });
  });
  expect((await t.webhook({ phone_number_id: '9010', message: inbound })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const [root] = await db.owner<{ event_id: string; thread: string }[]>`
    select event_id,thread from whatsapp_messages where workspace_id=${t.id} and message_id=${inbound.id}`;
  if (!root) throw new Error('Missing WhatsApp conversation');
  for (const [index, id] of acceptedIds.entries()) {
    await db.owner`insert into whatsapp_attempts
      (workspace_id,request_id,generation,thread,conversation,actor,body,state,dispatched,message_id,next_check)
      values(${t.id},uuidv7(),${t.connection},${root.thread},${root.event_id},
        ${db.owner.json({ type: 'user', id: t.member.userId })},'fixture accepted reply',
        'accepted',now()-interval '1 minute',${id},now()-make_interval(secs=>${5 - index}))`;
  }

  expect((await t.request('/v1/whatsapp', undefined, 'DELETE')).status).toBe(200);
  await db.owner`update extension_jobs set cycle_attempt=9 where workspace_id=${t.id}
    and function_id=${WHATSAPP.cleanup}`;
  expect(await t.execute(WHATSAPP.cleanup)).toMatchObject({
    status: 'retry',
    code: 'provider_cleanup_progress',
  });
  expect(checked).toHaveLength(4);
  expect(checked).not.toContain(lastId);
  expect(released).toBe(false);
  expect(
    await db.owner`select status,cycle_attempt from extension_jobs where workspace_id=${t.id}
    and function_id=${WHATSAPP.cleanup}`,
  ).toEqual([{ status: 'queued', cycle_attempt: 0 }]);
  await db.owner`update extension_jobs set available_at=now() where workspace_id=${t.id}
    and function_id=${WHATSAPP.cleanup}`;
  expect(await t.execute(WHATSAPP.cleanup)).toMatchObject({ status: 'retry' });
  expect(checked.toSorted()).toEqual(acceptedIds);
  expect(released).toBe(true);
  expect(
    await db.owner`select state,error_code from whatsapp_attempts where workspace_id=${t.id}
    and message_id=${lastId}`,
  ).toEqual([{ state: 'failed', error_code: 131047 }]);
  lateFailure = true;
  await db.owner`update whatsapp_attempts set next_check=now() where workspace_id=${t.id}
    and message_id=${lateId}`;
  await db.owner`update extension_jobs set available_at=now() where workspace_id=${t.id}
    and function_id=${WHATSAPP.cleanup}`;
  expect(await t.execute(WHATSAPP.cleanup)).toMatchObject({ status: 'retry' });
  expect(checked.at(-1)).toBe(lateId);
  expect(
    await db.owner`select state,error_code from whatsapp_attempts where workspace_id=${t.id}
    and message_id=${lateId}`,
  ).toEqual([{ state: 'failed', error_code: 131047 }]);
});

it('repairs an accepted reply on its original phone period after reassignment', async () => {
  const business = '+14155550152';
  const inbound = syncMessage('wamid.cleanup-original');
  const acceptedId = 'wamid.cleanup-original-accepted';
  const t = await syncFixture('coexistence-cleanup-original', business, (url, init) => {
    if (url.pathname.includes('/webhooks/')) return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/9010'))
      return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : syncPhone(business);
    return Response.json(inbound);
  });
  expect((await t.webhook({ phone_number_id: '9010', message: inbound })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const [root] = await db.owner<{ event_id: string; thread: string; person: string }[]>`
    select m.event_id,m.thread,t.person from whatsapp_messages m join whatsapp_threads t on t.id=m.thread
    where m.workspace_id=${t.id} and m.message_id=${inbound.id}`;
  if (!root) throw new Error('Missing WhatsApp conversation');
  await db.owner`insert into whatsapp_attempts
    (workspace_id,request_id,generation,thread,conversation,actor,body,state,dispatched,message_id)
    values(${t.id},uuidv7(),${t.connection},${root.thread},${root.event_id},
       ${db.owner.json({ type: 'user', id: t.member.userId })},'original recipient only',
       'accepted',now()-interval '1 minute',${acceptedId})`;
  expect(
    (await t.request('/v1/objects/person/upsert', { id: root.person, values: { phones: null } }))
      .status,
  ).toBe(200);
  const replacement = await t.request('/v1/objects/person/upsert', {
    values: { name: { first: 'Replacement' }, phones: { primary: { number: recipient } } },
  });
  expect(replacement.status).toBe(201);
  const { id: replacementId } = (await replacement.json()) as { id: string };
  expect(
    await db.owner`select person from whatsapp_phone_periods where workspace_id=${t.id} and ended is null`,
  ).toEqual([{ person: replacementId }]);

  expect((await t.request('/v1/whatsapp', undefined, 'DELETE')).status).toBe(200);
  expect(await t.execute(WHATSAPP.cleanup)).toMatchObject({ status: 'retry' });
  expect(
    await db.owner`select m.thread,b.body,l.record_id as participant from whatsapp_messages m
    join event_bodies b on b.workspace_id=m.workspace_id and b.event_id=m.event_id
    join event_links l on l.workspace_id=m.workspace_id and l.event_id=m.event_id and l.link='participant'
    where m.workspace_id=${t.id} and m.message_id=${acceptedId}`,
  ).toEqual([{ thread: root.thread, body: 'original recipient only', participant: root.person }]);
});

async function addWhatsAppMember(
  t: Awaited<ReturnType<typeof workspace>>,
  role: 'admin' | 'editor' | 'viewer',
) {
  const person = await t.app.signIn();
  await db.owner`insert into organization_members(organization_id,user_id,role)
    select organization_id,${person.userId},'member' from workspaces where id=${t.id}`;
  await db.owner`insert into workspace_members(workspace_id,user_id,organization_id,role)
    select id,${person.userId},organization_id,${role} from workspaces where id=${t.id}`;
  return person;
}

it('refuses to approve a WhatsApp signup after the approving admin is demoted', async () => {
  const t = await workspace('coexistence-approval-downgrade');
  const approver = await addWhatsAppMember(t, 'admin');
  const number = '+14155550145';
  await db.owner`insert into whatsapp_connections
    (workspace_id,created_by,state,history,expires_at,customer,phone_id,business)
    values(${t.id},${db.owner.json({ type: 'user', id: approver.userId })},'verified',false,
      now()+interval '1 hour','fixture-customer','9010',${number})`;
  const approve = await t.prepareInstall(approver.cookie);
  const holder = await holdLock(
    db,
    (tx) => lockSchemaExclusive(tx, t.id),
    async (tx) => {
      await lockWhatsAppAuthorization(tx, t.id, approver.userId, false);
      await tx`update workspace_members set role='viewer'
        where workspace_id=${t.id} and user_id=${approver.userId}`;
    },
  );
  const approval = approve();
  try {
    await vi.waitFor(async () => {
      expect(
        await db.owner`select 1 from pg_locks where locktype='advisory' and not granted
        and classid=21076 and objid::bigint=(hashtext(${t.id})::bigint & 4294967295)`,
      ).toHaveLength(1);
    });
  } finally {
    await holder.release();
  }
  expect((await approval).status).toBe(403);
  expect(
    await db.owner`select state,installation_id from whatsapp_connections where workspace_id=${t.id}`,
  ).toEqual([{ state: 'verified', installation_id: null }]);
  expect(
    await db.owner`select 1 from whatsapp_number_claims where workspace_id=${t.id}`,
  ).toHaveLength(0);
  expect(await db.owner`select 1 from extension_jobs where workspace_id=${t.id}`).toHaveLength(0);
  expect(
    await db.owner`select 1 from extension_installations where workspace_id=${t.id}`,
  ).toHaveLength(0);
});

async function replyAuthorizationFixture(name: string, number: string) {
  const message = syncMessage(`wamid.${name}`);
  const send = vi.fn(() =>
    Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.reply' }] }),
  );
  const t = await syncFixture(name, number, (url, init) => {
    if (url.pathname.endsWith(message.id)) return Response.json(message);
    if (url.pathname.endsWith('/messages') && init?.method === 'POST') return send();
    return syncPhone(number);
  });
  expect((await t.webhook({ phone_number_id: '9010', message })).status).toBe(200);
  expect(await t.execute(WHATSAPP.sync)).toEqual({ status: 'succeeded' });
  const [event] = await db.owner<{ event_id: string }[]>`select event_id from whatsapp_messages
    where workspace_id=${t.id} and message_id=${message.id}`;
  if (!event) throw new Error('Missing WhatsApp conversation');
  const conversation = `/v1/whatsapp/conversations/${event.event_id}`;
  const consentEvidence = {
    affirmative: true,
    evidence: 'Fixture consent',
    givenAt: new Date().toISOString(),
  };
  expect((await t.request('/v1/whatsapp/replies', { enabled: true }, 'PATCH')).status).toBe(200);
  expect(await (await t.request(`${conversation}/consent`, consentEvidence)).json()).toEqual({
    consent: 'opted_in',
  });
  expect(await (await t.request(conversation)).json()).toMatchObject({ open: true, reason: null });
  return { ...t, conversation, consentEvidence, message, send };
}

it('rejects send and consent from a viewer, a write-capable API key, and an installation run', async () => {
  const t = await replyAuthorizationFixture('coexistence-human-replies', '+14155550146');
  const viewer = await addWhatsAppMember(t, 'viewer');
  const { key } = await createApiKey(db.owner, {
    workspace: t.id,
    name: 'Fixture user key',
    actor: { type: 'user', id: t.member.userId },
    scopes: ['read', 'write'],
    actsForUser: t.member.userId,
  });
  const notice = { ...t.message, id: 'wamid.authorization-run' };
  expect((await t.webhook({ phone_number_id: '9010', message: notice })).status).toBe(200);
  const { token, run } = await t.claim(WHATSAPP.sync);
  expect(run.scopes).toContain('write');
  const request = (path: string, bearer: string, body: unknown) =>
    t.app.api.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  for (const [action, body] of [
    ['send', { requestId: randomUUID(), text: 'Fixture reply' }],
    ['consent', { ...t.consentEvidence, affirmative: false }],
  ] as const) {
    const path = `${t.conversation}/${action}`;
    expect(
      (await t.app.v1(path, { workspace: t.id, cookie: viewer.cookie, method: 'POST', body }))
        .status,
    ).toBe(403);
    for (const bearer of [key, token]) {
      const rejected = await request(path, bearer, body);
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toMatchObject({
        error: { message: 'Sign in as a workspace member to use WhatsApp.' },
      });
    }
  }
  expect(t.send).not.toHaveBeenCalled();
  expect(await db.owner`select 1 from whatsapp_attempts where workspace_id=${t.id}`).toHaveLength(
    0,
  );
  expect(
    await db.owner`select affirmative from whatsapp_consent where workspace_id=${t.id}`,
  ).toEqual([{ affirmative: true }]);
});

it('does not dispatch a reserved WhatsApp reply after the sender is demoted', async () => {
  const t = await replyAuthorizationFixture('coexistence-send-downgrade', '+14155550147');
  const editor = await addWhatsAppMember(t, 'editor');
  const holder = await holdLock(
    db,
    (tx) => lockWhatsAppAuthorization(tx, t.id, editor.userId, false),
    (tx) => tx`update workspace_members set role='viewer'
      where workspace_id=${t.id} and user_id=${editor.userId}`,
  );
  const requestId = randomUUID();
  const reply = t.app.v1(`${t.conversation}/send`, {
    workspace: t.id,
    cookie: editor.cookie,
    method: 'POST',
    body: { requestId, text: 'Fixture reply' },
  });
  const attempt = () => db.owner`select state,dispatched from whatsapp_attempts
    where workspace_id=${t.id} and request_id=${requestId}`;
  try {
    await vi.waitFor(async () => {
      expect(await attempt()).toEqual([{ state: 'pending', dispatched: null }]);
      expect(
        await db.owner`select 1 from pg_locks where locktype='advisory' and not granted
        and classid=21421 and objid::bigint=(hashtext(${`${t.id}:${editor.userId}`})::bigint & 4294967295)`,
      ).toHaveLength(1);
    });
  } finally {
    await holder.release();
  }
  const outcome = await reply;
  expect(outcome.status, await outcome.clone().text()).toBe(200);
  expect(await outcome.json()).toMatchObject({
    state: 'failed',
    reason: 'This action needs current write access',
  });
  expect(await attempt()).toEqual([{ state: 'failed', dispatched: null }]);
  expect(t.send).not.toHaveBeenCalled();
});
