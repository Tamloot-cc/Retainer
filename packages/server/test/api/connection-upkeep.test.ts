import { randomBytes, randomUUID } from 'node:crypto';
import { RECORDER_CLIENT_ID } from '@retainer/shared';
import { beforeAll, expect, it } from 'vitest';
import { removeEndedConnections } from '../../src/accounts/logins.js';
import { CONTROL_ROLE } from '../../src/config.js';
import { CLI_CLIENT_ID } from '../../src/db/cli.js';
import type { Sql } from '../../src/db/client.js';
import { createOrganization, setOrganizationMember } from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { type AccountsTestApp, ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import {
  authorize,
  CLAUDE_CLIENT_ID,
  connect,
  consent,
  exchange,
  fetchClientMetadata,
  token,
} from '../helpers/oauth.js';

const db = useTestDatabase();
let app: AccountsTestApp;
let control: Sql;
beforeAll(() => {
  app = startAccountsApp(db, { fetchClientMetadata });
  control = db.connect({ role: CONTROL_ROLE });
});

const recorder = {
  clientId: RECORDER_CLIENT_ID,
  redirectUri: 'http://127.0.0.1:42451/callback',
  resource: `${ORIGIN}/recorder`,
  scope: 'recorder offline_access',
  recorderSchedule: true as const,
};
const cli = () => ({
  clientId: CLI_CLIENT_ID,
  redirectUri: 'http://127.0.0.1:42452/callback',
  resource: `${ORIGIN}/cli`,
  scope: 'read offline_access',
  state: `${randomBytes(32).toString('base64url')}.${Buffer.from('Test Mac').toString('base64url')}`,
});

type Listed = {
  id: string;
  app: { name: string };
  workspace: { name: string } | null;
  deviceName?: string;
  lastUsedAt: string | null;
};

async function setup() {
  const email = `${randomUUID()}@example.test`;
  const person = await app.signIn({ sub: randomUUID(), email, name: 'Dana' });
  const organization = await createOrganization(db.owner, { name: 'Acme' });
  await setOrganizationMember(db.owner, { organization: organization.id, email, role: 'owner' });
  const workspace = async (name: string) =>
    (
      await createWorkspace(db.owner, {
        organization: organization.id,
        name,
        slug: `w-${randomUUID()}`,
        template: 'starter',
      })
    ).id;
  return {
    ...person,
    sales: await workspace('Sales'),
    support: await workspace('Support'),
    list: async () => {
      const res = await app.account('/account/connections', { cookie: person.cookie });
      return ((await res.json()) as { connections: Listed[] }).connections;
    },
  };
}

const refresh = (clientId: string, resource: string, refreshToken = '') =>
  token(app.accounts, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    resource,
  });

it('a new Companion sign-in replaces the one from the same device, in any workspace', async () => {
  const t = await setup();
  const laptop = { id: randomUUID(), name: 'Laptop' };
  const old = await connect(app.accounts, {
    ...recorder,
    cookie: t.cookie,
    workspaceId: t.sales,
    device: laptop,
  });
  await connect(app.accounts, {
    ...recorder,
    cookie: t.cookie,
    workspaceId: t.sales,
    device: { id: randomUUID(), name: 'Desktop' },
  });
  await connect(app.accounts, { ...recorder, cookie: t.cookie, workspaceId: t.sales });
  await connect(app.accounts, {
    ...recorder,
    cookie: t.cookie,
    workspaceId: t.support,
    device: laptop,
  });

  const listed = await t.list();
  expect(listed.map((c) => `${c.deviceName}: ${c.workspace?.name}`).sort()).toEqual([
    'Desktop: Sales',
    'Laptop: Support',
    'undefined: Sales',
  ]);
  expect(listed.every((c) => c.lastUsedAt !== null)).toBe(true);
  expect((await refresh(RECORDER_CLIENT_ID, recorder.resource, old.refresh_token)).ok).toBe(false);
});

it("another person's sign-in on the same device replaces nothing", async () => {
  const [a, b] = [await setup(), await setup()];
  const device = { id: randomUUID(), name: 'Shared Mac' };
  await connect(app.accounts, { ...recorder, cookie: a.cookie, workspaceId: a.sales, device });
  await connect(app.accounts, { ...recorder, cookie: b.cookie, workspaceId: b.sales, device });
  expect(await a.list()).toHaveLength(1);
  expect(await b.list()).toHaveLength(1);
});

