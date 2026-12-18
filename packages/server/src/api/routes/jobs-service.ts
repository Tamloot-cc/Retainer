import {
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
import { jobExternalLabels } from '../../job-runtime/calls.js';
import { jobAccess } from '../../job-runtime/review.js';
import type { JobAccountBinding, JobGrantCeiling } from '../../job-runtime/types.js';
import { jobCapabilities } from '../../jobs/capabilities.js';
import type { Jobs } from '../../jobs/service.js';
import type { JobDraftTools } from '../../mcp/tools/jobs.js';
import {
  JobReads,
  jobAccountLabels,
  presentJobVersion,
  readJobTriggers,
} from '../../reads/jobs.js';
import { getSchema } from '../../schema/compiled.js';
import type { OutboundCalls } from '../../voice-agents/outbound.js';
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
  options: {
    catalog: RuntimeCatalog;
    model: boolean;
    agent: boolean;
    /** Phone calls: present when this deployment can place them. */
    calls?: { hangUp: OutboundCalls['hangUp'] };
    messages?: boolean;
    inboundCalls?: boolean;
  },
): JobsApi & JobDraftTools {
  const reads = new JobReads(sql);
  /** Ends the calls of a plan's jobs that a person just stopped. */
  const hangUp = async (caller: Caller, planId: string) => {
    await options.calls?.hangUp(caller.workspaceId, { planId });
  };
  async function getVersion(caller: Caller, planId: string, id: string) {
    const version = (await reads.plan(caller, planId)).versions.find((v) => v.id === id);
    if (!version) throw new AppError(404, 'not_found', 'job plan version not found');
    return version;
  }
  function accountLabels(caller: Caller, accounts: JobAccountBinding[], visible: boolean) {
    return inWorkspace(
      sql,
      caller.workspaceId,
      (tx) => jobAccountLabels(tx, caller.workspaceId, accounts, visible),
      caller.userId,
    );
  }
  /** A prepared start's accounts and its Access list, read in one transaction. */
  function preparedAccess(caller: Caller, bindings: JobAccountBinding[], grant: JobGrantCeiling) {
    return inWorkspace(
      sql,
      caller.workspaceId,
      async (tx) => {
        const accounts = await jobAccountLabels(tx, caller.workspaceId, bindings);
        return {
          accounts: accounts.map(({ label, provider }) => ({ label, provider })),
          access: jobAccess(
            await getSchema(tx, caller.workspaceId),
            grant,
            { accounts },
            await jobExternalLabels(tx, caller.workspaceId, grant),
          ),
        };
      },
      caller.userId,
    );
  }
  return {
    reuseContext: (caller, id) => service.reuseContext(caller, id),
    capabilities: (caller) => jobCapabilities(sql, caller, { ...options, calls: !!options.calls }),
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
      const { version, status, draft, currentRole, consentReviewDigest, ...review } =
        await service.reviewDraft(caller, id);
      const workspaceId = caller.workspaceId;
      const [accounts, presentation] = await Promise.all([
        // Another member's addresses show only to an admin, as on the plan page.
        accountLabels(
          caller,
          review.accounts,
          currentRole === 'admin' || review.member.id === caller.userId,
        ),
        inWorkspace(sql, workspaceId, async (tx) => ({
          schema: await getSchema(tx, workspaceId),
          externalLabels: await jobExternalLabels(
            tx,
            workspaceId,
            jobGrantCeiling.parse(version.grant_ceiling),
          ),
          triggers: await readJobTriggers(tx, workspaceId, draft.plan_id, currentRole === 'admin'),
          proposals: await Promise.all(
            draft.proposed_triggers.map(async (input, index) => {
              const base = { index, input, triggerId: draft.applied_triggers[index] ?? null };
              if (input.source.kind !== 'inbound_call') return base;
              const source = input.source;
              const [line] = await tx<
                { line: string; overlaps: boolean; conflicting_plan_id: string | null }[]
              >`
            select n.number as line,
              ${currentRole === 'admin'} and exists (
                select 1 from job_triggers t where t.workspace_id=l.workspace_id and t.plan_id<>${draft.plan_id}
                  and t.status='enabled' and t.source_kind='record_event'
                  and t.source_spec->>'objectTypeId'=${source.objectTypeId}) as overlaps,
              (select t.plan_id from job_triggers t where ${currentRole === 'admin'}
                and t.workspace_id=l.workspace_id and t.plan_id<>${draft.plan_id}
                and t.status='enabled' and t.source_kind='inbound_call'
                and t.source_spec->>'lineId'=l.id::text) as conflicting_plan_id
            from voice_agent_lines l join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
            where l.workspace_id=${workspaceId} and l.id=${source.lineId} and l.agent_id=${source.agentId}`;
              return {
                ...base,
                ...(line && { line: line.line, overlaps: line.overlaps }),
                ...(line?.conflicting_plan_id && { conflictingPlanId: line.conflicting_plan_id }),
              };
            }),
          ),
        })),
      ]);
      const labels = accounts.map(({ label }) => label);
      const presented = presentJobVersion(
        {
          ...version,
          grant_ceiling: jobGrantCeiling.parse(version.grant_ceiling),
          member_name: review.member.name,
          accounts,
        },
        review.kind,
        { ...caller, scopes: WORKSPACE_ROLE_SCOPES[currentRole] },
        presentation.schema,
        presentation.externalLabels,
      );
      return {
        ...status,
        ...review,
        accounts: labels,
        version: {
          ...presented,
          source: version.source,
          validation: status.validation,
          ...(presented.consent &&
            consentReviewDigest && {
              consent: { ...presented.consent, bindingDigest: consentReviewDigest },
            }),
        },
        baseVersionId: draft.base_version_id,
        startedJobId: draft.started_job_id,
        triggers: presentation.triggers,
        proposals: presentation.proposals,
      };
    },
    approveDraft: async (caller, id) => {
      const version = await service.approveDraft(caller, id);
      return { versionId: version.id };
    },
    publishDraft: async (caller, id, input) => {
      const version = await service.publishDraft(caller, id, input);
      return { versionId: version.id };
    },
    declineDraft: (caller, id) => service.declineDraft(caller, id),
    decideDraftAccess: (caller, id, action) => service.decideDraftAccess(caller, id, action),
    restoreVersion: (caller, plan, version, base, key) =>
      service.restoreVersion(caller, plan, version, base, key),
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
        name: null,
        description: null,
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
      const archived = await service.archive(caller, plan);
      await hangUp(caller, plan);
      if (caller.cli) return { id: archived.id, status: archived.status };
      return reads.plan(caller, plan);
    },
    pause: async (caller, plan, version, paused) => {
      await service.pause(caller, plan, version, paused);
      return reads.plan(caller, plan);
    },
    held: async (caller, plan, input) => {
      const changed = await service.held(caller, plan, input);
      await hangUp(caller, plan);
      return changed;
    },
    runNow: async (caller, plan, input, key) =>
      receipt(await service.runNow(caller, plan, input, key)),
    withdrawVersion: async (caller, plan, version) => {
      await service.withdrawVersion(caller, plan, version);
      await hangUp(caller, plan);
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
    previewTrigger: (caller, plan, source) => service.previewTrigger(caller, plan, source),
    planStats: (caller, plan) => service.planStats(caller, plan),
    planSweeps: (caller, plan, page) => service.planSweeps(caller, plan, page),
    controlPlanJobs: async (caller, plan, version, control) => {
      const changed = await service.controlPlanJobs(caller, plan, version, control);
      if (control === 'stop') await hangUp(caller, plan);
      return changed;
    },
    recordActions: (caller, objectTypeId) => reads.recordActions(caller, objectTypeId),
    prepareBulkStart: async (caller, planId, input) => {
      const prepared = await service.prepareBulkStart(caller, planId, input);
      const { accounts, access } = await preparedAccess(
        caller,
        prepared.accounts,
        prepared.version.grant_ceiling,
      );
      return {
        planId,
        versionId: prepared.version.id,
        approvalProof: prepared.approvalProof,
        scopeProof: prepared.scopeProof,
        name: prepared.version.name,
        description: prepared.version.description,
        goal: prepared.version.goal,
        completionCriteria: prepared.version.completion_criteria,
        instructions: prepared.version.source,
        records: prepared.records,
        member: { id: prepared.principalUserId, name: prepared.principalName },
        accounts,
        limits: prepared.version.limits,
        input: prepared.input,
        permissions: prepared.permissions,
        access,
      };
    },
    startBulk: (caller, planId, input, key) => service.startBulk(caller, planId, input, key),
    stageBulkStartReview: (caller, surface, planId, input) =>
      service.stageBulkStartReview(caller, surface, planId, input),
    declineBulkStartReview: (caller, planId, id) =>
      service.declineBulkStartReview(caller, planId, id),
    getBulkStartReview: (caller, planId, id) => service.getBulkStartReview(caller, planId, id),
    confirmBulkStartReview: (caller, planId, id, proof) =>
      service.confirmBulkStartReview(caller, planId, id, proof),
    preview: (caller, planId, versionId, input, surface = 'rest') =>
      service.preview(caller, planId, versionId, input, surface),
    getPreview: (caller, planId, versionId, id, surface = 'rest') =>
      service.getPreview(caller, planId, versionId, id, surface),
    prepare: async (caller, planId, input) => {
      const prepared = await service.prepareStart(caller, planId, input);
      const { accounts, access } = await preparedAccess(caller, prepared.accounts, prepared.grant);
      return {
        planId,
        versionId: prepared.versionId,
        approvalProof: prepared.approvalProof,
        name: prepared.name,
        description: prepared.description,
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
        ...(prepared.startAt && { startAt: prepared.startAt }),
        permissions: prepared.permissions,
        access,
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
    withdrawAnswer: (caller, id, receipt) => service.withdrawAnswer(caller, id, receipt),
    withdrawNote: (caller, job, receipt) => service.withdrawNote(caller, job, receipt),
    stop: async (caller, job) => {
      await service.stop(caller, job);
      await options.calls?.hangUp(caller.workspaceId, { jobId: job });
      return reads.job(caller, job);
    },
    acknowledgeMissedStart: async (caller, job) => {
      await service.acknowledgeMissedStart(caller, job);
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
