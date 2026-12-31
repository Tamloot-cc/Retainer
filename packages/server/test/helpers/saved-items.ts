import { randomBytes, randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { RetainerClient } from '@retainer/sdk';
import { expect } from 'vitest';
import { FeatureBuilds } from '../../src/builds/service.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import type { ExtensionCatalog } from '../../src/extensions/catalog.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from './accounts.js';
import { RUNTIME_SECRET } from './agent.js';
import type { useTestDatabase } from './db.js';
import { CODEX_CLIENT_ID, connect, fetchClientMetadata } from './oauth.js';

async function createFixture(
  db: ReturnType<typeof useTestDatabase>,
  extensionCatalog?: ExtensionCatalog,
  mail = false,
) {
  const sql = db.connect({ role: RUNTIME_ROLE, max: 8 });
  const app = startAccountsApp(db, {
    mail,
    ...(extensionCatalog && { extensionCatalog }),
    fetchClientMetadata,
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url },
  });
  const org = await createOrganization(db.owner, { name: 'Workspace changes' });
  const workspace = await createWorkspace(db.owner, {
    name: 'Workspace changes',
    slug: `saved-item-${randomUUID().slice(0, 8)}`,
    organization: org.id,
    template: 'starter',
  });
  async function member(role: 'admin' | 'editor', name: string) {
    const profile = { name, email: `${randomUUID()}@example.test`, sub: randomUUID() };
    const person = await app.signIn(profile);
    await setOrganizationMember(db.owner, {
      organization: org.id,
      email: profile.email,
      role: 'member',
    });
    await setWorkspaceMember(db.owner, { workspace: workspace.id, email: profile.email, role });
    return { ...person, profile };
  }
  const admin = await member('admin', 'Author');
  const named = await member('editor', 'Named Member');
  function browser(
    path: string,
    body?: unknown,
    cookie = admin.cookie,
    key?: string,
    workspaceId = workspace.id,
  ) {
    const headers = new Headers({
      cookie,
      origin: ORIGIN,
      'x-retainer-workspace': workspaceId,
      'x-retainer-client': 'web',
    });
    if (key) headers.set('idempotency-key', key);
    if (body !== undefined) headers.set('content-type', 'application/json');
    return app.api.request(`${ORIGIN}${path}`, {
      headers,
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
  }
  const record = (
    await json<{ record: { id: string } }>(
      browser('/v1/objects/task/records', {
        values: { title: 'Exact focus' },
      }),
      201,
    )
  ).record.id;
  return {
    app,
    sql,
    workspace,
    org,
    admin,
    named,
    browser,
    record,
  };
}

async function json<T>(response: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await response;
  const body = await res.text();
  expect(res.status, body).toBe(status);
  return JSON.parse(body) as T;
}

export type Fixture = Awaited<ReturnType<typeof createFixture>>;

export function authoringHelpers(db: ReturnType<typeof useTestDatabase>) {
  const fixture = (extensionCatalog?: ExtensionCatalog, mail = false) =>
    createFixture(db, extensionCatalog, mail);
  async function cliAccess(f: Fixture, trust = false, cookie = f.admin.cookie) {
    const { access_token: token } = await connect(f.app.accounts, {
      cookie,
      trust,
      clientId: 'retainer-cli',
      redirectUri: 'http://127.0.0.1:58374/callback',
      scope: 'read offline_access',
      resource: `${ORIGIN}/cli`,
      state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
    });
    const headers = { authorization: `Bearer ${token}`, 'x-retainer-workspace': f.workspace.id };
    const request = (path: string, body?: unknown) =>
      f.app.api.request(`${ORIGIN}${path}`, {
        headers: { ...headers, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      });
    const client = new RetainerClient({
      baseUrl: ORIGIN,
      accessToken: token,
      workspace: f.workspace.id,
      fetch: (input, init) => Promise.resolve(f.app.api.request(input.toString(), init)),
    });
    const elevate = async (unattended = false) => {
      const { id } = await json<{ id: string }>(
        f.app.accounts.request(`${ORIGIN}/account/cli/approvals`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            workspaceIds: [f.workspace.id],
            ...(unattended && { unattended: true, reason: 'Test automation publication' }),
          }),
        }),
        201,
      );
      if (unattended) {
        await db.owner.begin(async (tx) => {
          await tx`update cli_approvals set status='approved',decided_at=now(),decided_by=${f.admin.userId},expires_at=now()+interval '2 hours' where id=${id}`;
          await tx`insert into cli_windows(approval_id,recipient,origin) select ${id},email,${ORIGIN} from users where id=${f.admin.userId}`;
        });
        return id;
      }
      await json(
        f.app.account(`/account/cli/approvals/${id}/decide`, {
          method: 'POST',
          cookie: f.admin.cookie,
          body: { allow: true },
        }),
      );
      return id;
    };
    const remoteDecision = (id: string) =>
      f.app.accounts.request(`${ORIGIN}/account/cli/remote-links`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          screen: { screen: 'automation decide', target: id },
          reason: 'Review the automation',
        }),
      });
    return { request, client, elevate, remoteDecision, token };
  }

  async function oauth(
    f: Fixture,
    cookie = f.admin.cookie,
    otherApp = false,
    scope = 'read write',
    trust = false,
  ) {
    const { access_token: token } = await connect(f.app.accounts, {
      cookie,
      workspaceId: f.workspace.id,
      scope,
      trust,
      ...(otherApp ? { clientId: CODEX_CLIENT_ID, redirectUri: 'http://127.0.0.1/callback' } : {}),
    });
    const client = new Client({ name: 'jobs-authoring', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        fetch: (url, init) => Promise.resolve(f.app.api.request(url.toString(), init)),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    return { token, client };
  }

  return { fixture, oauth, cliAccess };
}
