import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinnedMcpAddress } from '@retainer/shared';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { createApiKey } from '../../src/auth/keys.js';
import { runMigrations } from '../../src/db/migrate.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { expectOtherCredentialDenied } from '../helpers/cli-routes.js';
import { createTestDatabase, retryingDeadlocks } from '../helpers/db.js';
import { extensionFixture, testCompanyBinding } from '../helpers/extensions.js';
import {
  authorize,
  connect,
  consent,
  fetchClientMetadata,
  mcpCall,
  type Tokens,
  token,
} from '../helpers/oauth.js';

const oauthBase = `${ORIGIN}/account/auth/oauth2`;

it('keeps pre-CLI grants, API keys and workspace data live across migration', async () => {
  const db = await createTestDatabase('template0');
  const folder = await mkdtemp(join(tmpdir(), 'retainer-before-cli-'));
  try {
    await cp(fileURLToPath(new URL('../../drizzle', import.meta.url)), folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: { idx: number }[];
    };
    journal.entries = journal.entries.filter(({ idx }) => idx <= 140);
    await writeFile(journalPath, JSON.stringify(journal));
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent'])
      await db.owner.unsafe(`create extension ${extension}`);
    // Isolate the adapter because it changes postgres.js's JSON and date parsers.
    await retryingDeadlocks(() => migrate(drizzle(db.connect()), { migrationsFolder: folder }));

    // Current setup code needs these columns to create the legacy fixture.
    // Remove them again before applying the real migration history.
    await db.owner`alter table record_changes add column writer_job_id uuid`;
    await db.owner`alter table users add column ui_language text`;
    await db.owner`alter table workspaces add column workspace_bindings jsonb`;
    await db.owner`grant update (workspace_bindings) on workspaces to retainer_app`;
    await db.owner`alter table schema_changes
      add column workspace_bindings jsonb, add column workspace_bindings_review jsonb, add column issues jsonb`;
    await db.owner`alter table object_types add column summary_field_ids uuid[] default '{}' not null, add column calendar jsonb`;
    // The current record writer also looks up Jobs triggers. The pre-CLI
    // database has none. Expose empty read-only relations while seeding it.
    await db.owner`create view job_plans as select null::uuid as workspace_id, null::uuid as id,
      null::uuid as active_version_id, null::text as status, null::text as kind where false`;
    await db.owner`create view job_plan_versions as select null::uuid as workspace_id,
      null::uuid as plan_id, null::uuid as id, null::timestamptz as approved_at,
      null::timestamptz as withdrawn_at, null::text as name, null::jsonb as definition where false`;
    await db.owner`create view job_triggers as select null::uuid as workspace_id,
      null::uuid as plan_id, null::uuid as id, null::text as key_mode, null::jsonb as source_spec,
      null::text as status, null::text as source_kind where false`;
    // It also looks up, and locks, the watches of assignments on the records it changes.
    await db.owner`create table jobs (workspace_id uuid, id uuid, plan_id uuid, ended_at timestamptz)`;
    await db.owner`create table job_watches (workspace_id uuid, id uuid, job_id uuid,
      record_id uuid, condition jsonb, reason text, cancelled_at timestamptz, fired_at timestamptz)`;
    await db.owner`grant select, update on jobs, job_watches to retainer_app`;
    await db.owner`grant select on job_plans, job_plan_versions, job_triggers to retainer_app`;
    // Applying a template asks whether the workspace has members.
    await db.owner`create function retainer_workspace_members() returns table(user_id uuid)
      language sql stable as 'select null::uuid where false'`;

    // Connecting an app clears an earlier trust choice for it.
    await db.owner`create table agent_trust (workspace_id uuid, user_id uuid, client_id text)`;
    await db.owner`grant select, insert, delete on agent_trust to retainer_control`;

    const registration = startAccountsApp(db);
    const redirectUri = 'https://legacy.example/callback';
    const registered = await registration.accounts.request(`${oauthBase}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Legacy installation',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: 'read write offline_access',
        resources: [`${ORIGIN}/v1`],
      }),
    });
    expect(registered.status).toBe(201);
    const { client_id: installationClient } = (await registered.json()) as { client_id: string };
    const manifest = extensionFixture({
      execution: 'standalone',
      scopes: ['read', 'write'],
      bindings: [testCompanyBinding],
      oauthClientId: installationClient,
    });
    const makeApp = () =>
      startAccountsApp(db, {
        fetchClientMetadata,
        extensionCatalog: new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]),
      });
    let app = makeApp();
    const person = await app.signIn();
    const created = await app.account('/account/workspaces', {
      cookie: person.cookie,
      method: 'POST',
      body: { name: 'Before CLI', template: 'sales' },
    });
    expect(created.status).toBe(201);
    const workspace = (await created.json()) as { id: string };
    const release = new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]).get(
      manifest.universalId,
      manifest.version,
    );
    const [installation] = await db.owner<{ id: string; generation: number }[]>`
      insert into extension_installations (workspace_id,registration_id,version,release_digest,state,granted_actor,granted_scopes,created_by)
      values (${workspace.id},${manifest.universalId},${manifest.version},${release.digest},'active','integration','["read","write"]',${db.owner.json({ type: 'user', id: person.userId })})
      returning id,generation`;
    if (!installation) throw new Error('legacy installation missing');
    const legacyKey = await createApiKey(db.owner, {
      workspace: workspace.id,
      name: 'Legacy key',
      actor: { type: 'agent', id: 'legacy' },
      scopes: ['read', 'write'],
    });
    const keyHeaders = {
      authorization: `Bearer ${legacyKey.key}`,
      'content-type': 'application/json',
    };
    const record = await app.api.request(`${ORIGIN}/v1/objects/company/records`, {
      method: 'POST',
      headers: keyHeaders,
      body: JSON.stringify({ values: { name: 'Existing company' } }),
    });
    expect(record.status).toBe(201);
    const { id: recordId } = (await record.json()) as { id: string };

    const mcp = `${ORIGIN}/mcp`,
      pinned = pinnedMcpAddress(ORIGIN, workspace.id),
      rest = `${ORIGIN}/v1`;
    const baseGrant = await connect(app.accounts, {
      cookie: person.cookie,
      workspaceId: workspace.id,
      resource: mcp,
    });
    const pinnedGrant = await connect(app.accounts, {
      cookie: person.cookie,
      workspaceId: workspace.id,
      resource: pinned,
    });
    const authorizeInstallation = async () => {
      const flow = await authorize(app.accounts, {
        cookie: person.cookie,
        clientId: installationClient,
        redirectUri,
        resource: rest,
        scope: 'read offline_access',
      });
      const accepted = await consent(app.accounts, flow, {
        cookie: person.cookie,
        workspaceId: workspace.id,
        installationId: installation.id,
        expectedGeneration: installation.generation,
      });
      expect(accepted.status, await accepted.clone().text()).toBe(200);
      const { url } = (await accepted.json()) as { url: string };
      const exchanged = await token(app.accounts, {
        grant_type: 'authorization_code',
        code: new URL(url).searchParams.get('code') ?? '',
        client_id: installationClient,
        redirect_uri: redirectUri,
        code_verifier: flow.verifier,
        resource: rest,
      });
      expect(exchanged.status, await exchanged.clone().text()).toBe(200);
      return (await exchanged.json()) as Tokens;
    };
    const installationGrant = await authorizeInstallation();
    const before =
      await db.owner`select id, reference_id, client_id from oauth_consents order by id`;

    await db.owner`alter table record_changes drop column writer_job_id`;
    await db.owner`alter table users drop column ui_language`;
    await db.owner`alter table workspaces drop column workspace_bindings`;
    await db.owner`alter table schema_changes
      drop column workspace_bindings, drop column workspace_bindings_review, drop column issues`;
    await db.owner`alter table object_types drop column summary_field_ids, drop column calendar`;
    await db.owner`drop table agent_trust`;
    await db.owner`drop function retainer_workspace_members()`;
    await db.owner`drop view job_triggers, job_plan_versions, job_plans`;
    await db.owner`drop table job_watches, jobs`;
    await retryingDeadlocks(() => runMigrations(db.url));
    app = makeApp();
    expect(await db.owner`select ui_language from users where id = ${person.userId}`).toEqual([
      { ui_language: null },
    ]);
    expect(
      await db.owner`select id, reference_id, client_id from oauth_consents order by id`,
    ).toEqual(before);
    const refresh = async (grant: Tokens, resource: string, clientId: string) => {
      const response = await token(app.accounts, {
        grant_type: 'refresh_token',
        refresh_token: grant.refresh_token ?? '',
        client_id: clientId,
        resource,
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json()) as Tokens;
    };
    for (const [resource, grant] of [
      [mcp, baseGrant],
      [pinned, pinnedGrant],
    ] as const) {
      const client = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
      const renewed = await refresh(grant, resource, client);
      await expectOtherCredentialDenied(app.accounts, app.api, renewed.access_token, workspace.id);
      for (const access of [grant.access_token, renewed.access_token]) {
        const response = await mcpCall(
          app.api,
          access,
          'tools/list',
          {},
          new URL(resource).pathname,
        );
        expect(response.status).toBe(200);
      }
    }
    const renewed = await refresh(installationGrant, rest, installationClient);
    await expectOtherCredentialDenied(app.accounts, app.api, renewed.access_token, workspace.id);
    await expectOtherCredentialDenied(app.accounts, app.api, legacyKey.key, workspace.id);
    const read = (headers: Record<string, string>) =>
      app.api.request(`${ORIGIN}/v1/records/${recordId}`, { headers });
    for (const access of [installationGrant.access_token, renewed.access_token])
      expect((await read({ authorization: `Bearer ${access}` })).status).toBe(200);
    expect(await (await read(keyHeaders)).json()).toMatchObject({
      id: recordId,
      fields: { name: 'Existing company' },
    });
  } finally {
    await db.drop();
    await rm(folder, { recursive: true, force: true });
  }
});
