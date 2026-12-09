import {
  GOOGLE_CALENDAR_REGISTRATION_ID,
  inputSchema,
  JOB_SDK_VERSION,
  type JobPlanVersionInput,
  type JobStartReceipt,
  jobGrantCeiling,
  WORKSPACE_ROLE_SCOPES,
} from '@retainer/shared';
import type { Caller } from '../../caller.js';
import type { Sql } from '../../db/client.js';
import { inWorkspace } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import type { RuntimeCatalog } from '../../extension-runtime/availability.js';
import type { JobAccountBinding } from '../../job-runtime/types.js';
import { jobCapabilities } from '../../jobs/capabilities.js';
import type { Jobs } from '../../jobs/service.js';
import type { JobDraftTools } from '../../mcp/tools/jobs.js';
import { JobReads, presentJobVersion, readJobTriggers } from '../../reads/jobs.js';
import { getSchema } from '../../schema/compiled.js';
import type { JobsApi } from './jobs.js';

function toVersion(input: JobPlanVersionInput) {
  const schema = inputSchema.safeParse(input.inputSchema);
  if (!schema.success)
    throw new AppError(422, 'invalid_job_spec', 'the plan needs a supported input schema');
  return { ...input, inputSchema: schema.data, sdkVersion: String(JOB_SDK_VERSION) };
}

function receipt(row: Awaited<ReturnType<Jobs['start']>>): JobStartReceipt {
  if (!row.jobId || row.disposition !== 'started')
    throw new AppError(409, 'job_start_unavailable', 'this request did not start a job');
  return { jobId: row.jobId, receiptId: row.id };
}