it('two sign-ins from one device at the same moment leave exactly one', async () => {
  const t = await setup();
  const device = { id: randomUUID(), name: 'Laptop' };
  for (const [input, workspaceId] of [
    [() => recorder, t.sales],
    [cli, undefined],
  ] as const) {
    const flows = await Promise.all(
      [1, 2].map(() => authorize(app.accounts, { ...input(), cookie: t.cookie, device })),
    );
    const answers = await Promise.all(
      flows.map((flow) =>
        consent(app.accounts, flow, { cookie: t.cookie, ...(workspaceId ? { workspaceId } : {}) }),
      ),
    );
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    const exchanged = await Promise.all(
      flows.map((flow, i) =>
        exchange(app.accounts, flow, answers[i] as Response, input().resource),
      ),
    );
    expect(exchanged.some((r) => r.ok)).toBe(true);
  }
  // One Companion and one CLI login.
  expect(await t.list()).toHaveLength(2);
});

it('a new CLI login replaces the one from the same installation only', async () => {
  const t = await setup();
  const device = { id: randomUUID() };
  const old = await connect(app.accounts, { ...cli(), cookie: t.cookie, device });
  await connect(app.accounts, { ...cli(), cookie: t.cookie, device: { id: randomUUID() } });
  await connect(app.accounts, { ...cli(), cookie: t.cookie, device });
  expect(await t.list()).toHaveLength(2);
  expect((await refresh(CLI_CLIENT_ID, `${ORIGIN}/cli`, old.refresh_token)).ok).toBe(false);
});

it('refuses a device ID that is not one', async () => {
  const t = await setup();
  await expect(
    authorize(app.accounts, { ...recorder, cookie: t.cookie, device: { id: 'laptop' } }),
  ).rejects.toThrow('400');
});

it('a reused refresh token ends its own connection, not the others of that app', async () => {
  const t = await setup();
  const input = { ...recorder, cookie: t.cookie, workspaceId: t.sales };
  const lost = await connect(app.accounts, input);
  const other = await connect(app.accounts, input);
  const again = () => refresh(RECORDER_CLIENT_ID, recorder.resource, lost.refresh_token);
  expect((await again()).status).toBe(200);
  // Within the grace period the lost answer is repeated, and nothing ends.
  expect((await again()).status).toBe(200);
  await db.owner`update oauth_refresh_tokens set rotated_at = now() - interval '1 hour',
    rotation_replay_expires_at = now() - interval '1 hour' where revoked is not null`;
  expect((await again()).status).toBe(400);
  expect((await refresh(RECORDER_CLIENT_ID, recorder.resource, other.refresh_token)).status).toBe(
    200,
  );
  // The reused one has nothing left to refresh with.
  expect((await t.list()).filter((c) => c.lastUsedAt === null)).toHaveLength(1);
});

it('a disconnected app that keeps trying does not sign out the others', async () => {
  const t = await setup();
  const input = { cookie: t.cookie, scope: 'read write offline_access' };
  const sales = await connect(app.accounts, { ...input, workspaceId: t.sales });
  const support = await connect(app.accounts, { ...input, workspaceId: t.support });
  const ended = (await t.list()).find((c) => c.workspace?.name === 'Sales');
  await app.account(`/account/connections/${ended?.id}`, { cookie: t.cookie, method: 'DELETE' });
  expect((await refresh(CLAUDE_CLIENT_ID, `${ORIGIN}/mcp`, sales.refresh_token)).ok).toBe(false);
  expect((await refresh(CLAUDE_CLIENT_ID, `${ORIGIN}/mcp`, support.refresh_token)).status).toBe(
    200,
  );
});

