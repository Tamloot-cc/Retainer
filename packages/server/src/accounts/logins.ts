import { createHash } from 'node:crypto';
import { CLI_CLIENT_ID } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { RECORDER_SCOPE } from '../db/recorder.js';
import type { Tx } from '../db/tx.js';
import { log } from '../log.js';
import { endGrants } from '../workspaces/organizations.js';
import { revokeCliLogin } from './cli-logins.js';

/**
 * Ends connections that are over (accounts spec 4.7). `sql` connects as the
 * control role.
 */

/** How Better Auth stores a refresh token. */
export const storedToken = (token: string) =>
  createHash('sha256').update(token).digest('base64url');

/**
 * Better Auth answers a reused refresh token by deleting every refresh token
 * of that client and person. Companion, the CLI and Claude each share one
 * client ID across a person's devices and workspaces, so one lost reply would
 * sign all of them out. The reused token's own sign-in is ended here first;
 * Better Auth then finds no such token and refuses the request.
 */
export async function endReusedRefreshToken(
  sql: Sql,
  token: string,
  /** Revoking, Better Auth has no grace period: any used token counts as reused. */
  revoking: boolean,
): Promise<void> {
  await sql`
    delete from oauth_refresh_tokens r using oauth_refresh_tokens used
    where used.token = ${storedToken(token)} and used.revoked is not null
      -- Within the grace period Better Auth repeats the answer that was lost.
      and (${revoking} or used.rotation_replay_expires_at is null
        or used.rotation_replay_expires_at < now())
      and r.client_id = used.client_id and r.user_id = used.user_id
      -- Every renewal keeps the code its sign-in began with.
      and (r.id = used.id or r.authorization_code_id = used.authorization_code_id)`;
}

/**
 * Companion and the CLI keep one login per installation, so the person's
 * earlier logins from it are over once a new one has its tokens; until then
 * the earlier one still works. Only older ones end, so two finishing at the
 * same moment cannot end each other. The new login stands even if this fails.
 */
export async function replaceDeviceLogins(sql: Sql, refreshToken: string): Promise<void> {
  try {
    const token = storedToken(refreshToken);
    const sessions = await sql<{ id: string }[]>`
      select g.id from oauth_refresh_tokens t
      join oauth_grant_references latest on latest.id = t.reference_id and latest.kind = 'recorder'
      join oauth_consents mine on mine.reference_id = latest.id and mine.user_id = t.user_id
      -- Companion has one session whatever its workspace, so any workspace counts.
      join oauth_grant_references g on g.device_id = latest.device_id and g.kind = 'recorder'
      join oauth_consents oc on oc.reference_id = g.id and oc.user_id = mine.user_id
        and (oc.created_at, oc.id) < (mine.created_at, mine.id)
      where t.token = ${token}`;
    for (const { id } of sessions)
      await sql.begin((tx) => endGrants(tx as unknown as Tx, tx`oc.reference_id = ${id}`));
    const logins = await sql<{ id: string; user_id: string }[]>`
      select l.id, l.user_id from oauth_refresh_tokens t
      join cli_logins latest on latest.id = t.reference_id and latest.user_id = t.user_id
      join cli_logins l on l.device_id = latest.device_id and l.user_id = latest.user_id
        and l.revoked_at is null and (l.created_at, l.id) < (latest.created_at, latest.id)
      where t.token = ${token}`;
    for (const login of logins)
      await revokeCliLogin(sql, { loginId: login.id, userId: login.user_id });
  } catch (error) {
    log.error(`Ending a replaced sign-in failed: ${(error as Error).message}`);
  }
}

/**
 * A new connection has no refresh token until its code is exchanged, and one
 * being renewed has none that works for a moment, so both get this long.
 */
const GRACE = '1 day';

/**
 * Removes connections that can only be used again by signing in: no refresh
 * token is left that works. An app that never asked for one is left alone.
 * The conditions sit on the deleted row, so one renewed meanwhile is kept.
 */
export async function removeEndedConnections(sql: Sql): Promise<void> {
  const usable = sql`t.expires_at > now()
    and (t.revoked is null or t.revoked > now() - ${GRACE}::interval)`;
  const removed = await sql<{ id: string }[]>`
    with ended as (
      delete from oauth_consents oc
      where oc.scopes @> array['offline_access'] and oc.client_id <> ${CLI_CLIENT_ID}
        and oc.updated_at < now() - ${GRACE}::interval
        -- A person's grant is for a workspace, by its ID; an installation's is not touched.
        and (exists (select 1 from workspaces w where w.id = oc.reference_id)
          or (${RECORDER_SCOPE} = any(oc.scopes) and exists (
            select 1 from oauth_grant_references g
            where g.id = oc.reference_id and g.kind = 'recorder')))
        and not exists (select 1 from oauth_refresh_tokens t
          where t.client_id = oc.client_id and t.user_id = oc.user_id
            and t.reference_id = oc.reference_id and ${usable})
      returning oc.id, oc.reference_id
    ), logins as (
      delete from oauth_grant_references g using ended
      where g.id = ended.reference_id and g.kind = 'recorder'
    )
    select id from ended`;
  const logins = await sql<{ id: string; user_id: string }[]>`
    select l.id, l.user_id from cli_logins l
    where l.revoked_at is null and l.created_at < now() - ${GRACE}::interval
      and not exists (select 1 from oauth_refresh_tokens t
        where t.client_id = ${CLI_CLIENT_ID} and t.user_id = l.user_id
          and t.reference_id = l.id and ${usable})
    -- The rest wait an hour: each ends in its own transaction.
    limit 100`;
  for (const login of logins)
    await revokeCliLogin(sql, { loginId: login.id, userId: login.user_id });
  // Expired tokens are refused before anything else is checked.
  await sql`delete from oauth_refresh_tokens where expires_at < now()`;
  const total = removed.length + logins.length;
  if (total > 0) log.info(`Removed ${total} connection(s) that could no longer refresh.`);
}
