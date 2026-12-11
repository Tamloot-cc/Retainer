import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  LAST_CONTACT_REGISTRATION_ID,
  parseExtensionCatalog,
} from '../../src/extensions/catalog.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const actor = { type: 'user', id: 'admin' } as const;
const migration = readFileSync(
  new URL('../../drizzle/0181_remove_last_contact.sql', import.meta.url),
  'utf8',
);

async function install(workspaceId: string, registrationId: string) {
  const id = randomUUID();
  await db.owner`insert into extension_installations
    (id,workspace_id,registration_id,version,release_digest,state,granted_actor,granted_scopes,created_by,settings,bindings)
    values(${id},${workspaceId},${registrationId},'1.0.0',${'c'.repeat(64)},'active',
      'integration','["read","write"]',${db.owner.json(actor)},'{}','{}')`;
  await db.owner`insert into extension_contributions
    (workspace_id,installation_id,kind,universal_id,element_id,definition)
    values(${workspaceId},${id},'field',${randomUUID()},${randomUUID()},'{}')`;
  await db.owner`insert into extension_jobs
    (workspace_id,installation_id,generation,release_digest,function_id,input,input_hash,dedupe_key)
    values(${workspaceId},${id},0,${'c'.repeat(64)},${randomUUID()},'{}','h',${`job:${id}`})`;
  return id;
}

it('uninstalls Last Contact installations and leaves other extensions alone', async () => {
  const workspace = await createWorkspace(db.owner, { name: 'Last Contact', template: 'starter' });
  const removed = await install(workspace.id, LAST_CONTACT_REGISTRATION_ID);
  const kept = await install(workspace.id, randomUUID());
  await db.owner.begin(async (tx) => {
    await tx`create temp table extension_access_approvals (installation_id uuid) on commit drop`;
    for (const statement of migration.split('--> statement-breakpoint')) await tx.unsafe(statement);
  });
  const state = async (id: string) => {
    const [row] = await db.owner<{ state: string; bindings: unknown }[]>`
      select state,bindings from extension_installations where id=${id}`;
    const jobs = await db.owner<{ status: string }[]>`
      select status from extension_jobs where installation_id=${id}`;
    const [contributions] = await db.owner<{ count: number }[]>`
      select count(*)::int as count from extension_contributions where installation_id=${id}`;
    return { ...row, jobs: jobs.map((job) => job.status), contributions: contributions?.count };
  };
  expect(await state(removed)).toEqual({
    state: 'uninstalled',
    bindings: null,
    jobs: ['cancelled'],
    contributions: 0,
  });
  expect(await state(kept)).toEqual({
    state: 'active',
    bindings: {},
    jobs: ['queued'],
    contributions: 1,
  });
});

it('drops Last Contact releases from a published catalog', () => {
  const release = {
    manifest: { universalId: LAST_CONTACT_REGISTRATION_ID, lastContact: { functionIds: [] } },
    actorCeiling: 'integration',
    runtimeEnabled: true,
  };
  expect(parseExtensionCatalog(JSON.stringify([release])).list()).toEqual([]);
});
