import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it } from 'vitest';
import { type Caller, oauthActorId } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import {
  createPage,
  createPageLink,
  getPageLink,
  type PagesHost,
  publishPage,
  unpublishPage,
} from '../../src/pages/service.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { type AccountsTestApp, startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import { CLAUDE_CLIENT_ID, connect, fetchClientMetadata } from '../helpers/oauth.js';

// Agent trust on Pages (docs/specs/pages.md §9): what a connected app may make public.

const db = useTestDatabase();
let app: AccountsTestApp;
let host: PagesHost;

beforeAll(() => {
  app = startAccountsApp(db, { fetchClientMetadata });
  host = { sql: db.connect({ role: RUNTIME_ROLE, max: 4 }), origin: 'https://pages.test' };
});

async function connected(trust: boolean) {
  const organization = (await createOrganization(db.owner, { name: 'Trust Co' })).id;
  const { id: workspace } = await createWorkspace(db.owner, {
    name: 'Trust',
    slug: `trust-${randomUUID().slice(0, 8)}`,
    template: 'starter',
    organization,
  });
  const email = `${randomUUID().slice(0, 8)}@trust.test`;
  const { cookie, userId } = await app.signIn({ email, name: 'Ariel' });
  await setOrganizationMember(db.owner, { organization, email, role: 'member' });
  await setWorkspaceMember(db.owner, { workspace, email, role: 'editor' });
  const reconnect = (on: boolean) =>
    connect(app.accounts, { cookie, workspaceId: workspace, trust: on });
  await reconnect(trust);
  const caller: Caller = {
    workspaceId: workspace,
    actor: { type: 'agent', id: oauthActorId(CLAUDE_CLIENT_ID, userId), name: 'Claude' },
    scopes: ['read', 'write'],
    connectedBy: userId,
    person: {
      id: userId,
      name: 'Ariel',
      check: { kind: 'oauth', subject: userId, workspace, client: CLAUDE_CLIENT_ID },
    },
  };
  const { id } = await createPage(host, caller, { title: 'Intake', html: '<p>Hi' });
  return { caller, userId, page: id, reconnect };
}
const refused = { status: 403, code: 'trust_required' };

it('lets a trusted agent publish and share, recorded as its person', async () => {
  const { caller, userId, page, reconnect } = await connected(true);
  const person = { type: 'user', id: userId, name: 'Ariel', via: 'Claude' };
  const done = await publishPage(host, caller, page, 1);
  expect(done.versions[0]?.publishedBy).toEqual(person);
  // Drafting is an ordinary write, so it stays the agent's own.
  expect(done.createdBy).toMatchObject({ type: 'agent', name: 'Claude' });
  const link = await createPageLink(host, caller, page, { version: 1 }, 'share');
  expect(link.createdBy).toEqual(person);
  expect((await getPageLink(host, caller, link.id, { reveal: true })).url).toBe(link.url);

  // Trust is read each time: once it is off, a replay reveals no address either.
  await reconnect(false);
  await expect(createPageLink(host, caller, page, { version: 1 }, 'share')).rejects.toMatchObject(
    refused,
  );
  await expect(getPageLink(host, caller, link.id, { reveal: true })).rejects.toMatchObject(refused);
  await unpublishPage(host, caller, page);
  await expect(publishPage(host, caller, page, 1)).rejects.toMatchObject(refused);
});

it('lets an untrusted agent draft and nothing public', async () => {
  const { caller, page } = await connected(false);
  await expect(publishPage(host, caller, page, 1)).rejects.toMatchObject(refused);
  const [row] = await db.owner`select published, version from pages where id = ${page}`;
  expect(row).toEqual({ published: false, version: null });
});
