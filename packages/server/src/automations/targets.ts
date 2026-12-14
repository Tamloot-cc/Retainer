import type { AutomationRef } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import type { JobVersion } from '../job-runtime/types.js';
import { jobAuthoringDefinition } from '../jobs/drafts.js';
import { currentRouting, routingWork } from '../jobs/edit-routing.js';
import { liveJobCount } from '../jobs/sources.js';

export async function planTarget(tx: Tx, workspaceId: string, id: string) {
  const [plan] = await tx<
    {
      id: string;
      kind: string;
      active_version_id: string | null;
      status: string;
      owner_user_id: string | null;
    }[]
  >`select id,kind,active_version_id,status,owner_user_id from job_plans
    where workspace_id=${workspaceId} and id=${id}`;
  if (!plan) throw notFound('automation plan');
  const routing = await currentRouting(tx, workspaceId, id);
  const [version] = plan.active_version_id
    ? await tx<JobVersion[]>`select * from job_plan_versions where workspace_id=${workspaceId}
        and plan_id=${id} and id=${plan.active_version_id}`
    : [];
  return {
    ...plan,
    revision: requestHash([plan.active_version_id, routing.digest]),
    routing,
    definition: version && jobAuthoringDefinition(version),
  };
}

export async function planWork(tx: Tx, workspaceId: string, id: string) {
  return {
    ...(await routingWork(tx, workspaceId, id)),
    live: await liveJobCount(tx, workspaceId, id),
  };
}

export async function ownedJob(tx: Tx, workspaceId: string, id: string, ownerId: string | null) {
  const [job] = await tx<
    {
      version_id: string;
      name: string;
      state: string;
      goal: string;
      completion_criteria: string;
    }[]
  >`select j.version_id,j.state,v.name,v.goal,v.completion_criteria from jobs j
    join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    where j.workspace_id=${workspaceId} and j.id=${id} and j.plan_kind='one_off'
      and p.owner_user_id=${ownerId} and j.authority->>'principalUserId'=${ownerId}`;
  return job && { ...job, revision: requestHash([id, job.version_id]) };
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
    left join feature_build_drafts d on d.workspace_id=a.workspace_id and d.id=a.voice_draft_id
    left join job_drafts j on j.workspace_id=a.workspace_id and j.id=a.job_draft_id
    where a.workspace_id=${workspaceId} and a.owner_id=${ownerId} and a.cancelled_at is null
      and (a.target=${tx.json(target)} or
        (${target.kind}='voice_agent' and coalesce(a.voice_receipt,d.receipt)->>'savedId'=${target.id}) or
        (${target.kind}='plan' and j.plan_id::text=${target.id}) or
        (${target.kind}='job' and j.started_job_id::text=${target.id}))
    order by a.updated_at desc,a.id desc limit 1`;
  return row?.id;
}
