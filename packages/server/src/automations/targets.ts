import type { AutomationDetail, AutomationRef } from '@retainer/shared';
import { liveJobCount } from '../agents/sources.js';
import { after, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import type { JobVersion } from '../job-runtime/types.js';
import { jobAuthoringDefinition, ownedOneOff } from '../jobs/drafts.js';
import { routingWork } from '../jobs/edit-routing.js';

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
    from automation_requests where workspace_id=${workspace} and (owner_id=${owner} or (${target.kind}='plan' and exists(select 1 from job_plans where workspace_id=${workspace} and id=${target.id} and kind='shared')) or (${target.kind}='voice_agent' and target->>'kind' in ('plan','voice_agent'))) and control ? 'receipt'
      and (target=${tx.json(target)} or ${target.kind}='voice_agent' and target->>'kind'='plan' and target->>'id' in
        (select id::text from job_plans where workspace_id=${workspace} and agent_id=${target.id})) and ${after(tx, tx`updated_at`, tx`id`, cursor, true)}
    order by updated_at desc,id desc limit ${limit + 1}`;
  const result = page(rows, limit);
  return { ...result, items: result.items.map(({ stamp: _, ...item }) => item) };
}
