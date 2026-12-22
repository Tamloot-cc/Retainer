import { randomUUID } from 'node:crypto';
import type { WorkspaceRole } from '@retainer/shared';
import type { Caller } from '../../src/caller.js';
import type { Sql } from '../../src/db/client.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';

export type TestMember = { id: string; name: string; email: string };

/** A user in the organization, with a role in the workspace or, without one, through an organization role. */
export async function addMember(
  owner: Sql,
  workspaceId: string,
  name: string,
  role: WorkspaceRole | 'owner' = 'editor',
): Promise<TestMember> {
  const email = `${name.toLowerCase().replaceAll(' ', '.')}.${randomUUID().slice(0, 6)}@example.com`;
  const [user] = await owner<{ id: string }[]>`
    insert into users (name, email, email_verified) values (${name}, ${email}, true) returning id`;
  const id = user?.id as string;
  await owner`
    insert into organization_members (organization_id, user_id, role)
    select organization_id, ${id}, ${role === 'owner' ? 'owner' : 'member'}
    from workspaces where id = ${workspaceId}`;
  if (role !== 'owner')
    await owner`
      insert into workspace_members (organization_id, workspace_id, user_id, role)
      select organization_id, id, ${id}, ${role} from workspaces where id = ${workspaceId}`;
  return { id, name, email };
}

/** A workspace of its own organization with members, whose template then has member fields. */
export async function workspaceWithMembers(
  owner: Sql,
  input: { name: string; template?: string; owner?: string },
): Promise<{ workspaceId: string; boss: TestMember }> {
  const [organization] = await owner<{ id: string }[]>`
    insert into organizations (name) values (${`${input.name} ${randomUUID()}`}) returning id`;
  const [user] = await owner<{ id: string; email: string }[]>`
    insert into users (name, email, email_verified)
    values (${input.owner ?? 'Boss Owner'}, ${`boss.${randomUUID()}@example.com`}, true)
    returning id, email`;
  await owner`
    insert into organization_members (organization_id, user_id, role)
    values (${organization?.id as string}, ${user?.id as string}, 'owner')`;
  const workspace = await createWorkspace(owner, {
    name: input.name,
    slug: `w-${randomUUID().slice(0, 8)}`,
    template: input.template ?? 'starter',
    organization: organization?.id as string,
  });
  return {
    workspaceId: workspace.id,
    boss: { id: user?.id as string, name: input.owner ?? 'Boss Owner', email: user?.email ?? '' },
  };
}

export const agentCaller = (workspaceId: string): Caller => ({
  workspaceId,
  actor: { type: 'agent', id: 'bot' },
  scopes: ['read', 'write'],
});

/**
 * An agent whose key works for a person, with the key it re-checks: reads as
 * a person hold their membership lock and ask again.
 */
export async function personalKey(
  owner: Sql,
  workspaceId: string,
  member: TestMember,
  actor: Caller['actor'] = { type: 'user', id: member.id, name: member.name },
): Promise<Caller> {
  const hash = randomUUID();
  await owner`
    insert into api_keys (workspace_id, name, prefix, hash, scopes, actor, acts_for_user)
    values (${workspaceId}, 'key', 'rtn_test', ${hash}, ${['read', 'write', 'schema:write', 'admin']},
      ${owner.json(actor)}, ${member.id})`;
  return {
    workspaceId,
    actor,
    scopes: ['read', 'write', 'schema:write', 'admin'],
    ...(actor.type === 'user' ? { userId: member.id } : {}),
    person: { id: member.id, name: member.name, check: { kind: 'key', hash } },
  };
}
