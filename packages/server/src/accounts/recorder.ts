import { randomUUID } from 'node:crypto';
import { RECORDER_CLIENT_ID } from '@retainer/shared';
import { recorderOAuthSettings } from '../auth/oauth-token.js';
import type { Sql } from '../db/client.js';
import { RECORDER_REDIRECT, RECORDER_SCOPE } from '../db/recorder.js';
import { AppError } from '../errors.js';
import { type Device, signInDevice } from './devices.js';

const scopes = [RECORDER_SCOPE, 'offline_access'];

export async function ensureRecorderClient(sql: Sql, origin: string) {
  const { resource } = recorderOAuthSettings(origin);
  await sql.begin(async (tx) => {
    await tx`insert into oauth_clients (
      client_id,name,redirect_uris,application_type,token_endpoint_auth_method,
      require_pkce,grant_types,response_types,scopes,created_at,updated_at
    ) values (
      ${RECORDER_CLIENT_ID},'Retainer Companion',array[${RECORDER_REDIRECT}],'native','none',
      true,array['authorization_code','refresh_token'],array['code'],${scopes},now(),now()
    ) on conflict (client_id) do nothing`;
    await tx`insert into oauth_resources
      (identifier,name,allowed_scopes,access_token_ttl,refresh_token_ttl,created_at,updated_at)
      values (${resource},'Retainer recorder',${scopes},3600,2592000,now(),now())
      on conflict (identifier) do nothing`;
    await tx`insert into oauth_client_resources (client_id,resource_id,created_at)
      values (${RECORDER_CLIENT_ID},${resource},now()) on conflict do nothing`;
  });
}

export function recorderConsent(
  params: URLSearchParams,
  origin: string,
): { device: Device | null } | null {
  const client = params.get('client_id');
  const resources = params.getAll('resource');
  const { resource } = recorderOAuthSettings(origin);
  const asked = (params.get('scope') ?? '').split(/\s+/);
  if (
    client !== RECORDER_CLIENT_ID &&
    !resources.includes(resource) &&
    !asked.includes(RECORDER_SCOPE)
  )
    return null;
  const redirect = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/callback$/.exec(
    params.get('redirect_uri') ?? '',
  );
  if (
    client !== RECORDER_CLIENT_ID ||
    params.getAll('client_id').length !== 1 ||
    resources.length !== 1 ||
    resources[0] !== resource ||
    !redirect ||
    Number(redirect[1]) > 65535 ||
    params.get('code_challenge_method') !== 'S256' ||
    !asked.includes(RECORDER_SCOPE) ||
    asked.some((scope) => !scopes.includes(scope))
  )
    throw new AppError(
      400,
      'invalid_request',
      'Start the recorder authorization from Retainer Companion.',
    );
  return { device: signInDevice(params) };
}

export type RecorderPermissions = { schedule: boolean; linkedIn: boolean };

export async function recordRecorderLogin(
  sql: Sql,
  workspaceId: string,
  permissions: RecorderPermissions,
  device: Device | null,
  record: (id: string) => Promise<Response>,
): Promise<Response> {
  const id = randomUUID();
  await sql`insert into oauth_grant_references(id, workspace_id, kind, recorder_schedule, recorder_linkedin,
      device_id, device_name)
    values (${id}, ${workspaceId}, 'recorder', ${permissions.schedule}, ${permissions.linkedIn},
      ${device?.id ?? null}, ${device?.name ?? null})`;
  try {
    const response = await record(id);
    if (response.ok) return response;
    await sql`delete from oauth_grant_references where id=${id}`;
    return response;
  } catch (error) {
    await sql`delete from oauth_grant_references where id=${id}`;
    throw error;
  }
}
