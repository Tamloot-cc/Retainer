import type {
  JobAuthoringInput,
  JobDraftReference,
  JobDraftStatus,
  JobPlanAuthoring,
  JobPrepareInput,
} from '@retainer/shared';
import { jobGrantCeiling } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { startTiming } from '../job-runtime/start-time.js';
import type { JobVersion } from '../job-runtime/types.js';
import { currentRouting, type RoutingReview } from './edit-routing.js';

export type JobAuthoringCredential =
  { kind: 'oauth'; clientId: string } | { kind: 'cli'; loginId: string } | { kind: 'member' };

export type JobDraftRow = {
  id: string;
  plan_id: string;
  version_id: string;
  member_id: string;
  identity: string;
  authoring_credential: JobAuthoringCredential | null;
  base_version_id: string | null;
  creates_plan: boolean;
  successor_id: string | null;
  prepare_hash: string | null;
  start_request_id: string | null;
  start_input: JobPrepareInput['input'] | null;
  start_at: Date | null;
  start_zone: string | null;
  focus_record_id: string | null;
  started_job_id: string | null;
  proposed_triggers: NonNullable<Extract<JobAuthoringInput, { kind: 'shared' }>['triggers']>;
  applied_triggers: Record<string, string>;
  routing_review: RoutingReview | null;
  slug: string;
  validation: JobVersion['validation'];
  approved_at: Date | null;
  withdrawn_at: Date | null;
  archived: boolean;
  cancelled_at: Date | null;
};

export async function findJobDraft(
  tx: Tx,
  workspaceId: string,
  match: { id: string } | { versionId: string } | { identity: string; key: string },
) {
  const condition =
    'id' in match
      ? tx`d.id=${match.id}`
      : 'versionId' in match
        ? tx`d.version_id=${match.versionId}`
        : tx`d.identity=${match.identity} and d.prepare_key=${match.key}`;
  const [row] = await tx<JobDraftRow[]>`
    select d.*,w.slug,v.validation-'artifact' as validation,v.approved_at,v.withdrawn_at,
      p.status='archived' as archived,s.id as successor_id
    from job_drafts d
    join job_plans p on p.workspace_id=d.workspace_id and p.id=d.plan_id
    join job_plan_versions v on v.workspace_id=d.workspace_id and v.plan_id=d.plan_id and v.id=d.version_id
    join workspaces w on w.id=d.workspace_id
    left join job_drafts s on s.workspace_id=d.workspace_id and s.predecessor_id=d.id
    where d.workspace_id=${workspaceId} and ${condition}`;
  return row;
}

export function jobDraftReference(row: JobDraftRow, publicOrigin?: string): JobDraftReference {
  const path = `/app/w/${encodeURIComponent(row.slug)}/jobs/drafts/${row.id}`;
  const validation = row.validation;
  return {
    draftId: row.id,
    planId: row.plan_id,
    versionId: row.version_id,
    validation: { status: validation.status, ...validationProblems(validation) },
    reviewPath: path,
    ...(publicOrigin ? { reviewUrl: new URL(path, publicOrigin).href } : {}),
  };
}

function validationProblems(validation: JobVersion['validation']) {
  if (validation.status !== 'invalid' || !Array.isArray(validation.problems)) return {};
  return {
    problems: validation.problems.slice(0, 20).flatMap((problem: unknown) => {
      const message =
        typeof problem === 'object' && problem && 'message' in problem ? problem.message : problem;
      return typeof message === 'string' ? [message.slice(0, 500)] : [];
    }),
  };
}

export function jobDraftState(row: JobDraftRow): JobDraftStatus['state'] {
  if (row.started_job_id) return 'started';
  if (row.successor_id) return 'superseded';
  if (row.withdrawn_at || row.archived || row.cancelled_at) return 'withdrawn';
  if (row.approved_at) return 'approved';
  return 'pending';
}

/** A routing replacement leaves its base version live until activation. */
export const draftCanActivate = (row: JobDraftRow, activeVersionId: string | null) =>
  activeVersionId === row.version_id ||
  (row.routing_review?.kind === 'replace' && activeVersionId === row.base_version_id);

/** An edit's review is stale once its plan's routing moves, until its version is live. */
export async function routingReviewStale(
  tx: Tx,
  workspaceId: string,
  draft: JobDraftRow,
  activeVersionId: string | null,
) {
  return (
    !!draft.routing_review &&
    activeVersionId !== draft.version_id &&
    draft.routing_review.digest !== (await currentRouting(tx, workspaceId, draft.plan_id)).digest
  );
}

export function draftStartInput(row: JobDraftRow): JobPrepareInput {
  if (!row.start_input) throw new Error('one-off draft is missing its Start input');
  return {
    expectedVersionId: row.version_id,
    ...(row.focus_record_id ? { focusRecordId: row.focus_record_id } : {}),
    ...startTiming(row),
    input: row.start_input,
  };
}

/** The member's own one-off, which only they can reuse or repeat. */
export async function ownedOneOff(
  tx: Tx,
  workspaceId: string,
  jobId: string,
  ownerId: string | null,
) {
  const [job] = await tx<
    { version_id: string; name: string; goal: string; completion_criteria: string }[]
  >`select j.version_id,v.name,v.goal,v.completion_criteria from jobs j
    join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    where j.workspace_id=${workspaceId} and j.id=${jobId} and j.plan_kind='one_off'
      and p.owner_user_id=${ownerId} and j.authority->>'principalUserId'=${ownerId}`;
  return job;
}

export function jobAuthoringDefinition(version: JobVersion): JobPlanAuthoring['definition'] {
  return {
    name: version.name,
    ...(version.description ? { description: version.description } : {}),
    goal: version.goal,
    completionCriteria: version.completion_criteria,
    source: version.source,
    inputSchema: version.input_schema,
    grantCeiling: jobGrantCeiling.parse(version.grant_ceiling),
    limits: version.limits,
    intentSteps: version.intent_steps,
    ...(version.record_action ? { recordAction: version.record_action } : {}),
    ...(version.rules ? { rules: version.rules } : {}),
  };
}
