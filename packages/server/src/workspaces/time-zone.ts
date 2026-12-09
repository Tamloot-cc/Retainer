import type { RoutineManifest } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared } from '../db/tx.js';
import { forbidden } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { nextInZone } from '../job-runtime/cron.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import { rescheduleJobsInZone } from '../job-runtime/schedule.js';
import { adminIdentity } from '../routine-runtime/admission.js';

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
  if (!adminIdentity(caller)) throw forbidden('Only a workspace admin can change its time zone.');
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller, true);
    await lockJobConfiguration(tx, caller.workspaceId, true);
    await tx`select retainer_set_workspace_time_zone(${zone})`;
    // Both schedule engines use the same setting during the transition to Jobs.
    const rows = await tx<{ id: string; manifest: RoutineManifest; now: Date }[]>`
      select r.id,s.manifest,statement_timestamp() as now
      from routines r join routine_versions v on v.id=r.active_version_id
      join routine_sources s on s.id=v.source_id
      where r.workspace_id=${caller.workspaceId} and r.status='active' and s.manifest->'when'->>'kind'='schedule'`;
    for (const { id, manifest, now } of rows)
      if (manifest.when.kind === 'schedule')
        await tx`update routines set next_fire_at=${nextInZone(manifest.when.cron, now, zone)} where id=${id}`;
    await rescheduleJobsInZone(tx, caller.workspaceId, zone);
    return { timeZone: zone };
  });
}
