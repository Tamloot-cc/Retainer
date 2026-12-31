import { randomUUID } from 'node:crypto';
import { resendInboxManifest } from '@retainer/runner/resend-inbox-contract';
import type { AgentChanges, InboxAddressCheck, SchemaDescription } from '@retainer/shared';
import { expect, it } from 'vitest';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { deliverMail } from '../../src/worker/mail.js';
import { ORIGIN } from '../helpers/accounts.js';
import { callTool } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture, testCompanyBinding } from '../helpers/extensions.js';
import { authoringHelpers, type Fixture } from '../helpers/saved-items.js';

// The decisions a trusted agent makes besides publishing, and the ones that
// stay with the person (docs/specs/agent-trust.md 4, 7, 9).

const db = useTestDatabase({ perTestPools: true });
const { fixture, cliAccess, oauth } = authoringHelpers(db);

type Answer = { error: { code: string; message: string; details?: Record<string, unknown> } };

async function agent(f: Fixture, trust = true, cookie = f.admin.cookie) {
  const { client } = await oauth(f, cookie, false, 'read write', trust);
  const call = async <T = unknown>(name: string, input: Record<string, unknown>) => {
    const result = await callTool<T>(client, name, input);
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    return result.body;
  };
  const refused = async (name: string, input: Record<string, unknown>) => {
    const result = await callTool<Answer>(client, name, input);
    expect(result.isError, JSON.stringify(result.body)).toBe(true);
    return result.body.error;
  };
  return { client, call, refused };
}
type Agent = Awaited<ReturnType<typeof agent>>;

it('installs, disables and enables an extension, and leaves removing it to a person', async () => {
  const manifest = extensionFixture({
    scopes: ['read', 'write'],
    bindings: [testCompanyBinding],
    execution: 'standalone',
  });
  const f = await fixture(new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]));
  const input = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const plain = await agent(f, false);
  expect(
    (
      await plain.refused('install_extension', {
        install: { ...input, planDigest: 'a'.repeat(64), idempotencyKey: randomUUID() },
      })
    ).code,
  ).toBe('trust_required');
  await plain.client.close();
  const a = await agent(f);
  const listed = await a.call<{ catalog: { manifest: { universalId: string } }[] }>(
    'list_extensions',
    { catalog: true },
  );
  expect(listed.catalog.map((release) => release.manifest.universalId)).toContain(
    manifest.universalId,
  );
  const { planDigest } = await a.call<{ planDigest: string }>('preview_extension', input);
  const { id } = await a.call<{ id: string }>('install_extension', {
    install: { ...input, planDigest, idempotencyKey: randomUUID() },
  });
  const [row] = await db.owner<{ by: { type: string; id: string; via: string } }[]>`
    select created_by as by from extension_installations where id=${id}`;
  expect(row?.by).toMatchObject({ type: 'user', id: f.admin.userId, via: 'Claude' });
  expect(await a.call('change_extension', { id, state: 'disabled' })).toMatchObject({
    state: 'disabled',
  });
  expect(await a.call('change_extension', { id, state: 'enabled' })).toMatchObject({ id });
  expect(await a.refused('change_extension', { id, state: 'removed' })).toMatchObject({
    code: 'person_required',
    details: { reason: 'permanent_deletion', decides: 'A workspace Admin' },
  });
  await a.client.close();
});

it('installs Resend Inbox at the address its Admin confirmed', async () => {
  const manifest = resendInboxManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
  });
  const f = await fixture(new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]));
  const plain = await agent(f, false);
  expect((await plain.refused('check_inbox_address', { name: 'dana-clinic' })).code).toBe(
    'trust_required',
  );
  await plain.client.close();
  const a = await agent(f);
  const { address, available } = await a.call<InboxAddressCheck>('check_inbox_address', {
    name: 'dana-clinic',
  });
  expect(available).toBe(true);
  const input = {
    registrationId: manifest.universalId,
    version: manifest.version,
    settings: { createPeople: 'never', address },
  };
  const { planDigest } = await a.call<{ planDigest: string }>('preview_extension', input);
  const { id } = await a.call<{ id: string }>('install_extension', {
    install: { ...input, planDigest, idempotencyKey: randomUUID() },
  });
  expect(await a.call('get_extension', { id })).toMatchObject({ settings: { address } });

  // Resend refused it: the agents choose another with their person, over MCP and REST.
  const refuse = () =>
    db.owner`update extension_installations set state='setup_failed',last_error='address_taken' where id=${id}`;
  const update = async (name: string) => {
    const [row] = await db.owner<{ settings_revision: number }[]>`
      select settings_revision from extension_installations where id=${id}`;
    const settings = { createPeople: 'never', address: `${name}@inbox.example.com` };
    return { expectedRevision: row?.settings_revision, settings };
  };
  await refuse();
  const untrusted = await agent(f, false);
  const second = await update('dana-clinic-two');
  expect((await untrusted.refused('change_extension', { id, update: second })).code).toBe(
    'trust_required',
  );
  await untrusted.client.close();
  // Connecting the same app again set its trust, so turn it back on.
  const trusted = await agent(f);
  expect(await trusted.call('change_extension', { id, update: second })).toMatchObject({
    settings: second.settings,
    lastError: null,
  });
  await refuse();
  const { token } = await cliAccess(f, true);
  const headers = {
    authorization: `Bearer ${token}`,
    'x-retainer-workspace': f.workspace.id,
    'content-type': 'application/json',
  };
  const third = await update('dana-clinic-three');
  const patched = await f.app.api.request(`${ORIGIN}/v1/extensions/${id}/settings`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(third),
  });
  expect(patched.status).toBe(200);
  expect(await patched.json()).toMatchObject({ settings: third.settings });

  // The person's checks count together, whichever connection makes them.
  await db.owner`update resend_inbox_address_checks set count=30,
    window_start=date_trunc('minute',now())+interval '1 hour' where workspace_id=${f.workspace.id}`;
  const path = `${ORIGIN}/v1/extensions/resend-inbox/address?name=acme`;
  expect((await f.app.api.request(path, { headers })).status).toBe(429);
  const signedIn = { cookie: f.admin.cookie, 'x-retainer-workspace': f.workspace.id };
  expect((await f.app.api.request(path, { headers: signedIn })).status).toBe(429);
  expect((await trusted.refused('check_inbox_address', { name: 'acme' })).code).toBe(
    'rate_limited',
  );
  expect(
    await db.owner`select actor_id from resend_inbox_address_checks where workspace_id=${f.workspace.id}`,
  ).toEqual([{ actor_id: f.admin.userId }]);
  await trusted.client.close();
  await a.client.close();
});

