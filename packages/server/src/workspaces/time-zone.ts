import { lockJobConfiguration } from '../assignment-runtime/delivery.js';
import { rescheduleJobsInZone } from '../assignment-runtime/schedule.js';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared } from '../db/tx.js';
import { forbidden } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';

export async function workspaceTimeZone(sql: Sql, caller: Caller) {
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller);
    const [row] = await tx<{ timeZone: string }[]>`
      select coalesce(settings->>'timeZone','UTC') as "timeZone"
      from workspaces where id=${caller.workspaceId}`;
    return { timeZone: row?.timeZone ?? 'UTC' };
  });
}

export async function setWorkspaceTimeZone(sql: Sql, caller: Caller, zone: string) {
  if (
    caller.run ||
    caller.installation ||
    caller.actor.type !== 'user' ||
    !caller.scopes.includes('admin')
  )
    throw forbidden('Only a workspace admin can change its time zone.');
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller, true);
    await lockJobConfiguration(tx, caller.workspaceId, true);
    await tx`select retainer_set_workspace_time_zone(${zone})`;
    await rescheduleJobsInZone(tx, caller.workspaceId, zone);
    return { timeZone: zone };
  });
}
