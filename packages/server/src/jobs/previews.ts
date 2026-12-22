import { randomUUID } from 'node:crypto';
import {
  type Actor,
  type AutomationCallSample,
  JOB_CALL_OPERATION,
  JOB_CHECK_SECONDS,
  JOB_WHATSAPP_OPERATION,
  type JobPlan,
  type JobPreviewEvidence,
  type JobPreviewReport,
  type JobPreviewSample,
  jobReadRequestSchema,
} from '@retainer/shared';
import { isOAuthActorFor } from '../caller.js';
import { wakeAutomation } from '../db/automation-decisions.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { liveJobMember, lockJobMember } from '../job-runtime/authority.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import { resolveFamilyScope, restrictFamily } from '../job-runtime/family-fence.js';
import { type JobInput, type JobVersion, jsonSchema } from '../job-runtime/types.js';
import { recordMemberIds } from '../records/members.js';
import { keyed } from '../records/plan-data.js';
import { getRecord } from '../records/read.js';
import { getSchema } from '../schema/compiled.js';
import { findJobDraft, jobDraftState } from './drafts.js';
import { jobMembers } from './members.js';
import { lockJobFocus } from './sources.js';

type PreviewRow = {
  id: string;
  plan_id: string;
  version_id: string;
  requester_id: string;
  /** Null predates credential-bound reports. First-party requests use an empty client ID. */
  oauth_client: string | null;
  focus_record_id: string | null;
  input: JobInput;
  call_sample: AutomationCallSample | null;
  permissions: string[];
  attempt_id: string;
  attempts: number;
  status: JobPreviewReport['status'];
  evidence: JobPreviewEvidence | null;
  problems: string[];
};
type ReportRow = PreviewRow & { name: string; goal: string; completion_criteria: string };
type PreviewPlan = {
  kind: JobPlan['kind'];
  owner_user_id: string | null;
  active_version_id: string | null;
};

export function jobPreviewAccess(
  plan: PreviewPlan,
  version: Pick<JobVersion, 'id' | 'grant_ceiling'>,
  userId: string,
  admin: boolean,
) {
  if (plan.kind === 'one_off' && plan.owner_user_id !== userId) return null;
  if (
    admin ||
    plan.owner_user_id === userId ||
    version.grant_ceiling.triggerMember?.userId === userId
  )
    return 'details';
  return plan.active_version_id === version.id ? 'summary' : null;
}

function present(row: ReportRow): JobPreviewReport {
  const note = previewStopNote(row.evidence);
  return {
    id: row.id,
    planId: row.plan_id,
    versionId: row.version_id,
    name: row.name,
    goal: row.goal,
    completionCriteria: row.completion_criteria,
    focusRecordId: row.focus_record_id,
    permissions: row.permissions,
    status: row.status,
    evidence: row.evidence,
    problems: note ? [...row.problems, note] : row.problems,
  };
}

export async function createJobPreview(
  tx: Tx,
  workspaceId: string,
  requesterId: string,
  version: JobVersion,
  focusRecordId: string | null,
  input: JobInput,
  permissions: string[],
  oauthClient?: string,
  callSample?: AutomationCallSample,
) {
  const [row] = await tx<PreviewRow[]>`
    insert into job_previews(workspace_id,plan_id,version_id,requester_id,focus_record_id,input,permissions,oauth_client,call_sample)
    values(${workspaceId},${version.plan_id},${version.id},${requesterId},${focusRecordId},
      ${tx.json(input)},${tx.json(permissions)},${oauthClient ?? ''},${callSample ? tx.json(callSample) : null}) returning *`;
  if (!row) throw new Error('job preview insert returned no row');
  return present({
    ...row,
    name: version.name,
    goal: version.goal,
    completion_criteria: version.completion_criteria,
  });
}

export async function readJobPreview(
  tx: Tx,
  workspaceId: string,
  requesterId: string,
  planId: string,
  versionId: string,
  id: string,
  oauthClient?: string,
) {
  const [row] = await tx<ReportRow[]>`
    select p.*,v.name,v.goal,v.completion_criteria from job_previews p join job_plan_versions v
      on v.workspace_id=p.workspace_id and v.plan_id=p.plan_id and v.id=p.version_id
    where p.workspace_id=${workspaceId} and p.requester_id=${requesterId}
      and p.plan_id=${planId} and p.version_id=${versionId} and p.id=${id}
      ${oauthClient ? tx`and (p.oauth_client is null or p.oauth_client=${oauthClient})` : tx``}`;
  if (!row) throw notFound('job preview');
  return present(row);
}

