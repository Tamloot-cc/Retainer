import { OAUTH_SCOPES } from '@retainer/shared';
import { CLI_CLIENT_ID } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { RECORDER_SCOPE } from '../db/recorder.js';
import type { Tx } from '../db/tx.js';
import { forbidden, notFound } from '../errors.js';
import { endGrants, lockWorkspaceOrganization } from '../workspaces/organizations.js';
import { accountElevation, cliDecisionTransaction } from './cli-approvals.js';
import { revokeCliLogin } from './cli-logins.js';
import { type Person, workspaceAccess } from './people.js';
import { setAppTrust } from './trust.js';

/**
 * Connected apps (accounts spec 4.7, 5.1): apps people connected to a
 * workspace over OAuth, such as Claude. Each is a consent row; its tokens
 * work only while it exists, so disconnecting ends the app's access at its
 * next request. `sql` connects as the control role.
 */

export type Connection = {
  id: string;
  app: { name: string; uri: string | null };
  workspace: { id: string; slug: string; name: string } | null;
  person: { id: string; name: string; email: string };
  /** What the app asked for and the person allowed; their role caps it. */
  scopes: string[];
  cliMachineName?: string;
  /** The computer Companion signed in from. */
  deviceName?: string;
  recorderSchedule?: boolean;
  recorderLinkedIn?: boolean;
  /** "Can act for me". Absent for a connection that can never have it. */
  trusted?: boolean;
  connectedAt: string;
  /**
   * When it last renewed its access, which an app in use does hourly. Null
   * when nothing is known: it never renews, or it has to sign in again.
   */
  lastUsedAt: string | null;
};

type ConnectionRow = {
  id: string;
  app_name: string;
  app_uri: string | null;
  workspace_id: string;
  workspace_slug: string;
  workspace_name: string;
  user_id: string;
  user_name: string;
  user_email: string;
  scopes: string[];
  recorder_schedule: boolean | null;
  recorder_linkedin: boolean | null;
  trusted: boolean;
  device_name: string | null;
  created_at: Date;
  last_used_at: Date | null;
};

const connectionScopes: string[] = [...OAUTH_SCOPES, RECORDER_SCOPE];

const toConnection = (row: ConnectionRow): Connection => ({
  id: row.id,
  app: { name: row.app_name, uri: row.app_uri },
  workspace: { id: row.workspace_id, slug: row.workspace_slug, name: row.workspace_name },
  person: { id: row.user_id, name: row.user_name, email: row.user_email },
  scopes: row.scopes.filter((s) => connectionScopes.includes(s)),
  ...(row.device_name && { deviceName: row.device_name }),
  ...(row.recorder_schedule && { recorderSchedule: true }),
  ...(row.recorder_linkedin && { recorderLinkedIn: true }),
  ...(row.scopes.some((s) => s === 'write' || s === 'admin') && { trusted: row.trusted }),
  connectedAt: row.created_at.toISOString(),
  lastUsedAt: row.last_used_at?.toISOString() ?? null,
});

function connections(sql: Sql, where: ReturnType<Sql>) {
  return sql<ConnectionRow[]>`
    select oc.id, coalesce(c.name, c.client_id) as app_name, c.uri as app_uri,
      w.id as workspace_id, w.slug as workspace_slug, w.name as workspace_name,
      u.id as user_id, u.name as user_name, u.email as user_email,
      oc.scopes, rr.recorder_schedule, rr.recorder_linkedin, rr.device_name, oc.created_at,
      (select max(t.created_at) from oauth_refresh_tokens t where t.client_id = oc.client_id
        and t.user_id = oc.user_id and t.reference_id = oc.reference_id) as last_used_at,
      exists(select 1 from agent_trust t where t.workspace_id = oc.reference_id
        and t.user_id = oc.user_id and t.client_id = oc.client_id) as trusted
    from oauth_consents oc
    join oauth_clients c on c.client_id = oc.client_id
    left join oauth_grant_references rr on rr.id=oc.reference_id and rr.kind='recorder'
    join workspaces w on w.id = coalesce(rr.workspace_id,oc.reference_id) and w.deletion_scheduled_at is null
    join users u on u.id = oc.user_id
    -- An app sign-in (identity scopes alone) is not a connection: it grants
    -- no access and lasts while the app's installation does.
    where ${where} and oc.scopes && ${connectionScopes}::text[]
    order by oc.created_at desc, oc.id`;
}

/** A workspace's connected apps: all of them for an admin, otherwise the person's own. */
export async function listWorkspaceConnections(
  sql: Sql,
  person: Person,
  workspaceId: string,
): Promise<{ connections: Connection[] }> {
  const { role } = await workspaceAccess(sql, person, workspaceId);
  const rows = await connections(
    sql,
    role === 'admin'
      ? sql`w.id = ${workspaceId}`
      : sql`w.id = ${workspaceId} and oc.user_id = ${person.id}`,
  );
  return { connections: rows.map(toConnection) };
}

