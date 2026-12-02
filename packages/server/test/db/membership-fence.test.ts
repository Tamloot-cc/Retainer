import { expect, it, vi } from 'vitest';
import {
  setOrganizationRole,
  setWorkspaceRole,
  workspaceAccess,
} from '../../src/accounts/people.js';
import { CONTROL_ROLE } from '../../src/config.js';
import { lockSchemaShared, lockWhatsAppAuthorization, type Tx } from '../../src/db/tx.js';
import { setOrganizationMember, setWorkspaceMember } from '../../src/workspaces/organizations.js';
import { useTestDatabase } from '../helpers/db.js';
import { team } from '../helpers/people.js';

const db = useTestDatabase();

const cases = [
  { authority: 'browser', role: 'workspace' },
  { authority: 'browser', role: 'organization' },
  { authority: 'operator', role: 'workspace' },
  { authority: 'operator', role: 'organization' },
] as const;

it.each(cases)('$authority $role downgrade waits for the member authorization fence', async (c) => {
  const t = await team(db);
  const member = t.dana;
  const workspaceId = c.role === 'organization' ? t.otherWorkspaceId : t.workspaceId;
  const sql = db.connect(c.authority === 'browser' ? { role: CONTROL_ROLE, max: 1 } : { max: 1 });
  const [writer] = await sql<{ pid: number }[]>`select pg_backend_pid() as pid`;
  if (!writer) throw new Error('missing role writer connection');

  if (c.role === 'organization') {
    await setOrganizationMember(db.owner, {
      organization: t.organizationId,
      email: member.email,
      role: 'admin',
    });
    await setWorkspaceMember(db.owner, {
      workspace: workspaceId,
      email: member.email,
      role: 'viewer',
    });
  }
  const startingRole = c.role === 'organization' ? 'admin' : 'editor';
  const downgrade = () => {
    if (c.authority === 'browser') {
      return c.role === 'organization'
        ? setOrganizationRole(sql, t.owner, t.organizationId, member.id, 'member')
        : setWorkspaceRole(sql, t.owner, workspaceId, member.id, 'viewer');
    }
    return c.role === 'organization'
      ? setOrganizationMember(sql, {
          organization: t.organizationId,
          email: member.email,
          role: 'member',
        })
      : setWorkspaceMember(sql, { workspace: workspaceId, email: member.email, role: 'viewer' });
  };

  let changing: Promise<unknown> | undefined;
  try {
    await db.owner.begin(async (tx) => {
      const fenced = tx as Tx;
      await lockSchemaShared(fenced, workspaceId);
      await lockWhatsAppAuthorization(fenced, workspaceId, member.id);
      expect((await workspaceAccess(fenced, member, workspaceId)).role).toBe(startingRole);
      const [holder] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      if (!holder) throw new Error('missing fence holder connection');
      changing = downgrade();
      await vi.waitFor(async () => {
        const [blocked] = await db.owner<{ blocked: boolean }[]>`
          select ${holder.pid} = any(pg_blocking_pids(${writer.pid})) as blocked`;
        expect(blocked?.blocked).toBe(true);
      });
      expect((await workspaceAccess(fenced, member, workspaceId)).role).toBe(startingRole);
    });
  } finally {
    await changing;
  }
  expect((await workspaceAccess(sql, member, workspaceId)).role).toBe('viewer');
});