type Claim = { id: string; attemptId: string; version: JobVersion; preview: JobPreviewSample };
type PreviewOutcome = { evidence: JobPreviewEvidence; problems?: string[] };
export const previewFailure = (code: string): PreviewOutcome => ({
  evidence: { status: 'failed', code, operations: [] },
});

const stopReasons = new Map<string, string>([
  ['agent.turn', 'Dry runs do not call the agent'],
  ['model.generate', 'Dry runs do not call a model'],
  [JOB_WHATSAPP_OPERATION, 'Dry runs do not send WhatsApp messages'],
  [JOB_CALL_OPERATION, 'Dry runs do not call anyone'],
  ...jobReadRequestSchema.shape.operation.options.map(
    (operation) => [operation, 'Dry runs read only the sample record'] as const,
  ),
]);

/**
 * Why a dry run stopped early, in words, or null. A dry run reads only the
 * sample record and performs nothing, so it stops at the first step that
 * needs a live result, and the steps after it do not run.
 */
export function previewStopNote(evidence: JobPreviewEvidence | null) {
  if (evidence?.status !== 'incomplete' || evidence.code !== 'requires_live_result') return null;
  const stop = evidence.operations.findLast(
    ({ disposition }) => disposition === 'requires_live_result',
  )?.operation;
  const reason = (stop && stopReasons.get(stop)) ?? 'Dry runs do not send, write or call tools';
  return `The dry run stopped at ${stop ?? 'a step that needs a live result'}. ${reason}, so the steps after it did not run.`;
}

async function finish(
  tx: Tx,
  workspaceId: string,
  id: string,
  attemptId: string,
  outcome: PreviewOutcome,
) {
  const [preview] = await tx<
    { version_id: string }[]
  >`update job_previews set status=${outcome.evidence.status},
    evidence=${tx.json(outcome.evidence)},problems=${tx.json(outcome.problems ?? [])},
    attempt_id=null,input=null,call_sample=null where workspace_id=${workspaceId} and id=${id}
    and status='running' and attempt_id=${attemptId} returning version_id`;
  if (!preview) return;
  // Only a draft still waits for its dry run. Trying a live plan changes nothing.
  const draft = await findJobDraft(tx, workspaceId, { versionId: preview.version_id });
  if (draft && jobDraftState(draft) === 'pending')
    await wakeAutomation(tx, workspaceId, preview.version_id);
}

async function sample(tx: Tx, workspaceId: string, row: PreviewRow, version: JobVersion) {
  const focus = await lockJobFocus(tx, workspaceId, row.focus_record_id);
  if (row.focus_record_id && focus !== row.focus_record_id) throw notFound('job preview focus');
  const [clock] = await tx<{ now: Date; time_zone: string }[]>`
    select clock_timestamp() as now,coalesce(settings->>'timeZone','UTC') as time_zone
    from workspaces where id=${workspaceId} and deletion_scheduled_at is null`;
  if (!clock) throw notFound('job preview workspace');
  const now = clock.now.toISOString();
  const context: JobPreviewSample['context'] = {
    job: {
      id: row.id,
      goal: version.goal,
      completionCriteria: version.completion_criteria,
      input: row.input,
      focusRecordId: focus,
      notes: {},
      timer: null,
      previous: focus ? { jobs: [], sends: [] } : null,
      sendAllowedAt: null,
    },
    run: { id: row.attempt_id, now, timeZone: clock.time_zone, finalReason: null },
    deliveries: [
      {
        id: row.id,
        kind: 'start',
        payload: {
          receiptId: row.id,
          ...(focus ? { focusRecordId: focus } : {}),
          ...(row.call_sample ? { sampleCall: row.call_sample } : {}),
        },
        receivedAt: now,
      },
    ],
    history: { items: [], nextCursor: null },
  };
  if (!focus) return { context };
  if (version.grant_ceiling.fence)
    await restrictFamily(
      tx,
      await resolveFamilyScope(tx, workspaceId, focus, version.grant_ceiling.fence),
    );
  const schema = await getSchema(tx, workspaceId);
  const record = await getRecord(tx, workspaceId, schema, focus);
  const object = schema.objectsByName.get(record.object);
  const readable = version.grant_ceiling.records.some(
    (grant) => grant.objectTypeId === object?.id && grant.operation === 'records.get',
  );
  if (!readable) return { context };
  const value = jsonSchema.parse(keyed(schema, record));
  if (Buffer.byteLength(JSON.stringify(value)) > 32 * 1024) return { context };
  const ids = recordMemberIds(schema, [record]);
  return {
    context,
    record: { object: record.object, id: focus, value },
    ...(ids.length ? { members: await jobMembers(tx, [...new Set(ids)]) } : {}),
  };
}