it('removes only connections that can no longer refresh', async () => {
  const t = await setup();
  const input = { cookie: t.cookie, workspaceId: t.sales };
  await connect(app.accounts, { ...recorder, ...input });
  await connect(app.accounts, { ...cli(), cookie: t.cookie });
  await connect(app.accounts, { ...input, scope: 'read offline_access' });
  // Never asked to stay connected, so it has no refresh token to lose.
  await connect(app.accounts, { cookie: t.cookie, workspaceId: t.support, scope: 'read' });
  const age = () =>
    db.owner.begin(async (tx) => {
      await tx`update oauth_consents set updated_at = now() - interval '40 days'`;
      await tx`update cli_logins set created_at = now() - interval '40 days' where user_id = ${t.userId}`;
    });
  await age();
  await removeEndedConnections(control);
  expect(await t.list()).toHaveLength(4);

  await db.owner`update oauth_refresh_tokens set expires_at = now() - interval '1 minute'
    where user_id = ${t.userId}`;
  // Signed in moments ago: its code may not be exchanged yet.
  await db.owner`update oauth_consents set updated_at = now() where client_id = ${CLAUDE_CLIENT_ID}
    and user_id = ${t.userId}`;
  await removeEndedConnections(control);
  expect((await t.list()).map((c) => c.app.name)).toEqual(['Claude', 'Claude']);

  await age();
  await removeEndedConnections(control);
  expect(await t.list()).toHaveLength(1);
  expect(
    await db.owner`select 1 from oauth_grant_references g where g.kind = 'recorder'
    and not exists (select 1 from oauth_consents c where c.reference_id = g.id)`,
  ).toHaveLength(0);
  expect(
    await db.owner`select 1 from oauth_refresh_tokens where user_id = ${t.userId}`,
  ).toHaveLength(0);
});

it('keeps the old sign-in until the new one has its tokens', async () => {
  const t = await setup();
  const input = {
    ...recorder,
    cookie: t.cookie,
    workspaceId: t.sales,
    device: { id: randomUUID(), name: 'Laptop' },
  };
  const old = await connect(app.accounts, input);
  const flow = await authorize(app.accounts, input);
  const allowed = await consent(app.accounts, flow, input);
  const kept = await refresh(RECORDER_CLIENT_ID, recorder.resource, old.refresh_token);
  expect(kept.status).toBe(200);
  expect((await exchange(app.accounts, flow, allowed, recorder.resource)).status).toBe(200);
  const { refresh_token } = (await kept.json()) as { refresh_token: string };
  expect((await refresh(RECORDER_CLIENT_ID, recorder.resource, refresh_token)).ok).toBe(false);
  expect(await t.list()).toHaveLength(1);
});

it('revoking a token that was just renewed ends that connection only', async () => {
  const t = await setup();
  const input = { ...recorder, cookie: t.cookie, workspaceId: t.sales };
  const mine = await connect(app.accounts, input);
  const other = await connect(app.accounts, input);
  await refresh(RECORDER_CLIENT_ID, recorder.resource, mine.refresh_token);
  await token(
    app.accounts,
    {
      token: mine.refresh_token ?? '',
      token_type_hint: 'refresh_token',
      client_id: RECORDER_CLIENT_ID,
    },
    'revoke',
  );
  expect((await t.list()).filter((c) => c.lastUsedAt === null)).toHaveLength(1);
  expect((await refresh(RECORDER_CLIENT_ID, recorder.resource, other.refresh_token)).status).toBe(
    200,
  );
});

it('keeps connections caught in the middle of renewing', async () => {
  const t = await setup();
  await connect(app.accounts, { ...recorder, cookie: t.cookie, workspaceId: t.sales });
  await connect(app.accounts, { ...cli(), cookie: t.cookie });
  await db.owner`update oauth_consents set updated_at = now() - interval '40 days'`;
  await db.owner`update cli_logins set created_at = now() - interval '40 days'`;
  await db.owner`update oauth_refresh_tokens set revoked = now() where user_id = ${t.userId}`;
  await removeEndedConnections(control);
  expect(await t.list()).toHaveLength(2);
});

it('two installs of an app in one workspace do not sign each other out', async () => {
  const t = await setup();
  const input = {
    cookie: t.cookie,
    workspaceId: t.sales,
    scope: 'read write offline_access',
  };
  const lost = await connect(app.accounts, input);
  const other = await connect(app.accounts, input);
  const again = (refreshToken?: string) => refresh(CLAUDE_CLIENT_ID, `${ORIGIN}/mcp`, refreshToken);
  const renewed = (await (await again(lost.refresh_token)).json()) as { refresh_token: string };
  await db.owner`update oauth_refresh_tokens set rotation_replay_expires_at = now() - interval '1 hour'
    where revoked is not null`;
  expect((await again(lost.refresh_token)).status).toBe(400);
  // Whoever renewed with the reused token is out too; the other install is not.
  expect((await again(renewed.refresh_token)).status).toBe(400);
  expect((await again(other.refresh_token)).status).toBe(200);
});
