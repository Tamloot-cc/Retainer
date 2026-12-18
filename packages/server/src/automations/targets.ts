import type { AutomationDetail, AutomationRef, AutomationStatus } from '@retainer/shared';
import type { Caller } from '../caller.js';
import { after, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import type { JobVersion } from '../job-runtime/types.js';
import { jobAuthoringDefinition, ownedOneOff } from '../jobs/drafts.js';
import { routingWork } from '../jobs/edit-routing.js';
import { liveJobCount } from '../jobs/sources.js';
import { setupMatches, setupSources } from '../reads/automations.js';
import { member } from '../reads/jobs.js';
import { type RequestRow, requestStatus } from './status.js';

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
 * The member's newest setup for this resource that still waits for a step or a
 * decision. Its own status says whether it does, so one that was decided,
 * replaced, expired or based on an older version is never offered.
 */
export async function setupForResource(tx: Tx, caller: Caller, target: AutomationRef) {
  const rows = await tx<RequestRow[]>`
    select a.* ${setupSources(tx, caller)} and a.intent<>'change'
      and ${setupMatches(tx, tx`${target.kind}::text`, tx`${target.id}::uuid`)}
    order by a.updated_at desc,a.id desc limit 10`;
  for (const row of rows) {
    const { complete, steps } = await requestStatus(tx, caller.workspaceId, row);
    const state = steps.at(-1)?.state;
    if (!complete && state && !closedSteps.has(state)) return row.id;
  }
}

const closedSteps = new Set<AutomationStatus['steps'][number]['state']>([
  'superseded',
  'withdrawn',
  'cancelled',
  'expired',
  'unavailable',
]);

/** Whether this member set the resource up, whatever became of the setup. */
export async function authoredResource(tx: Tx, caller: Caller, target: AutomationRef) {
  const owner = caller.apiKey ? null : member(caller);
  if (!owner) return false;
  const [row] = await tx`
    select 1 from automation_requests a
    left join feature_build_drafts voice on voice.workspace_id=a.workspace_id and voice.id=a.voice_draft_id
    left join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
    where a.workspace_id=${caller.workspaceId} and a.owner_id=${owner} and a.journey and a.cancelled_at is null and a.intent<>'change'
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