/** Claims and settles one bounded preview through the same private runner as validation. */
export async function processJobPreview(
  sql: Sql,
  workspaceId: string,
  execute: (claim: Claim) => Promise<PreviewOutcome>,
) {
  const claim = await inWorkspace(sql, workspaceId, async (tx) => {
    const [candidate] = await tx<Pick<PreviewRow, 'id' | 'requester_id'>[]>`
      select id,requester_id from job_previews where workspace_id=${workspaceId}
      and status in ('queued','running') and available_at<=clock_timestamp()
      order by available_at,id limit 1`;
    if (!candidate) return;
    await lockSchemaShared(tx, workspaceId);
    await lockJobMember(tx, workspaceId, candidate.requester_id);
    await lockJobConfiguration(tx, workspaceId);
    const [row] = await tx<PreviewRow[]>`
      update job_previews set status='running',attempt_id=${randomUUID()},attempts=attempts+1,
        available_at=clock_timestamp()+${JOB_CHECK_SECONDS + 15}*interval '1 second'
      where workspace_id=${workspaceId} and id=${candidate.id}
        and status in ('queued','running') and available_at<=clock_timestamp()
      returning *`;
    if (!row) return;
    const member = await liveJobMember(tx, workspaceId, row.requester_id);
    const [version] = await tx<(JobVersion & PreviewPlan & { created_by: Actor })[]>`
      select v.*,p.kind,p.owner_user_id,p.active_version_id from job_plan_versions v
      join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
      where v.workspace_id=${workspaceId} and v.id=${row.version_id}
      and v.withdrawn_at is null and p.status<>'archived'`;
    const draft = version && (await findJobDraft(tx, workspaceId, { versionId: row.version_id }));
    const ownDraft =
      version &&
      !version.approved_at &&
      (draft
        ? draft.member_id === row.requester_id
        : isOAuthActorFor(version.created_by, row.requester_id));
    const [grant] = row.oauth_client
      ? await tx<{ role: string; scopes: string[] }[]>`
        select role,scopes from retainer_token_access(${row.requester_id},${workspaceId},${row.oauth_client})`
      : [];
    const oauthScope = draft && jobDraftState(draft) === 'pending' ? 'write' : 'read';
    if (
      row.attempts > 2 ||
      !version ||
      !member ||
      member.role === 'viewer' ||
      (draft && (draft.successor_id || version.validation.status !== 'valid')) ||
      (row.oauth_client &&
        (!grant?.role ||
          (!grant.scopes.includes(oauthScope) && !grant.scopes.includes('admin')))) ||
      (!ownDraft && !jobPreviewAccess(version, version, row.requester_id, member.role === 'admin'))
    ) {
      await finish(
        tx,
        workspaceId,
        row.id,
        row.attempt_id,
        previewFailure(row.attempts > 2 ? 'preview_timeout' : 'preview_unavailable'),
      );
      return;
    }
    try {
      return {
        id: row.id,
        attemptId: row.attempt_id,
        version,
        preview: await sample(tx, workspaceId, row, version),
      } satisfies Claim;
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        (![404, 409].includes(error.status) && error.code !== 'job_family_fence')
      )
        throw error;
      await finish(tx, workspaceId, row.id, row.attempt_id, previewFailure(error.code));
      return;
    }
  });
  if (!claim) return false;
  const outcome = await execute(claim);
  await inWorkspace(sql, workspaceId, (tx) =>
    finish(tx, workspaceId, claim.id, claim.attemptId, outcome),
  );
  return true;
}