/** The apps a person connected, in every workspace (Your account). */
export async function listMyConnections(sql: Sql, person: Person): Promise<Connection[]> {
  const [apps, logins] = await Promise.all([
    connections(sql, sql`oc.user_id = ${person.id}`),
    sql<
      {
        id: string;
        machine_name: string;
        created_at: Date;
        trusted: boolean;
        last_used_at: Date | null;
      }[]
    >`
      select l.id, l.machine_name, l.created_at, l.trusted_at is not null as trusted,
        (select max(t.created_at) from oauth_refresh_tokens t
          where t.client_id = ${CLI_CLIENT_ID} and t.user_id = l.user_id
            and t.reference_id = l.id) as last_used_at
      from cli_logins l where l.user_id=${person.id} and l.revoked_at is null`,
  ]);
  return [
    ...apps.map(toConnection),
    ...logins.map((login) => ({
      id: login.id,
      app: { name: `Retainer CLI on ${login.machine_name}`, uri: null },
      workspace: null,
      cliMachineName: login.machine_name,
      person: { id: person.id, name: person.name, email: person.email },
      scopes: ['read'],
      trusted: login.trusted,
      connectedAt: login.created_at.toISOString(),
      lastUsedAt: login.last_used_at?.toISOString() ?? null,
    })),
  ].sort((a, b) => b.connectedAt.localeCompare(a.connectedAt) || a.id.localeCompare(b.id));
}

/**
 * Records a person's consent to an app for one workspace (4.7), like every
 * account write: the workspace's organization lock first, then the access
 * check, then the write. `record` is Better Auth writing the consent, on its
 * own pool, while this transaction holds the lock, so a removal or a move
 * either commits first and the check refuses, or waits and then finds the
 * consent and ends it. A workspace the person cannot reach is a 404.
 */
export async function recordConsent(
  sql: Sql,
  person: Person,
  workspaceId: string,
  record: () => Promise<Response>,
  /** LinkedIn sync writes events, so a viewer cannot allow it. */
  linkedIn = false,
  /** "Can act for me" for this app; `present` checks that the person is there. */
  trust?: { clientId: string; on: boolean; origin: string; present: (tx: Tx) => Promise<void> },
): Promise<Response> {
  return (await sql.begin(async (tx) => {
    await lockWorkspaceOrganization(tx, workspaceId);
    const access = await workspaceAccess(tx, person, workspaceId);
    if (linkedIn && access.role === 'viewer')
      throw forbidden('Viewers cannot allow LinkedIn message sync.');
    if (trust?.on && access.role === 'viewer') throw forbidden('A viewer’s agent can only read.');
    if (trust?.on) await trust.present(tx);
    const response = await record();
    if (trust && response.ok) {
      // Only a stored, signed consent may change the switch.
      const result = (await response.clone().json()) as { url?: string };
      if (result.url && new URL(result.url).searchParams.has('code'))
        await setAppTrust(
          tx,
          { workspaceId, userId: person.id, clientId: trust.clientId },
          trust.on,
          trust.origin,
        );
    }
    return response;
  })) as Response;
}

/**
 * Disconnects an app: the person who connected it, or an admin of its
 * workspace. Takes the workspace's organization lock first, then checks the
 * role, then deletes, like every account write.
 */
export async function disconnect(
  sql: Sql,
  person: Person,
  connectionId: string,
  /** When disconnecting from a workspace's settings: the workspace it must be in. */
  inWorkspace?: string,
): Promise<void> {
  if (!inWorkspace && !person.cli) {
    const [login] =
      await sql`select id from cli_logins where id=${connectionId} and user_id=${person.id}`;
    if (login) return revokeCliLogin(sql, { userId: person.id, loginId: connectionId });
  }
  await cliDecisionTransaction(sql, async (tx) => {
    const [found] = await tx<{ workspace_id: string }[]>`
      select w.id as workspace_id from oauth_consents oc
      left join oauth_grant_references rr on rr.id=oc.reference_id and rr.kind='recorder'
      join workspaces w on w.id=coalesce(rr.workspace_id,oc.reference_id) where oc.id = ${connectionId}`;
    if (!found) throw notFound('connection');
    await lockWorkspaceOrganization(tx, found.workspace_id);
    const [consent] = await tx<{ user_id: string; workspace_id: string }[]>`
      select oc.user_id,coalesce(rr.workspace_id,oc.reference_id) as workspace_id from oauth_consents oc
      left join oauth_grant_references rr on rr.id=oc.reference_id and rr.kind='recorder'
      where oc.id = ${connectionId}`;
    if (!consent || (inWorkspace && consent.workspace_id !== inWorkspace)) {
      throw notFound('connection');
    }
    if (consent.user_id !== person.id) {
      // Someone without access to the workspace learns nothing about it.
      const { role } = await workspaceAccess(tx, person, consent.workspace_id);
      if (role !== 'admin') {
        throw forbidden('Only a workspace admin, or the person who connected it, can do this.');
      }
    }
    if (person.cli) {
      await workspaceAccess(tx, person, consent.workspace_id);
      await accountElevation(
        tx,
        person.cli,
        { workspaceId: consent.workspace_id },
        inWorkspace
          ? {
              kind: 'Disconnected workspace apps',
              event: { type: 'disconnected_workspace_app', id: connectionId },
              detail: `Disconnected app ${connectionId}`,
              urgent: true,
            }
          : undefined,
        true,
      );
    }
    await endGrants(tx, tx`oc.id = ${connectionId}`);
  });
}