it('gives a trusted CLI login the same extension decisions over REST', async () => {
  const manifest = extensionFixture({
    scopes: ['read', 'write'],
    bindings: [testCompanyBinding],
    execution: 'standalone',
  });
  const f = await fixture(new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]));
  const { token } = await cliAccess(f, true);
  const post = async (path: string, body: unknown = {}) => {
    const response = await f.app.api.request(`${ORIGIN}/v1/extensions${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-retainer-workspace': f.workspace.id,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const input = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const preview = await post('/preview', input);
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const installed = await post('', { ...input, planDigest: preview.body.planDigest });
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const disabled = await post(`/${installed.body.id}/disable`);
  expect(disabled, JSON.stringify(disabled)).toMatchObject({
    status: 200,
    body: { state: 'disabled' },
  });
  const enabled = await post(`/${installed.body.id}/enable`);
  expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
});

it('decides a value waiting for review, as the person', async () => {
  const f = await fixture();
  const a = await agent(f);
  const claim = async (title: string) =>
    a.call<{ values?: unknown; pendingReview?: { assertionId: string }[] }>('upsert_record', {
      object: 'task',
      id: f.record,
      values: { title },
    });
  await claim('Agent wording');
  const [pending] = await db.owner<{ id: string }[]>`select id from field_assertions
    where record_id=${f.record} and status='pending_review'`;
  const assertion = pending?.id as string;
  expect(assertion).toBeTruthy();
  const plain = await agent(f, false);
  expect(
    (await plain.refused('decide_review', { kind: 'value', id: assertion, decision: 'accept' }))
      .code,
  ).toBe('trust_required');
  await plain.client.close();
  const trusted = await agent(f);
  await trusted.call('decide_review', { kind: 'value', id: assertion, decision: 'accept' });
  const [record] = await db.owner<{ status: string; by: { type: string; via?: string } }[]>`
    select status,reviewed_by as by from field_assertions where id=${assertion}`;
  expect(record).toMatchObject({ status: 'superseded', by: { type: 'user', via: 'Claude' } });
  await trusted.client.close();
});

it('says whether the connection can act for its person', async () => {
  const f = await fixture();
  for (const trust of [true, false]) {
    const a = await agent(f, trust);
    const { canActForYourPerson } = await a.call<SchemaDescription>('describe_schema', {});
    expect(canActForYourPerson).toEqual(
      trust ? { allowed: true, role: 'admin' } : { allowed: false },
    );
    await a.client.close();
  }
});

it('lets a trusted CLI login rename a workspace and revoke a key, and never create one', async () => {
  const f = await fixture();
  const request = (token: string, method: string, path: string, body?: unknown) =>
    f.app.accounts.request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const error = async (response: Response) => ((await response.json()) as Answer).error;
  const path = `/account/workspaces/${f.workspace.id}`;
  await db.owner`insert into organization_members(organization_id,user_id,role)
    values(${f.org.id},${f.admin.userId},'owner') on conflict (organization_id,user_id) do update set role='owner'`;
  const plain = await cliAccess(f);
  expect((await error(await request(plain.token, 'PATCH', path, { name: 'No' }))).code).toBe(
    'elevation_required',
  );
  const { token } = await cliAccess(f, true);
  expect((await request(token, 'PATCH', path, { name: 'Renamed' })).status).toBe(200);
  const account = (await (await request(token, 'GET', '/account')).json()) as {
    canActForYou: boolean;
  };
  expect(account.canActForYou).toBe(true);
  expect(
    await error(await request(token, 'POST', `${path}/keys`, { name: 'Key', access: 'read' })),
  ).toMatchObject({
    code: 'person_required',
    details: { reason: 'access_outlives_agent', url: expect.stringContaining('/app/cli/approve/') },
  });
  expect(await error(await request(token, 'DELETE', path, { name: 'Renamed' }))).toMatchObject({
    code: 'person_required',
    details: { reason: 'permanent_deletion' },
  });
  // Someone else's role still takes a window: that is not on the trusted list.
  expect(
    (
      await error(
        await request(token, 'PUT', `${path}/members/${f.named.userId}`, { role: 'viewer' }),
      )
    ).code,
  ).toBe('elevation_required');
});
