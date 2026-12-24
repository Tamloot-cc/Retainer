import type { AutomationChannel } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { currentRouting } from './edit-routing.js';

/** A plan with the revision its controls, edits and undo are checked against. */
export async function planTarget(tx: Tx, workspaceId: string, id: string) {
  const [plan] = await tx<
    {
      id: string;
      kind: string;
      active_version_id: string | null;
      status: string;
      paused_reason: 'admin' | 'failures' | null;
      failed_streak: number;
      owner_user_id: string | null;
      agent_id: string | null;
      channels_off: AutomationChannel[];
      stamp: string;
    }[]
  >`select id,kind,active_version_id,status,paused_reason,failed_streak,owner_user_id,agent_id,channels_off,updated_at::text as stamp from job_plans
    where workspace_id=${workspaceId} and id=${id}`;
  if (!plan) throw notFound('automation plan');
  const routing = await currentRouting(tx, workspaceId, id);
  return {
    ...plan,
    revision: requestHash([plan.active_version_id, plan.stamp, routing.digest]),
    routing,
  };
}

export type PlanTarget = Awaited<ReturnType<typeof planTarget>>;

/** What undo restores, and the revision that must still be current when it runs. */
export const planUndo = (before: PlanTarget, after: PlanTarget) => ({
  planId: before.id,
  beforeVersion: before.active_version_id,
  afterVersion: after.active_version_id,
  beforeStatus: before.status,
  ...(before.paused_reason === 'failures' && { beforeFailureStreak: before.failed_streak }),
  channelsOff: before.channels_off,
  expectedRevision: after.revision,
  rules: before.routing.triggers.filter((r) => r.status === 'enabled').map((r) => r.id),
});
