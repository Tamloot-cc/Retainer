import type { AutomationRef } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import type { JobVersion } from '../job-runtime/types.js';
import { jobAuthoringDefinition, ownedOneOff } from '../jobs/drafts.js';
import { currentRouting, routingWork } from '../jobs/edit-routing.js';
import { liveJobCount } from '../jobs/sources.js';
import { setupMatches } from '../reads/automations.js';

export async function planTarget(tx: Tx, workspaceId: string, id: string) {
  const [plan] = await tx<
    {
      id: string;
      kind: string;
      active_version_id: string | null;
      status: string;
    }[]
  >`select id,kind,active_version_id,status from job_plans
    where workspace_id=${workspaceId} and id=${id}`;
  if (!plan) throw notFound('automation plan');
  const routing = await currentRouting(tx, workspaceId, id);
  return {
    ...plan,
    revision: requestHash([plan.active_version_id, routing.digest]),
    routing,
  };
}

/** The active version as an author writes it. It carries the whole source, so load it only to show it. */
export async function planDefinition(tx: Tx, workspaceId: string, id: string) {
  const [version] = await tx<JobVersion[]>`select v.* from job_plan_versions v
    join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id and p.active_version_id=v.id
    where v.workspace_id=${workspaceId} and v.plan_id=${id}`;
  return version && jobAuthoringDefinition(version);
}

export async function planWork(tx: Tx, workspaceId: string, id: string) {
  return {
    ...(await routingWork(tx, workspaceId, id)),
    live: await liveJobCount(tx, workspaceId, id),
  };
}

export async function ownedJob(tx: Tx, workspaceId: string, id: string, ownerId: string | null) {
  const job = await ownedOneOff(tx, workspaceId, id, ownerId);
  return job && { revision: requestHash([id, job.version_id]) };
}

export async function setupForResource(
  tx: Tx,
  workspaceId: string,
  ownerId: string | null,
  target: AutomationRef,
) {
  if (!ownerId) return undefined;
  const [row] = await tx<{ id: string }[]>`
    select a.id from automation_requests a
    left join feature_build_drafts voice on voice.workspace_id=a.workspace_id and voice.id=a.voice_draft_id
    left join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
    where a.workspace_id=${workspaceId} and a.owner_id=${ownerId} and a.cancelled_at is null
      and ${setupMatches(tx, tx`${target.kind}::text`, tx`${target.id}::uuid`)}
    order by a.updated_at desc,a.id desc limit 1`;
  return row?.id;
}
