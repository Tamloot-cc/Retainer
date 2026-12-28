import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it } from 'vitest';
import { type Caller, oauthActorId } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import {
  createPage,
  type PagesHost,
  publishPage,
  sharePage,
  unpublishPage,
  updatePage,
  usePageVersion,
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

// Pages never wait for a person (docs/specs/pages-agent-first.md §2): trust changes nothing here.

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
  await connect(app.accounts, { cookie, workspaceId: workspace, trust });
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
  return { caller, page: id };
}

it.each([true, false])(
  'lets a connected agent publish and share, trusted or not (%s)',
  async (trust) => {
    const { caller, page } = await connected(trust);
    const agent = { type: 'agent', name: 'Claude' };
    const link = await sharePage(host, caller, page, {});
    expect(link).toMatchObject({ status: 'active', createdBy: agent });
    const edited = await updatePage(host, caller, page, {
      revision: 1,
      title: 'Two',
      publish: true,
    });
    expect(edited).toMatchObject({ state: 'published', version: 2, unpublishedChanges: false });
    expect((await usePageVersion(host, caller, page, 1)).version).toBe(1);
    expect((await unpublishPage(host, caller, page)).versions[0]?.publishedBy).toMatchObject(agent);
    expect((await publishPage(host, caller, page, 2)).state).toBe('published');
    expect((await sharePage(host, caller, page, {})).url).toBe(link.url);
  },
);
