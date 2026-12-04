import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { staffAccessLost, staffIdentity } from '../db/platform-admin.js';
import type { Tx } from '../db/tx.js';

type Session = { userId: string; sessionId: string };
type Workspace = {
  id: string;
  name: string;
  slug: string;
  organizationId: string;
  organizationName: string;
};

export const platformDirectoryQuery = z.object({
  q: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
});
export const platformWorkspaceTarget = z.union([
  z.strictObject({ workspaceId: z.uuid() }),
  z.strictObject({ slug: z.string().min(1).max(256) }),
]);

export async function currentStaffGrant(sql: Sql | Tx, { userId, sessionId }: Session) {
  const [grant] = await sql<{ id: string }[]>`
    select g.id from platform_admin_grants g
    join sessions s on s.user_id = g.user_id
    join users u on u.id = g.user_id
    where g.user_id = ${userId} and s.id = ${sessionId}
      and g.revoked_at is null and s.expires_at > clock_timestamp() and u.disabled_at is null`;
  return grant?.id;
}

export async function staffDirectory(
  sql: Sql,
  session: Session,
  { q, page }: z.infer<typeof platformDirectoryQuery>,
) {
  return sql.begin(async (tx) => {
    const grantId = await currentStaffGrant(tx, session);
    if (!grantId) throw staffAccessLost();
    await staffIdentity(tx, { ...session, grantId }, null);
    const pageSize = 25;
    const workspaces = await tx<Workspace[]>`
      select w.id, w.name, w.slug, o.id as "organizationId", o.name as "organizationName"
      from workspaces w join organizations o on o.id = w.organization_id
      where w.deletion_scheduled_at is null
        and (strpos(lower(w.name), lower(${q})) > 0 or strpos(lower(o.name), lower(${q})) > 0)
      order by lower(o.name), lower(w.name), w.id
      limit ${pageSize + 1} offset ${(page - 1) * pageSize}`;
    return { workspaces: workspaces.slice(0, pageSize), hasNext: workspaces.length > pageSize };
  });
}

export async function resolveStaffWorkspace(
  sql: Sql,
  session: Session,
  target: z.infer<typeof platformWorkspaceTarget>,
  enter: boolean,
) {
  return sql.begin(async (tx) => {
    const grantId = await currentStaffGrant(tx, session);
    if (!grantId) throw staffAccessLost();
    await staffIdentity(tx, { ...session, grantId }, null, enter);
    const where =
      'workspaceId' in target ? tx`w.id = ${target.workspaceId}` : tx`w.slug = ${target.slug}`;
    const [workspace] = await tx<Workspace[]>`
      select w.id, w.name, w.slug, o.id as "organizationId", o.name as "organizationName"
      from workspaces w join organizations o on o.id = w.organization_id
      where ${where} and w.deletion_scheduled_at is null`;
    if (!workspace) throw staffAccessLost();
    if (enter)
      await tx`insert into platform_admin_audit (action, user_id, grant_id, workspace_id, session_id)
      values ('enter', ${session.userId}, ${grantId}, ${workspace.id}, ${session.sessionId})`;
    return { workspace, grantId };
  });
}
