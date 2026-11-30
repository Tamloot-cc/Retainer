import { randomUUID } from 'node:crypto';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { generateKeyPair } from 'jose';
import { expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { queueRun } from '../../src/routines/runs.js';
import { Routines } from '../../src/routines/service.js';
import { RoutineExecutor } from '../../src/worker/routines.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';

const db = useTestDatabase();

it('keeps the creator’s calendar through another admin’s approval and pauses a disconnected owner before execution', async () => {
  const accounts = startAccountsApp(db);
  const author = await accounts.signIn({ email: 'builder@example.test', name: 'Builder' });
  const approver = await accounts.signIn({ email: 'approver@example.test', name: 'Approver' });
  const organization = await createOrganization(db.owner, { name: 'Calendar routines' });
  await setOrganizationMember(db.owner, {
    organization: organization.id,
    email: 'approver@example.test',
    role: 'owner',
  });
  await setOrganizationMember(db.owner, {
    organization: organization.id,
    email: 'builder@example.test',
    role: 'member',
  });
  const workspace = await createWorkspace(db.owner, {
    name: 'Calendar routines',
    organization: organization.id,
    template: 'starter',
  });
  await setWorkspaceMember(db.owner, {
    workspace: workspace.id,
    email: 'builder@example.test',
    role: 'editor',
  });
  const creator: Caller = {
    workspaceId: workspace.id,
    userId: author.userId,
    actor: { type: 'user', id: author.userId, name: 'Builder' },
    scopes: ['read', 'write'],
  };
  const admin: Caller = {
    workspaceId: workspace.id,
    userId: approver.userId,
    actor: { type: 'user', id: approver.userId, name: 'Approver' },
    scopes: ['admin'],
  };
  const inputSchema = { type: 'object', additionalProperties: false } as const;
  const manifest = extensionFixture({
    name: 'google-calendar',
    universalId: GOOGLE_CALENDAR_REGISTRATION_ID,
    calendar: { qualify: 'participants' },
    connection: 'member',
    scopes: ['read', 'write'],
    functions: [
      {
        universalId: randomUUID(),
        name: 'connect',
        description: 'Connect a calendar.',
        handlerDigest: 'b'.repeat(64),
        trigger: { kind: 'connect' },
        timeoutSeconds: 120,
        inputSchema,
      },
      {
        universalId: randomUUID(),
        name: 'google_calendar_create_event',
        description: 'Send a meeting invitation.',
        handlerDigest: 'b'.repeat(64),
        trigger: {
          kind: 'tool',
          title: 'Send an invite',
          effect: 'send',
          connection: 'member',
          outputSchema: inputSchema,
        },
        timeoutSeconds: 120,
        inputSchema,
      },
    ],
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const config = { catalog: catalog.runtime, modelAvailable: false };
  const installation = randomUUID();
  const account = randomUUID();
  const connection = randomUUID();
  const release = catalog.list()[0];
  if (!release) throw new Error('missing release');
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,
    connection_health,granted_actor,granted_scopes,granted_uses,created_by)
    values (${installation},${workspace.id},${manifest.universalId},${manifest.version},${release.digest},'active',
      'ok','integration','["read","write"]','["calendar_participants"]',${db.owner.json(admin.actor)})`;
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values (${account},${workspace.id},${manifest.universalId},'google-calendar',${account},${account})`;
  await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
    values (${connection},${workspace.id},${installation},${db.owner.json(creator.actor)},${author.userId},'active',${account})`;
  const sql = db.connect({ role: RUNTIME_ROLE });
  const routines = new Routines(sql, config);
  const checked = await routines.validate(creator, {
    manifest: {
      when: { kind: 'schedule', cron: '0 9 * * *' },
      uses: { tools: ['google_calendar_create_event'], model: false },
    },
    code: 'export async function main({ retainer }: RoutineContext) { await retainer.tools.google_calendar_create_event({}); }',
  });
  if (!('sourceId' in checked) || !checked.sourceId || !checked.jobId)
    throw new Error(JSON.stringify(checked));
  await db.owner`update routine_runs set status='succeeded',finished_at=clock_timestamp(),
    output=jsonb_build_object('valid',true,'typesFingerprint',input->>'typesFingerprint') where id=${checked.jobId}`;
  const input = {
    sourceId: checked.sourceId,
    name: 'Daily invite',
    description: 'Send a daily invitation.',
    summary: 'Send a calendar invite.',
    report: { verdict: 'full' as const, gaps: [] },
  };
  await expect(
    routines.propose(admin, { ...input, accountOwner: author.userId }),
  ).rejects.toMatchObject({ code: 'account_owner_consent' });
  const proposal = await routines.propose(creator, input);
  await routines.approve(admin, proposal.routineId, proposal.versionId);
  expect((await routines.get(admin, proposal.routineId)).versions[0]).toMatchObject({
    accountOwner: { id: author.userId, name: 'Builder' },
    approvedBy: { id: approver.userId },
  });

  const run = await inWorkspace(sql, workspace.id, (tx) =>
    queueRun(tx, workspace.id, {
      mode: 'run',
      triggerKind: 'schedule',
      routineId: proposal.routineId,
      versionId: proposal.versionId,
      sourceId: checked.sourceId,
    }),
  );
  await db.owner`update extension_connections set state='disconnected' where id=${connection}`;
  const keys = await generateKeyPair('EdDSA');
  const executor = new RoutineExecutor({
    sql,
    discoverySql: db.connect({ role: 'retainer_executor' }),
    config,
    tokens: new RunTokens({
      issuer: 'https://retainer.test',
      keyId: 'calendar-routine',
      signingKey: keys.privateKey,
      verificationKey: keys.publicKey,
    }),
    driver: {
      invoke: () => {
        throw new Error('paused routine reached the driver');
      },
    },
    executable: {
      registrationId: randomUUID(),
      releaseDigest: 'a'.repeat(64),
      functionId: randomUUID(),
      driverTarget: 'test',
    } as never,
    apiOrigin: 'https://retainer.test',
    owner: 'test',
  });
  expect(await executor.claim(workspace.id, run)).toBeNull();
  expect(await routines.get(admin, proposal.routineId)).toMatchObject({
    status: 'needs_attention',
    pausedReason: 'account_owner_unavailable',
  });
});