export function createJobsApi(
  sql: Sql,
  service: Jobs,
  options: { catalog: RuntimeCatalog; model: boolean; agent: boolean },
): JobsApi & JobDraftTools {
  const reads = new JobReads(sql);
  async function getVersion(caller: Caller, planId: string, id: string) {
    const version = (await reads.plan(caller, planId)).versions.find((v) => v.id === id);
    if (!version) throw new AppError(404, 'not_found', 'job plan version not found');
    return version;
  }
  function accountLabels(caller: Caller, accounts: JobAccountBinding[]) {
    return inWorkspace(
      sql,
      caller.workspaceId,
      (tx) =>
        Promise.all(
          accounts.map(async (binding) => {
            const [row] = await tx<{ label: string | null }[]>`
          select case when i.registration_id=${GOOGLE_CALENDAR_REGISTRATION_ID} then cal.owner_email
            else a.identity end as label
          from extension_installations i
          left join extension_connections c on c.installation_id=i.id and c.workspace_id=i.workspace_id
            and c.id=${binding.connectionId} and c.owner_id=${binding.ownerId} and c.generation=${binding.generation}
          left join source_accounts a on a.workspace_id=c.workspace_id and a.id=c.source_account_id
          left join calendars cal on cal.workspace_id=a.workspace_id and cal.source_account_id=a.id
            and cal.connection_id=c.id and cal.owner_id=c.owner_id and cal.state<>'disconnected'
          where i.workspace_id=${caller.workspaceId} and i.id=${binding.installationId}`;
            return {
              provider: binding.provider,
              label:
                row?.label ??
                (binding.registrationId === GOOGLE_CALENDAR_REGISTRATION_ID
                  ? 'Google Calendar'
                  : binding.provider),
            };
          }),
        ),
      caller.userId,
    );
  }
  return {
    capabilities: (caller) => jobCapabilities(sql, caller, options),
    proposeDraft: async (caller, surface, draft, key) => {
      const { reference, legacy } = await service.proposeDraft(caller, surface, draft, key);
      return legacy ?? reference;
    },
    prepareDraft: async (caller, draft, key) =>
      (await service.proposeDraft(caller, 'rest', draft, key)).reference,
    authoringPlan: (caller, surface, planId, draftId) =>
      service.authoringPlan(caller, surface, planId, draftId),
    draftStatus: (caller, surface, id) => service.getDraftStatus(caller, surface, id),
    legacyDraftStatus: (caller, surface, planId, versionId) =>
      service.legacyDraftStatus(caller, surface, planId, versionId),
    reviewDraft: async (caller, id) => {
      const { version, status, draft, currentRole, ...review } = await service.reviewDraft(
        caller,
        id,
      );
      const workspaceId = caller.workspaceId;
      const [accounts, presentation] = await Promise.all([
        accountLabels(caller, review.accounts),
        inWorkspace(sql, workspaceId, async (tx) => ({
          schema: await getSchema(tx, workspaceId),
          triggers: await readJobTriggers(tx, workspaceId, draft.plan_id, currentRole === 'admin'),
        })),
      ]);
      const labels = accounts.map(({ label }) => label);
      const presented = presentJobVersion(
        {
          ...version,
          grant_ceiling: jobGrantCeiling.parse(version.grant_ceiling),
          member_name: review.member.name,
          account_labels: labels,
        },
        { ...caller, scopes: WORKSPACE_ROLE_SCOPES[currentRole] },
        presentation.schema,
      );
      return {
        ...status,
        ...review,
        accounts: labels,
        version: { ...presented, source: version.source, validation: status.validation },
        baseVersionId: draft.base_version_id,
        startedJobId: draft.started_job_id,
        triggers: presentation.triggers,
        proposals: draft.proposed_triggers.map((input, index) => ({
          index,
          input,
          triggerId: draft.applied_triggers[index] ?? null,
        })),
      };
    },
    approveDraft: async (caller, id) => {
      const version = await service.approveDraft(caller, id);
      return { versionId: version.id };
    },
    activateDraftTrigger: (caller, id, index) => service.activateDraftTrigger(caller, id, index),
    listPlans: (caller, page) => reads.listPlans(caller, page),
    plan: (caller, id) => reads.plan(caller, id),
    createPlan: async (caller, kind) => {
      const plan = await service.createPlan(caller, kind);
      if (!plan) throw new Error('job plan insert returned no row');
      return {
        id: plan.id,
        kind: plan.kind,
        status: plan.status,
        activeVersionId: null,
        goal: null,
        createdAt: plan.created_at.toISOString(),
      };
    },
    createVersion: async (caller, plan, input) => {
      const version = await service.createVersion(caller, plan, toVersion(input));
      if (!version) throw new Error('job plan version insert returned no row');
      return getVersion(caller, plan, version.id);
    },
    consent: async (caller, plan, version, digest) => {
      await service.consentVersion(caller, plan, version, digest);
      return getVersion(caller, plan, version);
    },
    withdrawConsent: async (caller, plan, version) => {
      await service.consentVersion(caller, plan, version, '', true);
    },
    approve: async (caller, plan, version, expected) => {
      await service.approveVersion(caller, plan, version, expected);
      return getVersion(caller, plan, version);
    },
    archive: async (caller, plan) => {
      await service.archive(caller, plan);
      return reads.plan(caller, plan);
    },
    pause: async (caller, plan, version, paused) => {
      await service.pause(caller, plan, version, paused);
      return reads.plan(caller, plan);
    },
    held: (caller, plan, input) => service.held(caller, plan, input),
    runNow: async (caller, plan, input, key) =>
      receipt(await service.runNow(caller, plan, input, key)),
    withdrawVersion: async (caller, plan, version) => {
      await service.withdrawVersion(caller, plan, version);
      return getVersion(caller, plan, version);
    },
    addTrigger: async (caller, id, input) => {
      const trigger = await service.createTrigger(caller, id, input);
      const saved = (await reads.plan(caller, id)).triggers.find(
        (entry) => entry.id === trigger?.id,
      );
      if (!saved) throw new Error('job trigger insert returned no row');
      return saved;
    },
    disableTrigger: (caller, plan, trigger) => service.disableTrigger(caller, plan, trigger),
    recordActions: (caller, objectTypeId) => reads.recordActions(caller, objectTypeId),
    prepareBulkStart: async (caller, planId, input) => {
      const prepared = await service.prepareBulkStart(caller, planId, input);
      return {
        planId,
        versionId: prepared.version.id,
        approvalProof: prepared.approvalProof,
        goal: prepared.version.goal,
        completionCriteria: prepared.version.completion_criteria,
        instructions: prepared.version.source,
        records: prepared.records,
        member: { id: prepared.principalUserId, name: prepared.principalName },
        accounts: await accountLabels(caller, prepared.accounts),
        limits: prepared.version.limits,
        input: prepared.input,
        permissions: prepared.permissions,
      };
    },
    startBulk: (caller, planId, input, key) => service.startBulk(caller, planId, input, key),
    stageBulkStartReview: (caller, surface, planId, input) =>
      service.stageBulkStartReview(caller, surface, planId, input),
    getBulkStartReview: (caller, planId, id) => service.getBulkStartReview(caller, planId, id),
    confirmBulkStartReview: (caller, planId, id, proof) =>
      service.confirmBulkStartReview(caller, planId, id, proof),
    preview: (caller, planId, versionId, input, surface = 'rest') =>
      service.preview(caller, planId, versionId, input, surface),
    getPreview: (caller, planId, versionId, id, surface = 'rest') =>
      service.getPreview(caller, planId, versionId, id, surface),
    prepare: async (caller, planId, input) => {
      const prepared = await service.prepareStart(caller, planId, input);
      const accounts = await accountLabels(caller, prepared.accounts);
      return {
        planId,
        versionId: prepared.versionId,
        approvalProof: prepared.approvalProof,
        goal: prepared.goal,
        completionCriteria: prepared.completionCriteria,
        source: prepared.source,
        focus: prepared.focusRecordId
          ? { id: prepared.focusRecordId, label: prepared.focusLabel }
          : null,
        member: {
          id: prepared.principalUserId,
          name: prepared.principalName,
        },
        accounts,
        limits: prepared.limits,
        input: prepared.input,
        permissions: prepared.permissions,
      };
    },
    start: async (caller, plan, input, key) =>
      receipt(await service.start(caller, plan, input, key)),
    startReceipt: async (caller, plan, key) => {
      const saved = await service.startReceipt(caller, plan, key);
      return saved ? receipt(saved) : null;
    },
    listJobs: (caller, query) => reads.listJobs(caller, query),
    job: (caller, id) => reads.job(caller, id),
    runs: (caller, id, page) => reads.runs(caller, id, page),
    actions: (caller, id, page) => reads.actions(caller, id, page),
    deliver: async (caller, job, text, key) => ({
      receiptId: (await service.note(caller, job, text, key)).id,
    }),
    answer: (caller, id, input) =>
      service.answer(
        caller,
        id,
        input.option ? { option: input.option } : { text: input.text ?? '' },
      ),
    stop: async (caller, job) => {
      await service.stop(caller, job);
      return reads.job(caller, job);
    },
    retry: async (caller, job) => {
      await service.retry(caller, job);
      return reads.job(caller, job);
    },
    retryAction: async (caller, job, action, input, key) => ({
      actionId: (await service.authorizeActionRetry(caller, job, action, input, key)).id,
    }),
  };
}
