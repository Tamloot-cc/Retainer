import type { AutomationDetail, AutomationRef } from '@retainer/shared';
import type { Caller } from '../caller.js';
import { after, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import type { JobVersion } from '../job-runtime/types.js';
import { jobAuthoringDefinition, ownedOneOff } from '../jobs/drafts.js';
import { routingWork } from '../jobs/edit-routing.js';
import { liveJobCount } from '../jobs/sources.js';
import { setupMatches, setupSources } from '../reads/automations.js';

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

/**
 * The member's setup for this resource that still waits for a step or a
 * decision. One that was decided, or whose draft was replaced or is based on an
 * older version, is not offered: its page has nothing left to decide.
 */
export async function setupForResource(
  tx: Tx,
  caller: Caller,
  target: AutomationRef,
): Promise<string | undefined> {
  const [row] = await tx<{ id: string }[]>`
    select a.id ${setupSources(tx, caller)} and a.intent<>'change'
      and ${setupMatches(tx, tx`${target.kind}::text`, tx`${target.id}::uuid`)}
      and (d.id is null or not exists (select 1 from job_drafts s where s.workspace_id=d.workspace_id and s.predecessor_id=d.id)
        and d.cancelled_at is null and v.withdrawn_at is null
        and exists (select 1 from job_plans p where p.workspace_id=d.workspace_id and p.id=d.plan_id
          and p.status<>'archived'
          and (p.active_version_id is not distinct from d.base_version_id or p.active_version_id=d.version_id)))
      and (d.id is not null or pr.id is null or pr.published_version_id is not null or pr.withdrawn_at is null
        and exists (select 1 from voice_agents va where va.workspace_id=pr.workspace_id and va.id=pr.agent_id
          and va.active_version_id is not distinct from pr.base_version_id))
    order by a.updated_at desc,a.id desc limit 1`;
  return row?.id;
}

/** Whether this member set the resource up, whatever became of the setup. */
export async function authoredResource(
  tx: Tx,
  workspaceId: string,
  ownerId: string | null,
  target: AutomationRef,
) {
  if (!ownerId) return false;
  const [row] = await tx`
    select 1 from automation_requests a
    left join feature_build_drafts voice on voice.workspace_id=a.workspace_id and voice.id=a.voice_draft_id
    left join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
    where a.workspace_id=${workspaceId} and a.owner_id=${ownerId} and a.journey and a.cancelled_at is null and a.intent<>'change'
      and ${setupMatches(tx, tx`${target.kind}::text`, tx`${target.id}::uuid`)} limit 1`;
  return !!row;
}

export async function controlHistory(
  tx: Tx,
  workspace: string,
  owner: string,
  target: AutomationRef,
  limit: number,
  cursor?: string,
): Promise<NonNullable<AutomationDetail['history']>> {
  type Item = NonNullable<AutomationDetail['history']>['items'][number];
  const rows = await tx<
    (Item & { stamp: string })[]
  >`select id,control->'scope'->>'action' as action,
    control->'scope'->'component' as component,control->'receipt' as receipt,note,(owner_id=${owner}) as "canReadRequest",updated_at::text as stamp
    from automation_requests where workspace_id=${workspace} and (owner_id=${owner} or (${target.kind}='plan' and exists(select 1 from job_plans where workspace_id=${workspace} and id=${target.id} and kind='shared'))) and control ? 'receipt'
      and target=${tx.json(target)} and ${after(tx, tx`updated_at`, tx`id`, cursor, true)}
    order by updated_at desc,id desc limit ${limit + 1}`;
  const result = page(rows, limit);
  return { ...result, items: result.items.map(({ stamp: _, ...item }) => item) };
}
