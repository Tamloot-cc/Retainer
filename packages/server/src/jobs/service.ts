import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  type Actor,
  type AutomationCallSample,
  checkInputSchema,
  hasRoutingWork,
  inputSchema,
  JOB_CALL_OPERATION,
  JOB_PAGE_LINK_OPERATION,
  JOB_PLAN_LIVE_JOBS_MAX,
  JOB_RUNTIME_LIMITS,
  JOB_SDK_VERSION,
  JOB_SWEEP_DEFAULT_STARTS,
  JOB_WHATSAPP_OPERATION,
  type JobBulkPrepareInput,
  type JobBulkStartInput,
  type JobBulkStartReceipt,
  type JobDraftCard,
  type JobDraftInput,
  type JobDraftStatus,
  type JobFence,
  type JobHeldInput,
  type JobHeldResult,
  type JobPlan,
  type JobPlanAuthoring,
  type JobPlanJobsResult,
  type JobPlanStats,
  type JobPreviewInput,
  type JobRunNowInput,
  type JobSweep,
  type JobTriggerInput,
  type JobTriggerPreview,
  type JobTriggerSource,
  jobBulkPrepareInput,
  jobPlanRules,
  jobPlanVersionInput,
  jobRecordActionConfig,
  jobStartAt,
  sameActor,
  toolRoleSchema,
  WORKSPACE_ROLE_SCOPES,
  type WorkspaceRole,
} from '@retainer/shared';
import { z } from 'zod';
import {
  checkJobFilter,
  jobFilterClause,
  jobFilterObject,
  jobRules,
  resolveJobFilter,
  resolveTriggerMembers,
} from '../agents/rules.js';
import { liveJobCount, lockJobFocus, sweepQuery } from '../agents/sources.js';
import { jobToolBinding, jobToolReady, matchesJobTool } from '../agents/tool-contracts.js';
import { type BuildSurface, prepareAccess } from '../builds/service.js';
import { type Caller, oauthActorId } from '../caller.js';
import { agentPlan, planAgent } from '../db/agent-work.js';
import { requestAccessNotice } from '../db/automation-access.js';
import {
  automationDecisionAudience,
  combinedAutomationRequest,
  recordLiveParts,
  wakeSetup,
} from '../db/automation-decisions.js';
import {
  currentCliRole,
  recheckCliDataWrite,
  recheckCliDecisionWrite,
  redeemCliAction,
} from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import {
  inWorkspace,
  jsonValue,
  lockExtension,
  lockSchemaShared,
  type Tx,
  unlessRefused,
} from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { validateInput } from '../extension-runtime/queue.js';
import { ExtensionCatalog } from '../extensions/catalog.js';
import { installedTools } from '../extensions/tools.js';
import { requestHash } from '../idempotency.js';
import { isRuleRefusal, readAction, reserveActionReplacement } from '../job-runtime/actions.js';
import {
  checkJobAccount,
  checkLiveAuthority,
  liveJobMember,
  lockAuthorities,
  lockAuthority,
  lockJobMember,
} from '../job-runtime/authority.js';
import { currentJobVoice, jobExternalAccess, jobPageTitles } from '../job-runtime/calls.js';
import { isJobCliDecision, jobCliIdentity } from '../job-runtime/cli-access.js';
import { cronProblem, nextInZone } from '../job-runtime/cron.js';
import {
  appendJobInbox,
  createJob,
  deliveryRead,
  findLiveRecordJob,
  findReceipt,
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
  saveReceipt,
  withdrawJobDelivery,
} from '../job-runtime/delivery.js';
import { resolveFamilyScope } from '../job-runtime/family-fence.js';
import {
  type InboundCallSource,
  inboundLineProblem,
  inboundSource,
} from '../job-runtime/inbound-calls.js';
import { setPlanPause } from '../job-runtime/pause.js';
import {
  canEditJobPlan,
  controllablePlans,
  jobAccess,
  jobControlError,
  jobRetryError,
  jobReviewDigest,
  sharedVersionError,
  staleVersion,
} from '../job-runtime/review.js';
import {
  closeMissedStart,
  missedStart,
  startTimePassed,
  startTiming,
} from '../job-runtime/start-time.js';
import {
  closeJob,
  fenceJobRun,
  holdsWork,
  isLiveJob,
  jobClock,
  lockJob,
  requireRetiredJobsClosed,
  terminalConflict,
  wakeFailingJobs,
} from '../job-runtime/state.js';
import {
  type ActionRetry,
  ceilingSchema,
  type DeliveryReceipt,
  intentStepsSchema,
  type JobAccountBinding,
  type JobAction,
  type JobAnswer,
  type JobAuthority,
  type JobGrantCeiling,
  type JobValidation,
  type JobVersion,
  type JobView,
  type KeyMode,
  limitsSchema,
  liveJobStates,
  objectSchema,
  type PlanKind,
  type PreparedJobStart,
  type PrepareJobStart,
  type StartJob,
} from '../job-runtime/types.js';
import { workspaceTemplates } from '../job-runtime/whatsapp.js';
import { publishedPages } from '../pages/service.js';
import { getSchema } from '../schema/compiled.js';
import { readTrust, type TrustConnection, trustedCaller } from '../trust.js';
import { lockPhoneBudget } from '../voice-agent-runtime/phone-lock.js';
import { availableWhatsAppLines } from '../voice-agents/service.js';
import {
  closeBulkReview,
  confirmBulkReviewReceipt,
  loadBulkReview,
  saveBulkReview,
} from './bulk-reviews.js';
import {
  type JobTriggerSpec,
  jobConsentScope,
  jobPublicationRules,
  normalizeTrigger,
  reusableJobConsent,
  ruleScope,
  scopedJobDigest,
  withinJobConsent,
} from './consent.js';
import {
  draftCanActivate,
  draftStartInput,
  findJobDraft,
  type JobAuthoringCredential,
  type JobDraftRow,
  jobAuthoringDefinition,
  jobDraftReference,
  jobDraftState,
  ownedOneOff,
  routingReviewStale,
} from './drafts.js';
import { currentRouting, type RoutingReview, routingWork, staleRouting } from './edit-routing.js';
import { planTarget, planUndo } from './plan-target.js';
import {
  addsJobPower,
  directOneOff,
  jobPowerChanges,
  recordOnlyJob,
  withinTriggerPower,
} from './power.js';
import { createJobPreview, jobPreviewAccess, readJobPreview } from './previews.js';
import { authorityFor, dueWithJitter, JobSources, triggerAvailable } from './sources.js';
import { changedJobAccount } from './tool-contracts.js';

const sourceSchema = z.strictObject({
  name: jobPlanVersionInput.shape.name,
  description: jobPlanVersionInput.shape.description,
  goal: z.string().min(1).max(5000),
  completionCriteria: z.string().min(1).max(5000),
  source: z.string().min(1),
  sdkVersion: z.string().min(1).max(100).default(String(JOB_SDK_VERSION)),
  inputSchema,
  // Retainer fills in the named member's accounts (`accountBindings`); any given are replaced.
  grantCeiling: ceilingSchema.extend({
    tools: z
      .array(
        ceilingSchema.shape.tools.element
          .extend({ role: toolRoleSchema.nullable().optional() })
          .transform(({ role: _role, ...tool }) => tool),
      )
      .max(20),
    triggerMember: jobPlanVersionInput.shape.grantCeiling.shape.triggerMember,
  }),
  limits: limitsSchema,
  intentSteps: intentStepsSchema,
  recordAction: jobRecordActionConfig.optional(),
  rules: jobPlanRules.optional(),
});
async function jobNotice(tx: Tx, workspaceId: string, version: JobVersion, records: string[] = []) {
  const pages = await jobPageTitles(tx, workspaceId, version.grant_ceiling.pages);
  const tools = version.grant_ceiling.tools
    .filter((tool) => tool.effectClass === 'send')
    .map((tool) => tool.operation);
  const sends = [
    ...tools,
    ...(version.grant_ceiling.calls ? ['phone calls'] : []),
    ...(version.grant_ceiling.messages ? ['WhatsApp templates'] : []),
  ];
  const detail = [
    `${version.name}, version ${version.number} (${version.id}). ${version.goal}`,
    sends.length
      ? `Permitted sends: ${sends.join(', ')}. Up to ${version.limits.maxSends} per job. Recipients are selected by the plan at run time.`
      : 'This version has no permission to send.',
    ...(pages.length
      ? [
          `It may make links to these pages, which open for anyone who has the link: ${pages.map(({ id, title }) => `${title ?? 'a removed page'} (${id})`).join(', ')}.`,
        ]
      : []),
    records.length
      ? `Starting on ${records.length} records: ${records.join(', ')}.`
      : 'This approval starts no records. Future triggers may start jobs.',
  ].join('\n');
  return {
    kind: records.length ? 'Started jobs' : 'Approved job plan version',
    event: {
      type: 'approved_job_version' as const,
      name: version.name,
      version: version.number,
      id: version.id,
      goal: version.goal,
      tools,
      calls: !!version.grant_ceiling.calls,
      messages: !!version.grant_ceiling.messages,
      ...(pages.length ? { pages } : {}),
      maxSends: version.limits.maxSends,
      records,
    },
    undoPresentation: {
      kind: 'pause' as const,
      command: `retainer job-plan pause ${version.plan_id} --expected-version ${version.id}`,
    },
    workspacePath: `jobs/plans/${version.plan_id}`,
    detail,
    urgent: true,
  };
}

function changedJobVoice() {
  return conflict(
    'job_voice_changed',
    'The voice or number changed. Refresh capabilities and prepare the job again.',
  );
}

async function requireReviewedVoice(tx: Tx, workspaceId: string, version: JobVersion) {
  const calls = version.grant_ceiling.calls;
  if (!calls) return;
  const current = await currentJobVoice(tx, workspaceId, calls);
  if (!current || (calls.voiceVersionId && calls.voiceVersionId !== current))
    throw changedJobVoice();
}

async function requireTriggerMember(tx: Tx, workspaceId: string, version: JobVersion) {
  if (!(await triggerAvailable(tx, workspaceId, version)))
    throw conflict(
      'job_consent_required',
      'The named member and approved accounts must still be available.',
    );
}

async function requireInboundLine(
  tx: Tx,
  workspaceId: string,
  source: InboundCallSource,
  exactVersion = true,
) {
  const reason = await inboundLineProblem(tx, workspaceId, source, exactVersion);
  if (reason)
    throw conflict(
      reason,
      'The reviewed voice, line or record types changed. Refresh capabilities and prepare the follow-up again.',
    );
}

export type NewJobVersion = z.input<typeof sourceSchema>;
export type { JobTriggerSpec } from './consent.js';

type Plan = {
  id: string;
  kind: PlanKind;
  status: JobPlan['status'];
  owner_user_id: string | null;
  agent_id: string | null;
  active_version_id: string | null;
  created_at: Date;
};
type PreviewVersion = Pick<JobVersion, 'id' | 'grant_ceiling' | 'approved_at' | 'withdrawn_at'> & {
  created_by: Actor;
};
type AuthoringAccess = {
  userId: string;
  role: WorkspaceRole;
  identity: string;
  oauth?: string;
  cli?: NonNullable<Caller['cli']> | NonNullable<NonNullable<Caller['agent']>['cli']>;
  legacyChat?: boolean;
};
/** What draft ownership reads: the member, and the client identity when it is an OAuth client. */
type DraftOwner = Pick<AuthoringAccess, 'userId' | 'oauth'> & { identity?: string };
type JobPage = { limit?: number; cursor?: string };
type JobFilter = JobPage & { planId?: string; focusRecordId?: string; state?: JobView['state'] };
type Question = {
  id: string;
  job_id: string;
  recipient_user_id: string;
  options: string[] | null;
  closed_at: Date | null;
};
const conflict = (code: string, message: string) => new AppError(409, code, message);
/** A person's Start on a record the plan's stop rule matches (§10.1). */
const stopRuleConflict = (recordId: string | null) =>
  new AppError(409, 'job_stop_rule', 'the plan’s stop rule matches this record', { recordId });

const staleEditBase = () =>
  conflict('stale_version', 'the active version changed. Read it before preparing another edit.');

const requireUuid = z.uuid();
const keySchema = z.string().min(1).max(200);
const pageSize = (options: JobPage) => Math.min(100, Math.max(1, options.limit ?? 40));

function fieldError(message: string) {
  return new AppError(422, 'invalid_job_spec', message);
}

/** A fenced job cannot start without a live focus whose family resolves. */
async function checkFencedFocus(
  tx: Tx,
  workspaceId: string,
  focus: string | null,
  fence: JobFence | undefined,
) {
  if (!fence) return;
  if (!focus) throw fieldError('a fenced job needs a focus record');
  await resolveFamilyScope(tx, workspaceId, focus, fence);
}

export { jobReviewDigest } from '../job-runtime/review.js';

function normalizeVersion(input: unknown) {
  const parsed = sourceSchema.safeParse(input);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .slice(0, 5)
      .map(({ path, message }) => `${path.join('.') || 'version'}: ${message}`);
    throw fieldError(`the plan version is invalid: ${problems.join('; ')}`.slice(0, 1000));
  }
  if (Buffer.byteLength(parsed.data.source) > JOB_RUNTIME_LIMITS.sourceBytes)
    throw fieldError('plan source exceeds 512 KiB');
  const version = parsed.data;
  try {
    checkInputSchema(version.inputSchema);
  } catch (error) {
    throw fieldError(String(error));
  }
  if (version.inputSchema.type !== 'object') throw fieldError('job input schema must be an object');
  const toolNames = version.grantCeiling.tools.map(({ operation }) => operation);
  if (new Set(toolNames).size !== toolNames.length)
    throw fieldError('a tool may be granted only once in a plan version');
  const sends = new Set([
    JOB_CALL_OPERATION,
    JOB_WHATSAPP_OPERATION,
    ...version.grantCeiling.tools
      .filter(({ effectClass }) => effectClass === 'send')
      .map(({ operation }) => operation),
  ]);
  for (const [step, { scope, operation }] of Object.entries(version.intentSteps))
    if (scope !== 'job' && sends.has(operation))
      throw fieldError(`step "${step}" sends with ${operation}, so it must use job scope`);
  const missing = Object.entries(version.intentSteps).flatMap(([step, { operation }]) => {
    const grant = missingGrant(version.grantCeiling, operation);
    return grant ? [`step "${step}" uses ${operation}, which needs ${grant}`] : [];
  });
  if (missing.length)
    throw fieldError(
      `${missing.slice(0, 5).join('; ')}. Add the grant, or remove the step`.slice(0, 1000),
    );
  return version;
}

/** The part of the grant a declared step needs and does not have, or false. */
function missingGrant(grant: z.infer<typeof sourceSchema>['grantCeiling'], operation: string) {
  const granted = (entries: { operation: string }[]) =>
    entries.some((entry) => entry.operation === operation);
  switch (operation) {
    case JOB_CALL_OPERATION:
      return !grant.calls && 'grantCeiling.calls';
    case JOB_WHATSAPP_OPERATION:
      return !grant.messages && 'grantCeiling.messages';
    case JOB_PAGE_LINK_OPERATION:
      return !grant.pages && 'grantCeiling.pages';
    case 'agent.turn':
    case 'model.generate':
      return !grant.model && 'grantCeiling.model: true';
    case 'records.upsert':
    case 'records.patch':
    case 'records.remember':
      return !granted(grant.records) && `${operation} in grantCeiling.records`;
    default:
      return !granted(grant.tools) && 'that tool in grantCeiling.tools';
  }
}

/** Refuses a draft's version now, before anything saves it. */
export function checkDraftVersion(version: JobDraftInput['version']) {
  return normalizeVersion({ ...version, sdkVersion: String(JOB_SDK_VERSION) });
}

function normalizedStartInput(version: Pick<JobVersion, 'input_schema'>, input: unknown) {
  const normalized = objectSchema.parse(input);
  validateInput(inputSchema.parse(version.input_schema), normalized);
  if (Buffer.byteLength(JSON.stringify(normalized)) > 65536)
    throw fieldError('job input exceeds 65536 bytes');
  return normalized;
}

function bulkInput(input: JobBulkPrepareInput) {
  const parsed = jobBulkPrepareInput.parse({
    expectedVersionId: input.expectedVersionId,
    recordIds: input.recordIds,
    input: input.input,
  });
  const recordIds = [...new Set(parsed.recordIds)].sort();
  if (recordIds.length !== parsed.recordIds.length)
    throw fieldError('select each record only once');
  return { ...parsed, recordIds };
}

function matchApproval(provided: string | undefined, expected: string) {
  return (
    !!provided &&
    /^[a-f0-9]{64}$/.test(provided) &&
    timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'))
  );
}

function requireSharedVersion(plan: Plan, versionId: string, statuses: readonly Plan['status'][]) {
  const error = sharedVersionError(plan, versionId, statuses);
  if (error) throw error;
}

/** Jobs with an error that no run is trying already. */
const retryable = (tx: Tx) => tx`failing_since is not null and state<>'running'`;

export class Jobs {
  readonly sources: JobSources;
  private readonly secret: string | Buffer;
  constructor(
    private readonly sql: Sql,
    private readonly options: {
      catalog?: RuntimeCatalog;
      approvalSecret?: string | Buffer;
      publicOrigin?: string;
    } = {},
  ) {
    this.secret = options.approvalSecret ?? randomBytes(32);
    this.sources = new JobSources(sql);
  }

  private async human(tx: Tx, caller: Caller, scope: 'read' | 'write' | 'admin') {
    if (caller.trusted) return this.trustedMember(tx, caller, scope);
    const check = caller.person?.check;
    if (
      caller.actor.type !== 'user' ||
      caller.agent ||
      !caller.userId ||
      caller.staff ||
      check?.kind !== 'session'
    )
      throw forbidden('a signed-in workspace member must make this job control decision');
    await lockSchemaShared(tx, caller.workspaceId);
    await lockJobMember(tx, caller.workspaceId, caller.userId);
    const [access] = await tx<
      { role: string; user_id: string }[]
    >`select role,user_id from retainer_session_access(${check.token},${caller.workspaceId})`;
    if (access?.user_id !== caller.userId || !access.role)
      throw forbidden('the job control session has ended');
    if (
      (scope === 'admin' && access.role !== 'admin') ||
      (scope === 'write' && !['admin', 'editor'].includes(access.role))
    )
      throw forbidden('the workspace role cannot make this job control decision');
    return {
      userId: caller.userId,
      admin: access.role === 'admin',
      canWrite: access.role === 'admin' || access.role === 'editor',
      credential: requestHash(['session', check.token]),
    };
  }

  /** A trusted agent's person, for this transaction only (agent-trust spec 11). */
  private async trustedMember(tx: Tx, caller: Caller, scope: 'read' | 'write' | 'admin') {
    const member = caller.userId && (await liveJobMember(tx, caller.workspaceId, caller.userId));
    if (!member || !caller.userId || (scope === 'admin' && member.role !== 'admin'))
      throw forbidden('the workspace role cannot make this job control decision');
    return {
      userId: caller.userId,
      admin: member.role === 'admin',
      canWrite: member.role !== 'viewer',
      credential: requestHash(['member', caller.userId]),
    };
  }

  /** Browser review stays on human(). Only explicitly opted-in controls use this admission. */
  private async controlMember(
    tx: Tx,
    caller: Caller,
    scope: 'read' | 'write' | 'admin',
    ordinary = false,
  ) {
    const cli = caller.trusted ? undefined : jobCliIdentity(caller);
    if (!cli) return { ...(await this.human(tx, caller, scope)), cli: undefined, role: undefined };
    const agentWrite =
      ordinary &&
      caller.actor.type === 'agent' &&
      caller.actor.id === `cli:${cli.loginId}` &&
      caller.scopes.includes('write');
    if (scope !== 'read' && (ordinary ? !agentWrite : !isJobCliDecision(caller, cli)))
      throw forbidden('this job control needs a first-party CLI write credential');
    await lockSchemaShared(tx, caller.workspaceId);
    await lockJobMember(tx, caller.workspaceId, cli.userId);
    const role = await currentCliRole(tx, caller.workspaceId, cli);
    const canWrite = role === 'admin' || role === 'editor';
    if (!role || (scope === 'admin' && role !== 'admin') || (scope === 'write' && !canWrite))
      throw forbidden('the CLI login cannot make this job control decision');
    // CLI job-level controls act on owned jobs. Plan-level admin decisions are separate.
    return { userId: cli.userId, admin: scope === 'admin', canWrite, cli, role };
  }

  private async plan(
    tx: Tx,
    caller: Caller,
    planId: string,
    admin = false,
    userId = caller.userId,
  ) {
    const [plan] = await tx<
      Plan[]
    >`select * from job_plans where workspace_id=${caller.workspaceId} and id=${requireUuid.parse(planId)}
      and kind<>'agent'`;
    if (!plan || (plan.kind === 'one_off' && userId !== plan.owner_user_id && !admin))
      throw notFound('job plan');
    return plan;
  }

  private async version(tx: Tx, workspaceId: string, planId: string, versionId: string) {
    const [version] = await tx<
      (JobVersion & { created_by: Actor })[]
    >`select * from job_plan_versions where workspace_id=${workspaceId}
      and plan_id=${planId} and id=${requireUuid.parse(versionId)}`;
    if (!version) throw notFound('job plan version');
    return version;
  }

  private checkEditor(plan: Plan, userId: string) {
    if (!canEditJobPlan(plan, userId, true))
      throw forbidden('this plan requires its human approver');
  }

  async createPlan(caller: Caller, kind: PlanKind) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { userId } = await this.human(tx, caller, 'write');
      return this.insertPlan(tx, caller, kind, userId);
    });
  }

  private async insertPlan(
    tx: Tx,
    caller: Caller,
    kind: PlanKind,
    userId: string,
    agentId: string | null = null,
  ) {
    if (agentId && (await agentPlan(tx, caller.workspaceId, agentId)))
      throw conflict(
        'agent_has_work',
        'This agent already has its own plan. Edit that plan, or archive it first.',
      );
    const [plan] = await tx<
      Plan[]
    >`insert into job_plans(workspace_id,kind,owner_user_id,agent_id,created_by)
      values(${caller.workspaceId},${kind},${kind === 'one_off' ? userId : null},${agentId},${tx.json(jsonValue(caller.actor))}) returning *`;
    if (!plan) throw new Error('job plan insert returned no row');
    return plan;
  }

  async createVersion(caller: Caller, planId: string, input: unknown) {
    const version = normalizeVersion(input);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { userId, admin } = await this.human(tx, caller, 'write');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const plan = await this.plan(tx, caller, planId, admin);
      this.checkEditor(plan, userId);
      return this.insertVersion(tx, caller, plan, version);
    });
  }

  private async insertVersion(
    tx: Tx,
    caller: Caller,
    plan: Plan,
    version: ReturnType<typeof normalizeVersion>,
  ) {
    if (plan.status === 'archived') throw conflict('job_plan_archived', 'the plan is archived');
    const schema = await getSchema(tx, caller.workspaceId);
    if (
      version.grantCeiling.records.some((op) => !schema.visibleObjectIds.includes(op.objectTypeId))
    )
      throw fieldError('the plan grants an unavailable record type');
    const fence = version.grantCeiling.fence;
    if (plan.agent_id && !fence)
      throw fieldError(
        'an agent’s own plan needs grantCeiling.fence, so each assignment reaches only its own person: {family: []}, or the relation fields that lead to their family',
      );
    if (
      fence &&
      ![...schema.objectsById.values()].some(
        (object) =>
          schema.visibleObjectIds.includes(object.id) &&
          (!version.recordAction || object.id === version.recordAction.objectTypeId) &&
          fence.family.every((key) =>
            object.activeFields.some(
              (field) =>
                field.key === key && field.type === 'relation' && field.settings.targetObjectId,
            ),
          ),
      )
    )
      throw fieldError('family fields must be active relations on the focus object');
    if (fence?.calendarEntryField) {
      const object = schema.fieldOwners.get(fence.calendarEntryField);
      const field = object?.fieldsById.get(fence.calendarEntryField);
      if (
        !object ||
        !schema.entityTypeIds.includes(object.id) ||
        field?.status !== 'active' ||
        field.type !== 'text'
      )
        throw fieldError(
          'the calendar entry field must be an active text field on a record object',
        );
    }
    if (plan.kind === 'one_off' && version.grantCeiling.triggerMember)
      throw fieldError('a one-off version cannot run from a trigger');
    if (
      version.recordAction &&
      (plan.kind !== 'shared' ||
        !schema.visibleObjectIds.includes(version.recordAction.objectTypeId))
    )
      throw fieldError('record actions require a shared plan and a visible record type');
    const calls = version.grantCeiling.calls;
    const voiceVersionId = calls && (await currentJobVoice(tx, caller.workspaceId, calls));
    if (calls && !voiceVersionId)
      throw fieldError(
        'calls needs a published voice with an outbound greeting and an assigned phone number',
      );
    if (calls?.voiceVersionId && calls.voiceVersionId !== voiceVersionId) throw changedJobVoice();
    const messages = version.grantCeiling.messages;
    if (messages) {
      const catalog = this.options.catalog ?? new ExtensionCatalog().runtime;
      const [line, templates] = await Promise.all([
        availableWhatsAppLines(tx, caller.workspaceId, catalog, messages.numberId),
        workspaceTemplates(tx, caller.workspaceId, messages.templates),
      ]);
      if (!line.length || templates.length !== messages.templates.length)
        throw fieldError(
          'messages needs an available WhatsApp line and registered workspace templates',
        );
    }
    const pages = version.grantCeiling.pages;
    if (pages) {
      const published = await publishedPages(tx, schema, pages);
      const missing = pages.filter((id) => !published.some((page) => page.id === id));
      if (missing.length)
        throw fieldError(
          `pages takes published pages from get_job_capabilities.pages, and these are not: ${missing.join(', ')}`,
        );
    }
    const stopWhen = version.rules?.stopWhen;
    const stop = stopWhen && {
      ...stopWhen,
      filter: await resolveJobFilter(tx, schema, stopWhen.objectTypeId, stopWhen.filter),
    };
    if (stop) await checkJobFilter(tx, caller.workspaceId, schema, stop.objectTypeId, stop.filter);
    // The named member's accounts come from their connections now, not from the payload.
    const { triggerMember: named, ...grant } = version.grantCeiling;
    const grantCeiling: JobGrantCeiling = named
      ? {
          ...grant,
          triggerMember: {
            userId: named.userId,
            accounts: await this.accountBindings(
              tx,
              caller.workspaceId,
              grant.tools,
              named.userId,
              { lock: false },
            ),
          },
        }
      : grant;
    if (calls && voiceVersionId) grantCeiling.calls = { ...calls, voiceVersionId };
    const rules =
      version.rules && Object.keys(version.rules).length
        ? { ...version.rules, ...(stop ? { stopWhen: stop } : {}) }
        : null;
    const [saved] = await tx<
      JobVersion[]
    >`insert into job_plan_versions(workspace_id,plan_id,number,name,description,goal,completion_criteria,
        source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,record_action,rules,created_by)
        values(${caller.workspaceId},${plan.id},(select coalesce(max(number),0)+1 from job_plan_versions where plan_id=${plan.id}),
        ${version.name},${version.description ?? null},${version.goal},${version.completionCriteria},${version.source},${createHash('sha256').update(version.source).digest('hex')},${version.sdkVersion},
        ${tx.json(jsonValue(version.inputSchema))},${tx.json(jsonValue(version.intentSteps))},${tx.json(jsonValue(grantCeiling))},${tx.json(jsonValue(version.limits))},
        ${version.recordAction ? tx.json(version.recordAction) : null},${rules ? tx.json(jsonValue(rules)) : null},${tx.json(jsonValue(caller.actor))}) returning *`;
    if (!saved) throw new Error('job plan version insert returned no row');
    return saved;
  }

  /** Locks and checks the member a builder or agent surface acts for. */
  private async proposer(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    userId: string,
    denied: string,
  ) {
    await lockSchemaShared(tx, caller.workspaceId);
    await lockJobMember(tx, caller.workspaceId, userId);
    await prepareAccess(tx, caller, surface, true);
    const member = await liveJobMember(tx, caller.workspaceId, userId);
    if (!member || member.role === 'viewer') throw forbidden(denied);
    return member;
  }

  async authoringAccess(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    write = false,
  ): Promise<AuthoringAccess> {
    const { person, workspaceId } = caller;
    if (
      !person ||
      caller.staff ||
      caller.apiKey ||
      caller.run ||
      caller.installation ||
      caller.recorder ||
      caller.agent?.task
    )
      throw forbidden('job authoring needs a workspace member');
    const userId = person.id;
    const memberIdentity = `member:${userId}`;
    await lockSchemaShared(tx, workspaceId);
    await lockJobMember(tx, workspaceId, userId);
    // Trust was read in this transaction, which holds the switch until it commits.
    if (caller.trusted) {
      const member = await liveJobMember(tx, workspaceId, userId);
      if (!member || member.role === 'viewer')
        throw forbidden('the workspace role cannot author jobs');
      return { userId, role: member.role, identity: memberIdentity };
    }
    if (surface === 'mcp' && person.check.kind === 'oauth') {
      const { subject, workspace, client } = person.check;
      if (
        workspace !== workspaceId ||
        subject !== userId ||
        caller.connectedBy !== userId ||
        caller.actor.type !== 'agent' ||
        caller.actor.id !== oauthActorId(client, userId)
      )
        throw forbidden('job authoring needs a workspace-bound OAuth connection');
      const scope = write ? 'write' : 'read';
      const role = await this.oauthAuthoringRole(tx, workspaceId, userId, client, scope);
      if (!role || !(caller.scopes.includes(scope) || caller.scopes.includes('admin')))
        throw forbidden('the OAuth connection no longer has access to author jobs');
      return {
        userId,
        role,
        identity: `oauth:${requestHash(client)}:${userId}`,
        oauth: client,
      };
    }
    if (surface === 'chat') {
      const binding = caller.agent;
      if (!binding || (person.check.kind !== 'agent' && person.check.kind !== 'cli'))
        throw forbidden('job authoring needs an interactive chat turn');
      if (write && !caller.scopes.includes('write') && !caller.scopes.includes('admin'))
        throw forbidden('the chat cannot author jobs');
      await prepareAccess(tx, caller, surface, true);
      const [chat] = await tx<{ legacy: boolean }[]>`
        select not tools @> '[{"name":"get_job_plan_for_edit"}]'::jsonb as legacy
        from agent_sessions where workspace_id=${workspaceId} and id=${binding.sessionId}
          and client=${binding.cli ? 'cli' : 'web'}
          and (tools @> '[{"name":"prepare_job"}]'::jsonb or tools @> '[{"name":"prepare_automation"}]'::jsonb)`;
      const member = await liveJobMember(tx, workspaceId, userId);
      if (!chat || !member || (write && member.role === 'viewer'))
        throw forbidden('the interactive chat cannot author jobs');
      return {
        userId,
        role: member.role,
        identity: memberIdentity,
        cli: binding.cli,
        legacyChat: chat.legacy,
      };
    }
    if (surface === 'rest') {
      const { canWrite, admin, cli, role } = await this.controlMember(tx, caller, 'read');
      if (write && !canWrite) throw forbidden('the workspace role cannot author jobs');
      return {
        userId,
        role: role ?? (admin ? 'admin' : canWrite ? 'editor' : 'viewer'),
        identity: memberIdentity,
        cli,
      };
    }
    throw forbidden('this credential cannot author jobs');
  }

  private ownsDraft(draft: JobDraftRow, access: DraftOwner) {
    return (
      draft.member_id === access.userId && (!access.oauth || draft.identity === access.identity)
    );
  }

  private async draftStatus(
    tx: Tx,
    workspaceId: string,
    draft: JobDraftRow,
    access?: DraftOwner,
  ): Promise<JobDraftStatus> {
    const successor = draft.successor_id
      ? await findJobDraft(tx, workspaceId, { id: draft.successor_id })
      : undefined;
    return {
      ...jobDraftReference(draft, this.options.publicOrigin),
      state: jobDraftState(draft),
      ...startTiming(draft),
      ...(successor && (!access || this.ownsDraft(successor, access))
        ? { successor: jobDraftReference(successor, this.options.publicOrigin) }
        : {}),
    };
  }

  async authoringPlan(
    caller: Caller,
    surface: BuildSurface,
    planId: string,
    draftId?: string,
  ): Promise<JobPlanAuthoring> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const access = await this.authoringAccess(tx, caller, surface, surface === 'mcp');
      await lockJobConfiguration(tx, caller.workspaceId);
      const plan = await this.plan(tx, caller, planId, false, access.userId);
      const draft = draftId
        ? await findJobDraft(tx, caller.workspaceId, { id: draftId })
        : undefined;
      if (
        draftId &&
        (!draft ||
          draft.plan_id !== planId ||
          !this.ownsDraft(draft, access) ||
          jobDraftState(draft) !== 'pending')
      )
        throw notFound('pending job draft');
      if (plan.status === 'archived' || access.role === 'viewer')
        throw forbidden('the workspace role cannot edit this plan');
      const versionId = draft?.version_id ?? plan.active_version_id;
      if (!versionId) throw notFound('editable job plan version');
      const version = await this.version(tx, caller.workspaceId, planId, versionId);
      return {
        planId,
        activeVersionId: plan.active_version_id,
        versionId,
        definition: jobAuthoringDefinition(version),
      };
    });
  }

  /** Private context for generalizing an owner's one-off in interactive Chat. */
  reuseContext(caller: Caller, jobId: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { userId } = await this.authoringAccess(tx, caller, 'chat', true);
      const job = await ownedOneOff(tx, caller.workspaceId, jobId, userId);
      if (!job) throw notFound('job');
      return { name: job.name, goal: job.goal, completionCriteria: job.completion_criteria };
    });
  }

  /** The candidate and its exact review reference commit together. */
  proposeDraft(caller: Caller, surface: BuildSurface, draft: JobDraftInput, key?: string) {
    return inWorkspace(this.sql, caller.workspaceId, (tx) =>
      this.proposeDraftInTransaction(tx, caller, surface, draft, { key }),
    );
  }

  async proposeDraftInTransaction(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    draft: JobDraftInput,
    options: {
      key?: string | undefined;
      /** The caller rechecks CLI access, and any of the member's credentials may revise. */
      portable?: boolean;
      expectedRoutingDigest?: string;
      replaceClosed?: boolean;
      /** A server-reserved line for a staged new Voice, checked on joint publication. */
      pendingVoiceProposal?: string;
      /** The agent a new plan belongs to (automation-agents §9.2). */
      agentId?: string;
    } = {},
  ) {
    const { workspaceId } = caller;
    const version = checkDraftVersion(draft.version);
    const legacyPlan = draft.kind === 'shared' ? draft.planId : undefined;
    const target = draft.kind === 'shared' ? draft.target : undefined;
    if (legacyPlan && (target || draft.revisesDraftId))
      throw fieldError('use an explicit edit target to revise a draft');
    const prepareKey = options.key === undefined ? null : keySchema.parse(options.key);
    const hash = prepareKey ? requestHash(draft) : null;
    const admitted = await this.authoringAccess(tx, caller, surface, true);
    await lockJobConfiguration(tx, workspaceId, true);
    const access = await this.authoringAccess(tx, caller, surface, true);
    if (!options.portable) await recheckCliDataWrite(tx, workspaceId, admitted.cli);
    if (prepareKey) {
      const existing = await findJobDraft(tx, workspaceId, {
        identity: access.identity,
        key: prepareKey,
      });
      if (existing) {
        if (existing.prepare_hash !== hash)
          throw conflict(
            'idempotency_key_reused',
            'this preparation key was used for a different job draft',
          );
        return { reference: jobDraftReference(existing, this.options.publicOrigin) };
      }
    }
    const predecessor = draft.revisesDraftId
      ? await findJobDraft(tx, workspaceId, { id: draft.revisesDraftId })
      : undefined;
    if (
      draft.revisesDraftId &&
      (!predecessor ||
        (options.portable
          ? predecessor.member_id !== access.userId
          : !this.ownsDraft(predecessor, access)))
    )
      throw notFound('job draft');
    const planId = target?.planId ?? legacyPlan ?? predecessor?.plan_id;
    if (
      predecessor &&
      (planId !== predecessor.plan_id ||
        (draft.kind === 'one_off') !== !!predecessor.start_request_id)
    )
      throw fieldError('a refinement must keep the previous draft plan and kind');
    const plan = planId
      ? await this.plan(tx, caller, planId, false, access.userId)
      : await this.insertPlan(tx, caller, draft.kind, access.userId, options.agentId);
    if (plan.kind !== draft.kind) throw fieldError('the draft must match the plan kind');
    if (
      predecessor &&
      jobDraftState(predecessor) !== 'pending' &&
      !(
        options.replaceClosed &&
        jobDraftState(predecessor) === 'withdrawn' &&
        plan.status !== 'archived'
      )
    ) {
      const status = await this.draftStatus(tx, workspaceId, predecessor, access);
      throw new AppError(
        409,
        'job_draft_closed',
        `this draft is ${status.state}`,
        status.successor ? { successor: status.successor } : undefined,
      );
    }
    const createsPlan = predecessor?.creates_plan ?? !planId;
    if (draft.kind === 'shared' && planId && !target && !predecessor && access.role !== 'admin')
      throw forbidden('Open the shared plan’s edit review to prepare changes.');
    if (target && !plan.active_version_id && access.role !== 'admin' && !predecessor)
      throw notFound('live shared plan');
    if (target && target.expectedActiveVersionId !== plan.active_version_id) throw staleEditBase();
    if (
      predecessor &&
      draft.kind === 'shared' &&
      !target &&
      predecessor.base_version_id !== plan.active_version_id
    )
      throw staleEditBase();
    const isOneOff = draft.kind === 'one_off';
    const startInput = isOneOff
      ? normalizedStartInput({ input_schema: version.inputSchema }, draft.input)
      : null;
    const focus =
      isOneOff && draft.focusRecordId
        ? await lockJobFocus(tx, workspaceId, draft.focusRecordId)
        : null;
    if (isOneOff && draft.focusRecordId && !focus) throw notFound('job focus');
    if (isOneOff) await checkFencedFocus(tx, workspaceId, focus, version.grantCeiling.fence);
    const isEdit = draft.kind === 'shared' && planId && !!plan.active_version_id;
    const routing = draft.kind === 'shared' ? draft.routing : undefined;
    const current = isEdit ? await currentRouting(tx, workspaceId, plan.id) : undefined;
    if (options.expectedRoutingDigest && current?.digest !== options.expectedRoutingDigest)
      throw staleRouting();
    if (routing && !isEdit) throw fieldError('routing applies to edits of live shared plans');
    if (isEdit && draft.kind === 'shared' && draft.triggers !== undefined)
      throw fieldError('use routing.replace to review changed rules on a live plan');
    const decided = routing ?? predecessor?.routing_review;
    const routingReview: RoutingReview | null = current
      ? {
          digest: current.digest,
          kind: decided?.kind ?? 'preserve',
          ...(decided && 'pending' in decided && { pending: decided.pending }),
        }
      : null;
    if (
      !target &&
      predecessor?.routing_review &&
      current?.digest !== predecessor.routing_review.digest
    )
      throw staleRouting();
    const proposed =
      draft.kind !== 'shared' || routing?.kind === 'preserve'
        ? []
        : routing?.kind === 'replace'
          ? routing.triggers
          : (draft.triggers ?? predecessor?.proposed_triggers ?? []);
    // Stored with member IDs, so what is approved is what the rule later matches.
    const schema = await getSchema(tx, workspaceId);
    const triggers: typeof proposed = [];
    for (const rule of proposed)
      triggers.push({ ...rule, source: await resolveTriggerMembers(tx, schema, rule.source) });
    if (routingReview?.kind === 'replace' && !triggers.length)
      throw fieldError('a routing replacement needs at least one proposed rule');
    const preserved = routingReview?.kind === 'preserve' ? current?.triggers : undefined;
    if (
      version.grantCeiling.fence &&
      (preserved ?? triggers).some(({ source }) => source.kind === 'schedule' && !source.records)
    )
      throw fieldError('a fenced schedule needs a record sweep');
    const inbound = inboundSource(triggers) ?? inboundSource(preserved);
    if (inbound) {
      const rules = preserved ?? triggers;
      if (rules.length !== 1 || version.recordAction)
        throw fieldError(
          'a call follow-up needs a dedicated plan without other triggers or a record button',
        );
      if (rules[0]?.mode !== 'start' || rules[0].keyMode !== 'record')
        throw fieldError('a call follow-up starts one job per contact');
      if (!version.grantCeiling.triggerMember)
        throw fieldError('a call follow-up needs a member to act for');
      if (options.pendingVoiceProposal !== inbound.voiceVersionId)
        await requireInboundLine(tx, workspaceId, inbound, !preserved);
    }
    const saved = await this.insertVersion(tx, caller, plan, version);
    const requestId = isOneOff ? randomUUID() : null;
    const timing = isOneOff && draft.startAt ? jobStartAt.parse(draft.startAt) : undefined;
    if (timing && new Date(timing.at) <= (await jobClock(tx))) throw startTimePassed();
    const credential: JobAuthoringCredential = access.oauth
      ? { kind: 'oauth', clientId: access.oauth }
      : access.cli
        ? { kind: 'cli', loginId: access.cli.loginId }
        : { kind: 'member' };
    const [inserted] = await tx<{ id: string }[]>`
        insert into job_drafts(workspace_id,plan_id,version_id,prepared_by,member_id,identity,authoring_credential,
          base_version_id,creates_plan,predecessor_id,prepare_key,prepare_hash,start_request_id,
          start_input,focus_record_id,start_at,start_zone,proposed_triggers,routing_review)
        values(${workspaceId},${plan.id},${saved.id},${tx.json(jsonValue(caller.actor))},${access.userId},
          ${access.identity},${tx.json(credential)},${plan.active_version_id},${createsPlan},${predecessor?.id ?? null},${prepareKey},
          ${hash},${requestId},${startInput ? tx.json(startInput) : null},${focus},
          ${timing?.at ?? null},${timing?.timeZone ?? null},
          ${tx.json(triggers)},${routingReview ? tx.json(routingReview) : null}) returning id`;
    if (!inserted) throw new Error('job draft insert returned no row');
    const review = await findJobDraft(tx, workspaceId, { id: inserted.id });
    if (!review) throw new Error('job draft disappeared');
    const reference = jobDraftReference(review, this.options.publicOrigin);
    const legacy: JobDraftCard | undefined =
      access.legacyChat && !timing
        ? requestId
          ? { kind: 'job_start', planId: plan.id, requestId, start: draftStartInput(review) }
          : {
              kind: 'job_plan',
              planId: plan.id,
              versionId: saved.id,
              name: saved.name,
              goal: saved.goal,
              ...(draft.kind === 'shared' && draft.triggers ? { triggers: draft.triggers } : {}),
            }
        : undefined;
    return { reference, legacy };
  }

  async cancelAutomationDraft(tx: Tx, workspaceId: string, id: string, ownerId: string) {
    const draft = await findJobDraft(tx, workspaceId, { id });
    if (!draft || draft.member_id !== ownerId) return;
    await tx`update job_drafts set cancelled_at=coalesce(cancelled_at,clock_timestamp())
      where workspace_id=${workspaceId} and id=${id}`;
    await tx`update job_plan_versions set withdrawn_at=coalesce(withdrawn_at,clock_timestamp())
      where workspace_id=${workspaceId} and id=${draft.version_id} and approved_at is null`;
  }

  async getDraftStatus(caller: Caller, surface: BuildSurface, draftId: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const access = await this.authoringAccess(tx, caller, surface);
      const draft = await findJobDraft(tx, caller.workspaceId, { id: draftId });
      if (!draft || !this.ownsDraft(draft, access)) throw notFound('job draft');
      return this.draftStatus(tx, caller.workspaceId, draft, access);
    });
  }

  async legacyDraftStatus(
    caller: Caller,
    surface: BuildSurface,
    planId: string,
    versionId: string,
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const access = await this.authoringAccess(tx, caller, surface);
      const draft = await findJobDraft(tx, caller.workspaceId, { versionId });
      if (draft && (draft.plan_id !== planId || !this.ownsDraft(draft, access)))
        throw notFound('job plan version');
      const version = await this.version(tx, caller.workspaceId, planId, versionId);
      if (!draft && !sameActor(caller.actor, version.created_by))
        throw notFound('job plan version');
      const plan = await this.plan(tx, caller, planId, false, access.userId);
      if (plan.status === 'archived') return { status: 'archived' };
      if (draft?.successor_id) return { status: 'superseded' };
      if (version.withdrawn_at) return { status: 'withdrawn' };
      return {
        status: version.validation.status,
        ...(version.validation.status === 'invalid'
          ? { problems: version.validation.problems }
          : {}),
      };
    });
  }

  async reviewDraft(caller: Caller, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'read');
      const { workspaceId } = caller;
      await lockJobConfiguration(tx, workspaceId);
      const draft = await findJobDraft(tx, workspaceId, { id });
      if (!draft) throw notFound('job draft');
      const plan = await this.plan(tx, caller, draft.plan_id, false, identity.userId);
      const version = await this.version(tx, workspaceId, plan.id, draft.version_id);
      const named = version.grant_ceiling.triggerMember;
      const own = draft.member_id === identity.userId;
      if (
        !own &&
        !(plan.kind === 'shared' && (identity.admin || named?.userId === identity.userId))
      )
        throw notFound('job draft');
      const status = await this.draftStatus(
        tx,
        workspaceId,
        draft,
        identity.admin ? undefined : { userId: identity.userId },
      );
      const principal = named?.userId ?? draft.member_id;
      const member = await liveJobMember(tx, workspaceId, principal);
      const [focus] = draft.focus_record_id
        ? await tx<{ label: string | null }[]>`select label from records
          where workspace_id=${workspaceId} and id=${draft.focus_record_id}`
        : [];
      const [started] = draft.started_job_id
        ? await tx<Pick<JobView, 'authority'>[]>`select authority from jobs
          where workspace_id=${workspaceId} and id=${draft.started_job_id}`
        : [];
      const routeStale = await routingReviewStale(tx, workspaceId, draft, plan.active_version_id);
      const ready =
        !routeStale && status.state === 'pending' && status.validation.status === 'valid';
      // Approving a shared plan's version moves its live jobs to it (§10.3).
      const liveJobs = plan.kind === 'shared' ? await liveJobCount(tx, workspaceId, plan.id) : 0;
      const publicationRules = await jobPublicationRules(tx, workspaceId, plan.id, draft);
      const scope =
        named && ready && (await jobConsentScope(tx, workspaceId, version, publicationRules));
      const [journey] = await tx<
        { id: string; can_decide: boolean; undo_revision: string | null }[]
      >`select a.id,
        case when a.owner_id=${identity.userId} and a.undone_at is null
          then a.undo->>'expectedRevision' end as undo_revision,
        ${automationDecisionAudience(tx, identity.userId, identity.admin)} as can_decide
        from automation_requests a where a.workspace_id=${workspaceId}
        and a.job_draft_id=${draft.id} and a.journey and a.cancelled_at is null`;
      const reusable = !!(scope && (await reusableJobConsent(tx, workspaceId, version, scope)));
      const publisherBlocker =
        plan.kind === 'shared' && ready
          ? await this.linkedVoiceBlocker(
              tx,
              workspaceId,
              version,
              named?.userId ?? identity.userId,
            )
          : undefined;
      const comparisonId = routeStale ? plan.active_version_id : draft.base_version_id;
      const previous = comparisonId && (await this.version(tx, workspaceId, plan.id, comparisonId));
      return {
        version,
        status,
        draft,
        liveJobs,
        ...(publisherBlocker && { publisherBlocker }),
        reusableConsent: reusable,
        ...(journey?.can_decide && { automationRequestId: journey.id }),
        // Only the person who asked for a change can undo it.
        canUndo:
          !!journey?.undo_revision &&
          identity.canWrite &&
          journey.undo_revision === (await planTarget(tx, workspaceId, plan.id)).revision,
        canDecline:
          status.state === 'pending' &&
          identity.canWrite &&
          this.canDeclineDraft(draft, plan.kind, identity),
        ...(journey &&
          previous && {
            newPower: [
              ...jobPowerChanges(previous, version),
              ...(previous.consent_withdrawn_at
                ? [{ code: 'consent_again' as const, text: 'Account access needs consent again' }]
                : []),
              ...(draft.routing_review?.kind === 'replace' &&
              (await this.routingAddsPower(tx, workspaceId, draft, previous))
                ? [
                    {
                      code: 'start_rule' as const,
                      text: 'New or changed start rule audience or frequency',
                    },
                  ]
                : []),
            ],
          }),
        consentReviewDigest: scope ? scopedJobDigest(jobReviewDigest(version), scope) : null,
        consentRequest: version.consent_declined_at
          ? ('declined' as const)
          : version.consent_requested_by && !version.consented_by
            ? ('requested' as const)
            : null,
        currentRole: identity.admin
          ? ('admin' as const)
          : identity.canWrite
            ? ('editor' as const)
            : ('viewer' as const),
        kind: plan.kind,
        activeVersionId: plan.active_version_id,
        stale:
          routeStale ||
          (plan.kind === 'shared' &&
            status.state === 'pending' &&
            draft.base_version_id !== plan.active_version_id),
        ...(draft.routing_review && {
          routing: {
            kind: draft.routing_review.kind,
            pending: draft.routing_review.pending,
            work: await routingWork(tx, workspaceId, plan.id),
          },
        }),
        member: { id: principal, name: member?.user_name ?? principal },
        accounts: started?.authority.accounts ?? named?.accounts ?? [],
        start: draft.start_request_id
          ? {
              requestId: draft.start_request_id,
              input: draftStartInput(draft),
              focusLabel: focus?.label ?? null,
            }
          : null,
        canStart: plan.kind === 'one_off' && own && identity.canWrite && ready,
        canApprove:
          plan.kind === 'shared' &&
          identity.canWrite &&
          (own || identity.admin) &&
          ready &&
          !publisherBlocker &&
          draft.base_version_id === plan.active_version_id,
        canActivate:
          identity.canWrite &&
          (own || identity.admin) &&
          status.state === 'approved' &&
          !routeStale &&
          draftCanActivate(draft, plan.active_version_id),
        canPreview:
          ready &&
          identity.canWrite &&
          (own || identity.admin || named?.userId === identity.userId),
      };
    });
  }

  restoreVersion(
    caller: Caller,
    planId: string,
    versionId: string,
    baseVersionId: string,
    key?: string,
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await this.human(tx, caller, 'write');
      const plan = await this.plan(tx, caller, planId);
      if (plan.kind !== 'shared' || plan.status === 'archived') throw notFound('shared job plan');
      const previous = await this.version(tx, caller.workspaceId, planId, versionId);
      if (!previous.approved_at || previous.withdrawn_at || versionId === baseVersionId)
        throw notFound('previous published version');
      const definition = jobAuthoringDefinition(previous);
      if (definition.grantCeiling.calls) {
        const { voiceVersionId: _historical, ...calls } = definition.grantCeiling.calls;
        definition.grantCeiling.calls = calls;
      }
      const { reference } = await this.proposeDraftInTransaction(
        tx,
        caller,
        'rest',
        {
          kind: 'shared',
          target: { planId, expectedActiveVersionId: baseVersionId },
          version: definition,
        },
        { key },
      );
      return reference;
    });
  }

  async prepareAutomationRestore(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    planId: string,
    versionId: string,
    baseVersionId: string,
  ) {
    const previous = await this.version(tx, caller.workspaceId, planId, versionId);
    if (!previous.approved_at || previous.withdrawn_at || versionId === baseVersionId)
      throw notFound('previous published version');
    const definition = jobAuthoringDefinition(previous);
    if (definition.grantCeiling.calls) {
      const { voiceVersionId: _historical, ...calls } = definition.grantCeiling.calls;
      definition.grantCeiling.calls = calls;
    }
    return this.proposeDraftInTransaction(
      tx,
      caller,
      surface,
      {
        kind: 'shared',
        target: { planId, expectedActiveVersionId: baseVersionId },
        version: definition,
      },
      { portable: true },
    );
  }

  async recordValidation(
    workspaceId: string,
    planId: string,
    versionId: string,
    validation: Exclude<JobValidation, { status: 'pending' }>,
    attempt?: number,
  ) {
    if (validation.status === 'valid') {
      const artifact = validation.artifact;
      if (
        !artifact ||
        artifact.sourceDigest !== validation.sourceDigest ||
        String(artifact.sdkVersion) !== validation.sdkVersion ||
        !/^[a-f0-9]{64}$/.test(artifact.sdkDigest) ||
        Buffer.byteLength(artifact.javascript) > JOB_RUNTIME_LIMITS.compiledBytes ||
        createHash('sha256').update(artifact.javascript).digest('hex') !== artifact.compiledDigest
      ) {
        throw fieldError(
          'validation must include the compiled artifact for this exact source and SDK',
        );
      }
    }
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const draft =
        validation.status === 'valid'
          ? await findJobDraft(tx, workspaceId, { versionId })
          : undefined;
      const journey = draft && (await this.journeyOrigin(tx, workspaceId, draft));
      if (draft && journey) {
        await lockSchemaShared(tx, workspaceId);
        await lockJobMember(tx, workspaceId, draft.member_id);
        await this.lockAutomationGrant(tx, workspaceId, draft.id);
        await lockJobConfiguration(tx, workspaceId, true);
      }
      const [row] = await tx<
        JobVersion[]
      >`update job_plan_versions set validation=${tx.json(jsonValue(validation))}
        where workspace_id=${workspaceId} and plan_id=${planId} and id=${versionId} and source_digest=${validation.sourceDigest}
        and sdk_version=${validation.sdkVersion} and validation->>'status'='pending' and approved_at is null and withdrawn_at is null
        and (${attempt ?? null}::int is null or (job_plan_versions.validation->>'attempt')::int=${attempt ?? null}) returning *`;
      if (row) {
        const applied =
          draft && journey && (await this.applyCheckedDraft(tx, workspaceId, draft.id));
        await wakeSetup(tx, workspaceId, { versionId });
        return applied ? this.version(tx, workspaceId, planId, versionId) : row;
      }
      const prior = await this.version(tx, workspaceId, planId, versionId);
      if (requestHash(prior.validation) === requestHash(validation)) return prior;
      throw staleVersion();
    });
  }

  /** Who saved the open journey request behind this draft, if there is one. */
  private async journeyOrigin(tx: Tx, workspaceId: string, draft: JobDraftRow) {
    const [request] = await tx<{ origin: Actor }[]>`select origin from automation_requests
      where workspace_id=${workspaceId} and job_draft_id=${draft.id}
        and owner_id=${draft.member_id} and journey and cancelled_at is null`;
    return request?.origin;
  }

  /** The caller holds the configuration lock; reread what could change while waiting for it. */
  private async applyCheckedDraft(tx: Tx, workspaceId: string, draftId: string) {
    const draft = await findJobDraft(tx, workspaceId, { id: draftId });
    const origin = draft && (await this.journeyOrigin(tx, workspaceId, draft));
    if (!origin) return;
    const member = await liveJobMember(tx, workspaceId, draft.member_id);
    if (!member || member.role === 'viewer') return;
    return unlessRefused(tx, (sp) =>
      this.applyAdmittedAutomationDraft(
        sp,
        {
          workspaceId,
          actor: origin,
          userId: draft.member_id,
          scopes: WORKSPACE_ROLE_SCOPES[member.role],
        },
        draft,
      ),
    );
  }

  async claimValidation(workspaceId: string) {
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const [version] = await tx<
        (JobVersion & { validation: { status: 'pending'; attempt: number } })[]
      >`with candidate as (
          select v.id from job_plan_versions v join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
          where v.workspace_id=${workspaceId} and v.validation->>'status'='pending'
            and v.approved_at is null and v.withdrawn_at is null and p.status<>'archived'
            -- An agent's version is checked by the agents worker.
            and v.definition is null
            and coalesce((v.validation->>'nextCheckAt')::timestamptz,'-infinity')<=clock_timestamp()
          order by v.created_at,v.id limit 1 for update of v skip locked
        ) update job_plan_versions v set validation=jsonb_build_object('status','pending',
          'attempt',coalesce((v.validation->>'attempt')::int,0)+1,'nextCheckAt',clock_timestamp()+interval '1 minute')
        from candidate where v.id=candidate.id returning v.*`;
      return version;
    });
  }

  private requireValidated(version: JobVersion) {
    if (
      version.withdrawn_at ||
      version.validation.status !== 'valid' ||
      version.validation.sourceDigest !== version.source_digest ||
      version.validation.sdkVersion !== version.sdk_version
    )
      throw conflict(
        'job_version_unvalidated',
        'validate the exact plan source and SDK version before approval',
      );
  }

  /**
   * The member's account for each granted tool. Preparing a version reads
   * them without extension locks, since it already holds the job
   * configuration lock and consent checks them again under the locks.
   */
  private async accountBindings(
    tx: Tx,
    workspaceId: string,
    tools: JobGrantCeiling['tools'],
    userId: string,
    {
      lock = true,
      unconnected = (extension: string) =>
        conflict(
          'job_authority_lost',
          `the member who runs this plan must connect their ${extension} account first`,
        ),
    }: { lock?: boolean; unconnected?: (extension: string) => AppError } = {},
  ): Promise<JobAccountBinding[]> {
    if (!tools.length) return [];
    if (!this.options.catalog)
      throw conflict('job_tools_unavailable', 'the jobs extension catalog is unavailable');
    const registrations = [...new Set(tools.map((tool) => tool.registrationId))].sort();
    if (lock) for (const id of registrations) await lockExtension(tx, workspaceId, id, true);
    const installed = await installedTools(tx, this.options.catalog);
    const accounts = new Map<string, JobAccountBinding>();
    for (const grant of tools) {
      const tool = installed.find((item) => jobToolReady(item) && matchesJobTool(item, grant));
      if (!tool)
        throw conflict(
          'job_tool_changed',
          'a tool is unavailable or differs from its approved contract',
        );
      const [connection] =
        tool.connection === 'member'
          ? await tx<{ id: string; generation: number }[]>`
        select id,generation from extension_connections where workspace_id=${workspaceId} and installation_id=${tool.installationId}
          and owner_id=${userId} and state='active'`
          : [];
      if (tool.connection === 'member' && !connection) throw unconnected(tool.extension);
      const binding = jobToolBinding(tool, connection, userId);
      if (!(await checkJobAccount(tx, workspaceId, binding, tool.effect)))
        throw conflict('job_authority_lost', 'an approved tool account cannot be used');
      const prior = accounts.get(binding.registrationId);
      if (prior && requestHash(prior) !== requestHash(binding))
        throw fieldError('one plan cannot use two bindings of the same extension');
      accounts.set(binding.registrationId, binding);
    }
    return [...accounts.values()].sort((a, b) => a.registrationId.localeCompare(b.registrationId));
  }

  async consentVersion(
    caller: Caller,
    planId: string,
    versionId: string,
    digest: string,
    withdraw = false,
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { userId } = await this.human(tx, caller, 'write');
      const version = await this.version(tx, caller.workspaceId, planId, versionId);
      const named = version.grant_ceiling.triggerMember;
      if (!named || named.userId !== userId)
        throw forbidden('the named member must decide consent');
      if (!withdraw) {
        const [publisher] = await tx<{ member_id: string }[]>`select d.member_id from job_drafts d
          join automation_requests a on a.workspace_id=d.workspace_id and a.job_draft_id=d.id
          where d.workspace_id=${caller.workspaceId} and d.version_id=${versionId} and a.journey and a.cancelled_at is null`;
        if (publisher) await lockJobMember(tx, caller.workspaceId, publisher.member_id);
        const accountChanged = (provider: string) =>
          conflict(
            'job_account_changed',
            `your ${provider} account changed after this plan was prepared (it was reconnected, disconnected or replaced). Connect it if needed, then prepare the plan again.`,
          );
        const accounts = await this.accountBindings(
          tx,
          caller.workspaceId,
          version.grant_ceiling.tools,
          userId,
          { unconnected: accountChanged },
        );
        // Releases upgrade on their own and jobs use the installed one, so only the account counts.
        const changed = changedJobAccount(named.accounts, accounts);
        if (changed) throw accountChanged(changed);
      }
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const review = await findJobDraft(tx, caller.workspaceId, { versionId });
      const current = await this.version(tx, caller.workspaceId, planId, versionId);
      if (withdraw) {
        if (current.consented_by !== userId) throw staleVersion();
        const root = current.consent_source_id ?? current.id;
        await tx`update job_plan_versions set consent_withdrawn_at=coalesce(consent_withdrawn_at,clock_timestamp())
          where workspace_id=${caller.workspaceId} and plan_id=${planId} and consented_by=${userId}
            and (id=${root} or consent_source_id=${root})`;
      } else {
        const plan = await this.plan(tx, caller, planId);
        if (
          review &&
          (review.successor_id ||
            review.cancelled_at ||
            (review.base_version_id !== plan.active_version_id &&
              versionId !== plan.active_version_id) ||
            (await routingReviewStale(tx, caller.workspaceId, review, plan.active_version_id)))
        )
          throw staleVersion();
        const scope = review
          ? await jobConsentScope(
              tx,
              caller.workspaceId,
              version,
              await jobPublicationRules(tx, caller.workspaceId, planId, review),
            )
          : null;
        const versionDigest = jobReviewDigest(current);
        if (
          digest !== (scope && scopedJobDigest(versionDigest, scope)) &&
          !(digest === versionDigest && !scope?.zone)
        )
          throw staleVersion();
        await this.saveConsent(tx, caller.workspaceId, current, userId, scope, null);
        // A setup already on its way live finishes by itself, after the same checks.
        const waiting = review && (await wakeSetup(tx, caller.workspaceId, { versionId }, true));
        if (review && !waiting && current.consent_requested_by) {
          const [journey] =
            await tx`select id from automation_requests where workspace_id=${caller.workspaceId}
            and job_draft_id=${review.id} and journey and cancelled_at is null`;
          if (journey) {
            // The owner's decision stands even when the draft cannot go live now.
            const publisher = await liveJobMember(tx, caller.workspaceId, review.member_id);
            if (publisher && publisher.role !== 'viewer')
              await unlessRefused(tx, (sp) =>
                this.publishCandidateInTransaction(
                  sp,
                  caller,
                  { userId: review.member_id, admin: false },
                  { draftId: review.id },
                  { pendingWork: review.routing_review?.pending ?? 'drain' },
                ),
              );
          }
        }
      }
      return this.version(tx, caller.workspaceId, planId, versionId);
    });
  }

  private async saveConsent(
    tx: Tx,
    workspace: string,
    version: JobVersion,
    member: string,
    scope: JobVersion['consent_scope'],
    source: string | null,
  ) {
    if (version.consent_declined_at)
      throw conflict('job_access_declined', 'The account owner declined access.');
    if (version.consented_by && !version.consent_withdrawn_at) return;
    const [saved] = await tx`update job_plan_versions set consented_by=${member},
      consented_at=clock_timestamp(),consent_digest=${jobReviewDigest(version)},
      consent_scope=${scope ? tx.json(scope) : null},consent_source_id=${source}
      where workspace_id=${workspace} and id=${version.id} and withdrawn_at is null and consent_withdrawn_at is null
      returning id`;
    if (!saved) throw staleVersion();
  }

  /** Declines a draft nobody has decided yet. Nothing that is live changes. */
  async declineDraft(caller: Caller, draftId: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const workspace = caller.workspaceId;
      await lockJobConfiguration(tx, workspace, true);
      const draft = await findJobDraft(tx, workspace, { id: draftId });
      if (!draft) throw notFound('job draft');
      const plan = await this.plan(tx, caller, draft.plan_id, false, identity.userId);
      if (!this.canDeclineDraft(draft, plan.kind, identity)) throw notFound('job draft');
      if (await combinedAutomationRequest(tx, workspace, { draftId }))
        throw conflict(
          'automation_combined_decision',
          'Decline the phone agent and after-call automation together.',
        );
      if (jobDraftState(draft) !== 'pending')
        throw conflict('job_draft_decided', 'This was already decided or replaced.');
      await tx`update job_drafts set cancelled_at=clock_timestamp()
        where workspace_id=${workspace} and id=${draft.id}`;
      await tx`update job_plan_versions set withdrawn_at=clock_timestamp(),
        withdrawn_by=${tx.json(jsonValue(caller.actor))}
        where workspace_id=${workspace} and id=${draft.version_id} and approved_at is null`;
      await tx`update automation_requests set cancelled_at=clock_timestamp(),
        revision=${randomUUID()},updated_at=clock_timestamp()
        where workspace_id=${workspace} and job_draft_id=${draft.id} and cancelled_at is null`;
    });
  }

  private canDeclineDraft(
    draft: JobDraftRow,
    kind: string,
    identity: { userId: string; admin: boolean },
  ) {
    return draft.member_id === identity.userId || (kind === 'shared' && identity.admin);
  }

  async decideDraftAccess(caller: Caller, draftId: string, action: 'request' | 'decline') {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const workspace = caller.workspaceId;
      await lockJobConfiguration(tx, workspace, true);
      const draft = await findJobDraft(tx, workspace, { id: draftId });
      if (!draft) throw notFound('job draft');
      const plan = await this.plan(tx, caller, draft.plan_id);
      const version = await this.version(tx, workspace, plan.id, draft.version_id);
      const owner = version.grant_ceiling.triggerMember?.userId;
      if (!owner || plan.kind !== 'shared') throw notFound('shared account access');
      if (
        draft.base_version_id !== plan.active_version_id ||
        draft.successor_id ||
        draft.cancelled_at ||
        (await routingReviewStale(tx, workspace, draft, plan.active_version_id))
      )
        throw staleVersion();
      this.requireValidated(version);
      if (version.consented_by || version.approved_at)
        throw conflict('job_access_decided', 'Access has already been decided.');
      if (action === 'request') {
        if (owner === identity.userId || (!identity.admin && draft.member_id !== identity.userId))
          throw forbidden('The publisher can request access from another account owner.');
        if (version.consent_declined_at)
          throw conflict('job_access_declined', 'The account owner declined access.');
        await this.requestOwnerConsent(tx, caller, draft, owner);
      } else {
        if (owner !== identity.userId || !version.consent_requested_by)
          throw forbidden('The requested account owner can decline access.');
        await tx`update job_plan_versions set consent_declined_at=coalesce(consent_declined_at,clock_timestamp())
          where workspace_id=${workspace} and id=${version.id}`;
        await wakeSetup(tx, workspace, { versionId: version.id }, true);
      }
      return { status: action === 'request' ? 'requested' : 'declined' };
    });
  }

  /** The request and the owner's notice go together: Home and email need both. */
  private async requestOwnerConsent(tx: Tx, caller: Caller, draft: JobDraftRow, owner: string) {
    await tx`update job_plan_versions set consent_requested_by=coalesce(consent_requested_by,${tx.json(caller.actor)})
      where workspace_id=${caller.workspaceId} and id=${draft.version_id}`;
    await requestAccessNotice(tx, caller.workspaceId, 'job', draft.id, [owner]);
  }

  approveVersion(
    caller: Caller,
    planId: string,
    versionId: string,
    expectedActiveVersionId: string | null,
  ) {
    return this.approveCandidate(caller, { planId, versionId, expectedActiveVersionId });
  }

  approveDraft(caller: Caller, draftId: string) {
    return this.approveCandidate(caller, { draftId });
  }

  publishDraft(
    caller: Caller,
    draftId: string,
    input: { allowAccess?: string | undefined; pendingWork?: 'drain' | 'discard' | undefined },
  ) {
    return this.approveCandidate(caller, { draftId }, input);
  }

  private async approveCandidate(
    caller: Caller,
    target:
      | { draftId: string }
      | { planId: string; versionId: string; expectedActiveVersionId: string | null },
    publication?: {
      allowAccess?: string | undefined;
      pendingWork?: 'drain' | 'discard' | undefined;
    },
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const publisher = await this.human(tx, caller, 'write');
      return this.publishCandidateInTransaction(tx, caller, publisher, target, publication);
    });
  }

  /** Called with the authoring or human decision identity, never payload authority. */
  private async publishCandidateInTransaction(
    tx: Tx,
    caller: Caller,
    publisher: { userId: string; admin: boolean },
    target:
      | { draftId: string }
      | { planId: string; versionId: string; expectedActiveVersionId: string | null },
    publication?: {
      allowAccess?: string | undefined;
      pendingWork?: 'drain' | 'discard' | undefined;
      combinedRequestId?: string;
    },
  ) {
    const { workspaceId } = caller;
    await lockSchemaShared(tx, workspaceId);
    const prior =
      'draftId' in target ? await findJobDraft(tx, workspaceId, { id: target.draftId }) : undefined;
    const planId = 'planId' in target ? target.planId : prior?.plan_id;
    const versionId = 'versionId' in target ? target.versionId : prior?.version_id;
    if (!planId || !versionId) throw notFound('job draft');
    await this.lockCandidateGrant(tx, workspaceId, planId, versionId);
    await lockJobConfiguration(tx, workspaceId, true);

    const review = await findJobDraft(tx, workspaceId, { versionId });
    const combined =
      review && (await combinedAutomationRequest(tx, workspaceId, { draftId: review.id }));
    if (combined && combined.id !== publication?.combinedRequestId)
      throw conflict(
        'automation_combined_decision',
        'Review the phone agent and after-call automation together.',
      );
    await lockPlanRouting(tx, workspaceId, planId);
    const plan = await this.plan(tx, caller, planId, true);
    let version = await this.version(tx, workspaceId, planId, versionId);
    if (
      plan.kind !== 'shared' ||
      plan.status === 'archived' ||
      review?.successor_id ||
      review?.cancelled_at
    )
      throw staleVersion();
    if (
      !publisher.admin &&
      (review
        ? review.member_id !== publisher.userId
        : !sameActor(caller.actor, version.created_by))
    )
      throw notFound('job review');
    if (review && version.approved_at) {
      const correctBase =
        !('expectedActiveVersionId' in target) ||
        target.expectedActiveVersionId === version.id ||
        target.expectedActiveVersionId === review.base_version_id;
      if (
        publication &&
        review.proposed_triggers.every((_, index) => review.applied_triggers[index])
      )
        return version;
      if (!correctBase || !draftCanActivate(review, plan.active_version_id)) throw staleVersion();
      if (publication) {
        await this.publishDraftRules(tx, caller, review, publication.pendingWork);
        await recordLiveParts(tx, workspaceId, { draftId: review.id });
        return version;
      }
      return version;
    }
    if (review && review.base_version_id !== plan.active_version_id) throw staleEditBase();
    if (
      'expectedActiveVersionId' in target &&
      target.expectedActiveVersionId !== plan.active_version_id
    )
      throw staleVersion();
    const routing = await currentRouting(tx, workspaceId, planId);
    const binding = review?.routing_review;
    if (binding && routing.digest !== binding.digest) throw staleRouting();
    const existingInbound = inboundSource(routing.triggers);
    if (existingInbound && !binding)
      throw new AppError(
        409,
        'job_routing_review_required',
        'Open the plan draft review to decide routing.',
      );
    this.requireValidated(version);
    await requireReviewedVoice(tx, workspaceId, version);
    const proposedInbound = inboundSource(review?.proposed_triggers);
    // A setup can wait for its number while its voice agent is edited; the line itself decides.
    if (proposedInbound)
      await requireInboundLine(tx, workspaceId, proposedInbound, !publication?.combinedRequestId);
    if (existingInbound && binding?.kind === 'preserve') {
      if (routing.triggers.some((trigger) => trigger.status !== 'enabled'))
        throw conflict(
          'job_routing_blocked',
          'Prepare an explicit replacement for the blocked rule.',
        );
      await requireInboundLine(tx, workspaceId, existingInbound, false);
    }
    const before =
      publication && review && plan.active_version_id
        ? await planTarget(tx, workspaceId, planId)
        : undefined;
    const named = version.grant_ceiling.triggerMember;
    const publicationRules = await jobPublicationRules(tx, workspaceId, planId, review);
    if (!review && publicationRules.preserveSchedule && plan.active_version_id) {
      const active = await this.version(tx, workspaceId, planId, plan.active_version_id);
      if (active.consent_scope?.zone)
        throw conflict(
          'job_routing_review_required',
          'Prepare a draft to review the existing schedule before publishing.',
        );
    }
    if (named && review && !version.consent_withdrawn_at) {
      const scope = await jobConsentScope(tx, workspaceId, version, publicationRules);
      if (!version.consented_by) {
        const existing = await reusableJobConsent(tx, workspaceId, version, scope);
        if (
          existing ||
          (publication?.allowAccess === scopedJobDigest(jobReviewDigest(version), scope) &&
            publisher.userId === named.userId)
        ) {
          await this.saveConsent(tx, workspaceId, version, named.userId, scope, existing ?? null);
          version = await this.version(tx, workspaceId, planId, versionId);
        }
      }
      if (version.consent_scope && !withinJobConsent(version.consent_scope, scope))
        throw conflict(
          'job_consent_required',
          'The reviewed use changed. Ask the account owner to review it again.',
        );
    }
    if (
      named &&
      (version.consented_by !== named.userId ||
        version.consent_digest !== jobReviewDigest(version) ||
        version.consent_withdrawn_at)
    )
      throw conflict('job_consent_required', 'the named member must consent to this exact version');
    if (named && !(await triggerAvailable(tx, workspaceId, version)))
      throw conflict(
        'job_account_changed',
        'The acting member must reconnect their approved account.',
      );
    const blocker = await this.linkedVoiceBlocker(
      tx,
      workspaceId,
      version,
      named?.userId ?? publisher.userId,
    );
    if (blocker) throw forbidden(blocker.text);
    if (publicationRules.rules.some((trigger) => trigger.mode === 'start')) {
      validateInput(inputSchema.parse(version.input_schema), {});
      if (!named)
        throw conflict(
          'job_consent_required',
          'Start rules need the named member and approved accounts.',
        );
    }
    await tx`update job_plan_versions set approved_at=coalesce(approved_at,clock_timestamp()),approved_by=coalesce(approved_by,${tx.json(jsonValue(caller.actor))}::jsonb)
      where workspace_id=${workspaceId} and id=${versionId}`;
    if (binding?.kind !== 'replace') await this.selectVersion(tx, workspaceId, planId, versionId);
    if (publication && review) {
      await this.publishDraftRules(tx, caller, review, publication.pendingWork);
      // Publishing an edited version of a failure-paused journey plan repairs and
      // resumes it together. An explicitly paused plan stays paused.
      if (before?.paused_reason === 'failures' && before.status === 'paused') {
        const [journey] = await tx`select id from automation_requests
          where workspace_id=${workspaceId} and job_draft_id=${review.id} and journey and cancelled_at is null`;
        if (journey)
          await setPlanPause(tx, workspaceId, { id: planId, status: 'paused' }, 'active');
      }
      // A directly applied first version gets a Pause undo below.
      if (before)
        await this.saveAutomationUndo(
          tx,
          workspaceId,
          review.id,
          planUndo(before, await planTarget(tx, workspaceId, planId)),
        );
    }
    if (review) await recordLiveParts(tx, workspaceId, { draftId: review.id });
    return this.version(tx, caller.workspaceId, planId, versionId);
  }

  private async saveAutomationUndo(
    tx: Tx,
    workspaceId: string,
    draftId: string,
    undo: ReturnType<typeof planUndo> & { jobs?: string[] },
  ) {
    // A voice agent the request turned on earlier stays part of its undo.
    await tx`update automation_requests set undo=${tx.json(undo)}::jsonb||case
        when undo ? 'voiceId' then jsonb_build_object('voice',undo)
        when undo ? 'voice' then jsonb_build_object('voice',undo->'voice')
        else '{}'::jsonb end,updated_at=clock_timestamp()
      where workspace_id=${workspaceId} and job_draft_id=${draftId} and journey and cancelled_at is null`;
  }

  async automationPower(tx: Tx, workspace: string, draft: JobDraftRow) {
    const candidate = await this.version(tx, workspace, draft.plan_id, draft.version_id);
    const plan = await tx<
      { active_version_id: string | null }[]
    >`select active_version_id from job_plans
      where workspace_id=${workspace} and id=${draft.plan_id}`;
    const liveId = plan[0]?.active_version_id;
    if (liveId !== draft.base_version_id) return true;
    if (!liveId)
      return (
        !recordOnlyJob(candidate) ||
        (!!candidate.grant_ceiling.triggerMember &&
          candidate.grant_ceiling.triggerMember.userId !== draft.member_id) ||
        draft.proposed_triggers.some(({ source }) => source.kind === 'inbound_call')
      );
    const live = await this.version(tx, workspace, draft.plan_id, liveId);
    return (
      !!live.consent_withdrawn_at ||
      addsJobPower(live, candidate) ||
      this.routingAddsPower(tx, workspace, draft, live)
    );
  }

  private async routingAddsPower(tx: Tx, workspace: string, draft: JobDraftRow, live: JobVersion) {
    const rules = await jobPublicationRules(tx, workspace, draft.plan_id, draft);
    if (new Set(rules.rules.map(ruleScope)).size !== rules.rules.length) return true;
    // A disabled start rule may be re-enabled within the live version's approved scope.
    // Each active or disabled rule can justify at most one candidate rule.
    const disabled = await tx<
      { id: string; mode: 'start' | 'wake'; source: JobTriggerSource; keyMode: KeyMode | null }[]
    >`select id,mode,source_spec as source,key_mode as "keyMode" from job_triggers
      where workspace_id=${workspace} and plan_id=${draft.plan_id} and status='disabled'`;
    const current = await currentRouting(tx, workspace, draft.plan_id);
    const approved = new Set(live.consent_scope?.rules ?? []);
    const available = current.triggers.filter(({ status }) => status === 'enabled');
    const used = new Set<string>();
    const unmatched = rules.rules.filter((rule) => {
      const exact = available.find(
        (prior) => !used.has(prior.id) && ruleScope(prior) === ruleScope(rule),
      );
      if (!exact) return true;
      used.add(exact.id);
      return false;
    });
    return unmatched.some((rule) => {
      const previous =
        available.find(
          (prior) =>
            !used.has(prior.id) &&
            prior.mode === rule.mode &&
            prior.keyMode === (rule.keyMode ?? prior.keyMode) &&
            withinTriggerPower(prior.source, normalizeTrigger(rule)),
        ) ??
        disabled.find(
          (prior) =>
            !used.has(prior.id) &&
            approved.has(ruleScope(rule)) &&
            ruleScope(prior) === ruleScope(rule),
        );
      if (!previous) return true;
      used.add(previous.id);
      return false;
    });
  }

  /** A no-new-power edit may be published by its member's admitted authoring credential. */
  async applyAutomationDraft(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    draft: JobDraftRow,
    origin: Actor = caller.actor,
    unattended = false,
  ) {
    const access = await this.authoringAccess(tx, caller, surface, true);
    if (draft.member_id !== access.userId) throw forbidden('The draft belongs to another member.');
    return this.applyAdmittedAutomationDraft(
      tx,
      { ...caller, actor: origin },
      draft,
      unattended,
      access.cli,
    );
  }

  /** The member's role if their OAuth connection still allows this scope. */
  private async oauthAuthoringRole(
    tx: Tx,
    workspaceId: string,
    userId: string,
    clientId: string,
    scope: 'read' | 'write',
  ) {
    const [grant] = await tx<{ role: WorkspaceRole; scopes: string[] }[]>`
      select role,scopes from retainer_token_access(${userId},${workspaceId},${clientId})`;
    if (
      grant?.role &&
      WORKSPACE_ROLE_SCOPES[grant.role].includes(scope) &&
      (grant.scopes.includes(scope) || grant.scopes.includes('admin'))
    )
      return grant.role;
  }

  /** The exact saved request survives the authoring turn and its elevation,
   * but disconnecting the client that authorized it stops automatic apply. */
  private async automationAuthorAvailable(tx: Tx, workspaceId: string, draft: JobDraftRow) {
    const credential = draft.authoring_credential;
    if (credential?.kind === 'oauth')
      return !!(await this.oauthAuthoringRole(
        tx,
        workspaceId,
        draft.member_id,
        credential.clientId,
        'write',
      ));
    if (credential?.kind === 'cli') {
      const role = await currentCliRole(tx, workspaceId, {
        userId: draft.member_id,
        loginId: credential.loginId,
      });
      return role === 'editor' || role === 'admin';
    }
    return credential?.kind === 'member';
  }

  /**
   * Takes a request's checked plan live as its person, who asked for it or
   * whose agent they trust (agent-trust spec 7). The checks that a person's
   * click passes all still run. Their own accounts are allowed by this
   * publication; another member's account waits for that member.
   */
  async publishForPerson(
    tx: Tx,
    person: Caller,
    draft: JobDraftRow,
    {
      combinedRequestId,
      reviewed,
    }: {
      combinedRequestId?: string | undefined;
      /** The access a person saw on the decision page. */
      reviewed?: string | undefined;
    } = {},
  ): Promise<'live' | 'waiting'> {
    const { workspaceId } = person;
    const userId = draft.member_id;
    if (person.userId !== userId) throw forbidden('The draft belongs to another member.');
    if (jobDraftState(draft) !== 'pending') throw staleVersion();
    const version = await this.version(tx, workspaceId, draft.plan_id, draft.version_id);
    this.requireValidated(version);
    const plan = await this.plan(tx, person, draft.plan_id, false, userId);
    if (draft.start_request_id) {
      await this.startAutomationOneOff(tx, person, draft);
      return 'live';
    }
    if (
      draft.base_version_id !== plan.active_version_id ||
      (await routingReviewStale(tx, workspaceId, draft, plan.active_version_id))
    )
      throw staleEditBase();
    const scope = await jobConsentScope(
      tx,
      workspaceId,
      version,
      await jobPublicationRules(tx, workspaceId, draft.plan_id, draft),
    );
    const access = scopedJobDigest(jobReviewDigest(version), scope);
    if (reviewed && reviewed !== access) throw staleVersion();
    const named = version.grant_ceiling.triggerMember;
    if (
      named &&
      named.userId !== userId &&
      !version.consented_by &&
      !(await reusableJobConsent(tx, workspaceId, version, scope))
    ) {
      if (version.consent_declined_at)
        throw conflict('job_access_declined', 'The account owner declined access.');
      if (!version.consent_requested_by)
        await this.requestOwnerConsent(tx, person, draft, named.userId);
      return 'waiting';
    }
    await this.publishCandidateInTransaction(
      tx,
      person,
      { userId, admin: false },
      { draftId: draft.id },
      {
        allowAccess: access,
        pendingWork: draft.routing_review?.pending ?? 'drain',
        ...(combinedRequestId && { combinedRequestId }),
      },
    );
    await this.saveFirstUndo(tx, workspaceId, draft, plan);
    return 'live';
  }

  /** A first version has nothing to go back to, so its undo pauses it. */
  private async saveFirstUndo(tx: Tx, workspaceId: string, draft: JobDraftRow, before: Plan) {
    if (before.active_version_id) return;
    const after = await planTarget(tx, workspaceId, before.id);
    await this.saveAutomationUndo(tx, workspaceId, draft.id, {
      ...planUndo(after, after),
      beforeStatus: 'paused',
    });
  }

  /** The saved prepare request authorizes its exact candidate. Validation may
   * finish after the originating turn has ended; recheck the member's role and
   * all executable authority under the configuration lock before applying. */
  private async applyAdmittedAutomationDraft(
    tx: Tx,
    caller: Caller,
    draft: JobDraftRow,
    unattended = false,
    cli?: AuthoringAccess['cli'],
  ) {
    const userId = draft.member_id;
    if (await combinedAutomationRequest(tx, caller.workspaceId, { draftId: draft.id }))
      return false;
    const version = await this.version(tx, caller.workspaceId, draft.plan_id, draft.version_id);
    if (version.validation.status !== 'valid' || jobDraftState(draft) !== 'pending') return false;
    if (!(await this.automationAuthorAvailable(tx, caller.workspaceId, draft))) return false;
    const plan = await this.plan(tx, caller, draft.plan_id, false, userId);
    if (draft.start_request_id) {
      if (!directOneOff(version)) return false;
      await this.startAutomationOneOff(tx, caller, draft);
      return true;
    }
    if (
      draft.base_version_id !== plan.active_version_id ||
      (await routingReviewStale(tx, caller.workspaceId, draft, plan.active_version_id))
    )
      return false;
    const named = version.grant_ceiling.triggerMember;
    const otherOwner = !!named && named.userId !== userId;
    const newPower =
      (!unattended || otherOwner) && (await this.automationPower(tx, caller.workspaceId, draft));
    if (!unattended && newPower) return false;
    if (draft.routing_review?.pending === 'discard') return false;
    const scope = await jobConsentScope(
      tx,
      caller.workspaceId,
      version,
      await jobPublicationRules(tx, caller.workspaceId, draft.plan_id, draft),
    );
    if (
      otherOwner &&
      (newPower || !(await reusableJobConsent(tx, caller.workspaceId, version, scope)))
    ) {
      if (unattended && !version.consent_requested_by && !version.consent_declined_at) {
        const plan = await this.plan(tx, caller, draft.plan_id);
        if (
          draft.base_version_id !== plan.active_version_id ||
          (await routingReviewStale(tx, caller.workspaceId, draft, plan.active_version_id))
        )
          throw staleEditBase();
        await this.requestOwnerConsent(tx, caller, draft, named.userId);
        await recheckCliDataWrite(tx, caller.workspaceId, cli, 'editor', {
          kind: 'Requested automation access',
          event: { type: 'requested_automation_access', name: version.name },
          detail: version.name,
        });
      }
      return false;
    }
    await this.publishCandidateInTransaction(
      tx,
      await this.asTrustedPerson(tx, caller, draft),
      { userId, admin: false },
      { draftId: draft.id },
      { allowAccess: scopedJobDigest(jobReviewDigest(version), scope), pendingWork: 'drain' },
    );
    await this.saveFirstUndo(tx, caller.workspaceId, draft, plan);
    return true;
  }

  /**
   * A trusted agent's edit is its person's decision, recorded as theirs
   * whether or not it adds power (agent-trust spec 5). Live jobs that act for
   * that person then follow it. Without trust the edit stays the agent's own.
   */
  private async asTrustedPerson(tx: Tx, caller: Caller, draft: JobDraftRow): Promise<Caller> {
    const [request] = await tx<
      { connection: TrustConnection | null }[]
    >`select connection from automation_requests where workspace_id=${caller.workspaceId}
        and job_draft_id=${draft.id} and owner_id=${draft.member_id} and journey and cancelled_at is null`;
    const connection = request?.connection;
    if (!connection || connection.userId !== draft.member_id) return caller;
    const trust = await readTrust(tx, connection);
    if (!trust) return caller;
    const { workspaceId, actor } = caller;
    return { ...caller, actor: trustedCaller({ workspaceId, actor, scopes: [] }, trust).actor };
  }

  async lockAutomationStart(tx: Tx, workspaceId: string, planId: string, versionId: string) {
    await this.lockVersionTools(
      tx,
      workspaceId,
      await this.version(tx, workspaceId, planId, versionId),
    );
  }

  private async lockVersionTools(tx: Tx, workspaceId: string, version: JobVersion) {
    for (const id of [
      ...new Set(version.grant_ceiling.tools.map((tool) => tool.registrationId)),
    ].sort())
      await lockExtension(tx, workspaceId, id, true);
  }

  async startAutomationBatch(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    planId: string,
    input: JobBulkPrepareInput,
    key: string,
  ) {
    input = bulkInput(input);
    const access = await this.authoringAccess(tx, caller, surface, true);
    const identity = { userId: access.userId, credential: access.identity };
    if (
      input.recordIds.length + (await liveJobCount(tx, caller.workspaceId, planId)) >
      JOB_PLAN_LIVE_JOBS_MAX
    )
      throw conflict(
        'job_live_limit',
        'Starting these jobs would exceed the plan’s live jobs limit.',
      );
    const prepared = await this.prepareRecordBatch(tx, caller, planId, input, identity, false);
    return this.startRecordBatch(
      tx,
      caller,
      identity,
      planId,
      { ...input, approvalProof: prepared.approvalProof },
      key,
      'automation',
    );
  }

  /** A version may go live again only while its approval, consent, Voice and account still hold. */
  private async requireRestorable(tx: Tx, workspace: string, planId: string, versionId: string) {
    const version = await this.version(tx, workspace, planId, versionId);
    if (!version.approved_at || version.withdrawn_at || version.consent_withdrawn_at)
      throw staleVersion();
    this.requireValidated(version);
    await requireReviewedVoice(tx, workspace, version);
    if (version.grant_ceiling.triggerMember && !(await triggerAvailable(tx, workspace, version)))
      throw conflict('job_account_changed', 'The approved account is unavailable.');
  }

  async undoAutomationVersion(
    tx: Tx,
    caller: Caller,
    planId: string,
    versionId: string,
    expectedVersion: string,
  ) {
    const plan = await this.plan(tx, caller, planId);
    if (plan.active_version_id !== expectedVersion || plan.status === 'archived')
      throw staleVersion();
    const live = await this.version(tx, caller.workspaceId, planId, expectedVersion);
    if (live.consent_withdrawn_at) throw staleVersion();
    await this.requireRestorable(tx, caller.workspaceId, planId, versionId);
    await this.selectVersion(tx, caller.workspaceId, planId, versionId);
  }

  /** A person's start is refused while the plan's agent is paused. Triggers wait instead. */
  private async requireAgentOn(tx: Tx, workspaceId: string, planId: string) {
    const agent = await planAgent(tx, workspaceId, planId);
    if (agent?.pause_reason)
      throw conflict('agent_paused', `${agent.name} is paused. Resume it to start assignments.`);
  }

  async restoreArchivedAutomation(
    tx: Tx,
    caller: Caller,
    planId: string,
    versionId: string,
    ruleIds: string[],
    status: 'active' | 'paused',
  ) {
    const workspace = caller.workspaceId;
    await this.requireRestorable(tx, workspace, planId, versionId);
    const agent = await planAgent(tx, workspace, planId);
    if (agent?.pause_reason === 'archived')
      throw conflict('agent_archived', `This plan belongs to ${agent.name}, which is archived.`);
    if (agent && (await agentPlan(tx, workspace, agent.id)))
      throw conflict('agent_has_work', `${agent.name} already has another plan of its own.`);
    await requireRetiredJobsClosed(tx, workspace, { planId });
    await tx`update job_plans set status=${status},stop_on_retirement=false,updated_at=clock_timestamp() where workspace_id=${workspace} and id=${planId}`;
    await this.restoreAutomationRules(tx, caller, planId, versionId, ruleIds);
  }

  async restoreAutomationRules(
    tx: Tx,
    caller: Caller,
    planId: string,
    versionId: string,
    ruleIds: string[],
  ) {
    const workspace = caller.workspaceId;
    const rules = await tx<
      {
        id: string;
        mode: 'start' | 'wake';
        source: JobTriggerSource;
        key_mode: KeyMode | null;
        status: string;
      }[]
    >`
      select id,mode,source_spec as source,key_mode,status from job_triggers where workspace_id=${workspace} and plan_id=${planId}`;
    for (const rule of rules) {
      if (!ruleIds.includes(rule.id) && rule.status === 'enabled') {
        const work = await routingWork(tx, workspace, planId, rule.id);
        if (hasRoutingWork(work))
          throw conflict(
            'job_routing_work_pending',
            'Let the pending starts finish before undoing this change.',
          );
        await this.disableRule(tx, workspace, planId, rule.id);
      }
    }
    for (const rule of rules.filter(
      (rule) => ruleIds.includes(rule.id) && rule.status === 'disabled',
    )) {
      await this.insertTrigger(tx, caller, planId, {
        mode: rule.mode,
        source: rule.source,
        ...(rule.key_mode && { keyMode: rule.key_mode }),
        expectedVersionId: versionId,
      });
    }
  }

  private async publishDraftRules(
    tx: Tx,
    caller: Caller,
    draft: JobDraftRow,
    pending?: 'drain' | 'discard',
  ) {
    if (draft.routing_review?.kind === 'replace') {
      const routing = { ...draft.routing_review, pending: pending ?? ('drain' as const) };
      await this.replaceDraftRouting(tx, caller, { ...draft, routing_review: routing }, 0);
      await tx`update job_drafts set routing_review=${tx.json(routing)}
        where workspace_id=${caller.workspaceId} and id=${draft.id}`;
      return;
    }
    if (!draft.proposed_triggers.length) return;
    const applied = { ...draft.applied_triggers };
    for (const [index, input] of draft.proposed_triggers.entries()) {
      if (applied[index]) continue;
      const trigger = await this.insertTrigger(tx, caller, draft.plan_id, {
        ...input,
        expectedVersionId: draft.version_id,
      });
      if (typeof trigger?.id !== 'string') throw new Error('job trigger insert returned no row');
      applied[index] = trigger.id;
    }
    await tx`update job_drafts set applied_triggers=${tx.json(applied)}
      where workspace_id=${caller.workspaceId} and id=${draft.id}`;
  }

  private async selectVersion(tx: Tx, workspaceId: string, planId: string, versionId: string) {
    await tx`update job_plans set active_version_id=${versionId},
      status=case when status='paused' then status else 'active' end,
      updated_at=clock_timestamp() where workspace_id=${workspaceId} and id=${planId}`;
    await wakeFailingJobs(tx, workspaceId, [planId]);
  }

  async lockAutomationGrant(tx: Tx, workspace: string, draftId: string) {
    const draft = await findJobDraft(tx, workspace, { id: draftId });
    if (draft && jobDraftState(draft) === 'pending')
      await this.lockCandidateGrant(tx, workspace, draft.plan_id, draft.version_id);
  }

  private async lockCandidateGrant(tx: Tx, workspaceId: string, planId: string, versionId: string) {
    const version = await this.version(tx, workspaceId, planId, versionId);
    const member = version.grant_ceiling.triggerMember;
    if (member)
      await lockAuthority(
        tx,
        workspaceId,
        authorityFor(version, member.userId, true, member.accounts),
      );
    else await this.lockVersionTools(tx, workspaceId, version);
  }

  private async linkedVoiceBlocker(
    tx: Tx,
    workspace: string,
    version: JobVersion,
    principal: string,
    reviewedVoiceId?: string,
  ) {
    const calls = version.grant_ceiling.calls;
    if (!calls) return;
    const [voice] = await tx<{ owner: string }[]>`select o.value->>'id' as owner
      from voice_agent_versions v cross join lateral jsonb_each(v.contracts->'owners') o
      where v.workspace_id=${workspace} and v.id=${reviewedVoiceId ?? calls.voiceVersionId ?? null}
        and o.value->>'id' is distinct from ${principal}`;
    if (voice)
      return {
        code: 'linked_voice_private_account',
        text: 'The linked Voice uses a private account. Its owner must review and publish the Job.',
      };
  }

  async archive(caller: Caller, planId: string) {
    return this.closePlan(caller, planId);
  }

  private async adminPlan(tx: Tx, caller: Caller, planId: string, expectedVersionId: string) {
    await lockJobConfiguration(tx, caller.workspaceId, true);
    const plan = await this.plan(tx, caller, planId, true);
    requireSharedVersion(plan, expectedVersionId, controllablePlans);
    await lockPlanRouting(tx, caller.workspaceId, planId);
    return plan;
  }

  async pause(caller: Caller, planId: string, expectedVersionId: string, paused: boolean) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { cli } = await this.controlMember(tx, caller, 'write', true);
      const plan = await this.adminPlan(tx, caller, planId, expectedVersionId);
      const status = paused ? 'paused' : 'active';
      const [verb, undo] = paused ? ['Paused', 'resume'] : ['Resumed', 'pause'];
      await recheckCliDataWrite(
        tx,
        caller.workspaceId,
        cli,
        'editor',
        plan.status !== status && {
          kind: `${verb} job plans`,
          event: { type: paused ? 'paused_plan' : 'resumed_plan', id: planId },
          workspacePath: `jobs/plans/${planId}`,
          detail: `${verb} plan ${planId}`,
          undo: `retainer job-plan ${undo} ${planId} --expected-version ${expectedVersionId}`,
        },
      );
      await setPlanPause(tx, caller.workspaceId, plan, status);
    });
  }

  async held(caller: Caller, planId: string, input: JobHeldInput): Promise<JobHeldResult> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { workspaceId } = caller;
      const { cli } = await this.controlMember(tx, caller, caller.cli ? 'admin' : 'write');
      const plan = await this.adminPlan(tx, caller, planId, input.expectedVersionId);
      await recheckCliDecisionWrite(tx, workspaceId, cli, 'admin', {
        kind: 'Decided held work',
        event: { type: 'decided_held_work', id: planId, action: input.action },
        urgent: true,
        detail: `${input.action} held jobs in plan ${planId}`,
      });
      if (plan.status !== 'paused') throw conflict('job_plan_not_paused', 'pause the plan first');
      const held = await tx<JobView[]>`select j.* from jobs j where j.workspace_id=${workspaceId}
        and j.plan_id=${planId} and j.state in ('running','waiting','needs_you')
        and ${holdsWork(tx, tx`j`)} order by j.id for update`;
      if (input.action === 'run') {
        await setPlanPause(tx, workspaceId, plan, 'active');
        return { planId, status: 'active', affectedJobs: held.length };
      }
      for (const job of held) await closeJob(tx, job, 'stopped', 'discarded_by_admin');
      await this.sources.discardHeld(tx, workspaceId, planId);
      return { planId, status: 'paused', affectedJobs: held.length };
    });
  }

  async runNow(caller: Caller, planId: string, input: JobRunNowInput, key: string) {
    return inWorkspace(this.sql, caller.workspaceId, (tx) =>
      this.runNowInTransaction(tx, caller, planId, input, key),
    );
  }

  /**
   * The locks a retry, a new send or a run now needs, for a caller that takes
   * the configuration lock itself afterwards.
   */
  async lockAutomationControl(tx: Tx, workspaceId: string, kind: 'job' | 'plan', id: string) {
    const rows =
      kind === 'job'
        ? await tx<{ authority: JobAuthority }[]>`select authority from jobs
            where workspace_id=${workspaceId} and id=${id}`
        : await tx<{ authority: JobAuthority }[]>`select distinct authority from jobs
            where workspace_id=${workspaceId} and plan_id=${id} and failing_since is not null`;
    const [version] =
      kind === 'plan'
        ? await tx<JobVersion[]>`select v.* from job_plans p join job_plan_versions v
            on v.workspace_id=p.workspace_id and v.id=p.active_version_id
            where p.workspace_id=${workspaceId} and p.id=${id}`
        : [];
    const member = version?.grant_ceiling.triggerMember;
    const authorities = rows.map(({ authority }) => authority);
    if (version && member)
      authorities.push(authorityFor(version, member.userId, true, member.accounts, true));
    await lockAuthorities(tx, workspaceId, authorities);
  }

  /** Whether an enabled schedule could start one job of this plan now. */
  async canRunNow(tx: Tx, workspaceId: string, planId: string) {
    const trigger = await this.scheduleTrigger(tx, workspaceId, planId);
    return !!trigger && !trigger.sweep;
  }

  private async scheduleTrigger(tx: Tx, workspaceId: string, planId: string) {
    const [trigger] = await tx<{ id: string; sweep: boolean }[]>`
      select id,source_spec ? 'records' as sweep from job_triggers
      where workspace_id=${workspaceId} and plan_id=${planId} and status='enabled'
        and source_kind='schedule' order by source_spec ? 'records',id limit 1`;
    return trigger;
  }

  async runNowInTransaction(
    tx: Tx,
    caller: Caller,
    planId: string,
    input: JobRunNowInput,
    key: string,
  ) {
    const identity = await this.controlMember(tx, caller, caller.cli ? 'admin' : 'write');
    const { workspaceId } = caller;
    await this.plan(tx, caller, planId, true);
    const receiptKey = {
      planId,
      sourceKind: 'manual_schedule',
      sourceScope: identity.userId,
      sourceId: keySchema.parse(key),
    };
    const hash = requestHash(input);
    const saved = await findReceipt(tx, workspaceId, receiptKey, hash);
    if (saved) {
      await recheckCliDecisionWrite(tx, workspaceId, identity.cli, 'admin', false);
      return saved;
    }
    const version = await this.version(tx, workspaceId, planId, input.expectedVersionId);
    this.requireValidated(version);
    const member = version.grant_ceiling.triggerMember;
    if (!member) throw conflict('job_consent_required', 'the schedule needs a consenting member');
    const data = normalizedStartInput(version, input.input);
    if (
      identity.userId !== member.userId &&
      (!identity.admin ||
        Object.keys(data).length ||
        member.accounts.some(({ ownerId }) => ownerId))
    )
      throw forbidden('Only the acting member can run this schedule immediately.');
    const authority = authorityFor(version, member.userId, true, member.accounts, true);
    await lockAuthority(tx, workspaceId, authority);
    await lockJobConfiguration(tx, workspaceId);
    await lockPlanRouting(tx, workspaceId, planId);
    const replay = await findReceipt(tx, workspaceId, receiptKey, hash);
    await recheckCliDecisionWrite(
      tx,
      workspaceId,
      identity.cli,
      'admin',
      replay
        ? false
        : {
            kind: 'Started scheduled jobs',
            event: { type: 'started_scheduled_jobs', id: planId },
            detail: `Started plan ${planId}`,
            urgent: true,
          },
    );
    if (replay) return replay;
    const plan = await this.plan(tx, caller, planId, true);
    requireSharedVersion(plan, version.id, ['active']);
    const voiceId =
      version.grant_ceiling.calls &&
      (await currentJobVoice(tx, workspaceId, version.grant_ceiling.calls));
    const blocker =
      voiceId && (await this.linkedVoiceBlocker(tx, workspaceId, version, member.userId, voiceId));
    if (blocker) throw forbidden(blocker.text);
    const trigger = await this.scheduleTrigger(tx, workspaceId, planId);
    if (!trigger) throw conflict('job_no_schedule', 'this plan has no enabled schedule');
    // A sweep starts one job per record on its own schedule, not one job now.
    if (trigger.sweep)
      throw conflict('job_run_now_sweep', 'a sweep starts its jobs at its next scheduled time');
    const job = await createJob(tx, workspaceId, {
      planId,
      planKind: 'shared',
      versionId: version.id,
      keyMode: 'occurrence',
      focusRecordId: null,
      input: data,
      limits: version.limits,
      authority,
      startedBy: caller.actor,
    });
    await checkLiveAuthority(tx, workspaceId, job);
    const accepted = await saveReceipt(tx, workspaceId, receiptKey, hash, 'started', job.id);
    await appendJobInbox(tx, workspaceId, job, accepted, 'start', { triggerId: trigger.id });
    return accepted;
  }

  async withdrawVersion(caller: Caller, planId: string, versionId: string) {
    return this.closePlan(caller, planId, versionId);
  }

  private async closePlan(caller: Caller, planId: string, versionId?: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const member = versionId
        ? await this.human(tx, caller, 'write')
        : await this.controlMember(tx, caller, 'write');
      const admin = member.admin || ('role' in member && member.role === 'admin');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const plan = await this.plan(tx, caller, planId, admin);
      this.checkEditor(plan, member.userId);
      if (plan.kind === 'shared' && !admin) {
        if (!versionId) throw forbidden('A workspace admin must archive this plan.');
        const candidate = await this.version(tx, caller.workspaceId, planId, versionId);
        if (candidate.approved_at || !sameActor(candidate.created_by, caller.actor))
          throw forbidden('Only the draft author or an admin can withdraw this version.');
      }
      if (versionId) {
        await this.version(tx, caller.workspaceId, planId, versionId);
        await tx`update job_plan_versions set withdrawn_at=coalesce(withdrawn_at,clock_timestamp()),withdrawn_by=coalesce(withdrawn_by,${tx.json(jsonValue(caller.actor))}::jsonb)
          where workspace_id=${caller.workspaceId} and id=${versionId}`;
      } else {
        await redeemCliAction(
          tx,
          caller.cli,
          'archive job plan',
          planId,
          plan.kind === 'shared' ? 'admin' : 'editor',
          plan.status !== 'archived' && {
            kind: 'Archived job plan',
            event: { type: 'archived_plan', id: planId },
            detail: `archive job plan: ${planId}`,
            urgent: true,
          },
        );
      }
      if (plan.status !== 'archived' && (!versionId || plan.active_version_id === versionId)) {
        if (plan.status === 'paused') {
          await lockPlanRouting(tx, caller.workspaceId, planId);
          const held = await tx<JobView[]>`select * from jobs
            where workspace_id=${caller.workspaceId} and plan_id=${planId}
              and state in ('running','waiting','needs_you') order by id for update`;
          for (const job of held) await closeJob(tx, job, 'stopped', 'paused_plan_closed');
          await this.sources.discardHeld(tx, caller.workspaceId, planId);
        }
        await tx`update job_plans set status=${versionId ? 'draft' : 'archived'},active_version_id=null,updated_at=clock_timestamp() where id=${planId}`;
        await tx`update job_triggers set status='disabled',blocked_code=null,updated_at=clock_timestamp() where plan_id=${planId} and status<>'disabled'`;
      }
      return this.plan(tx, caller, planId, admin);
    });
  }

  async createTrigger(
    caller: Caller,
    planId: string,
    input: {
      expectedVersionId: string;
      mode: 'start' | 'wake';
      source: JobTriggerSpec;
      keyMode?: KeyMode;
    },
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await this.human(tx, caller, 'write');
      await lockSchemaShared(tx, caller.workspaceId);
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const source = await resolveTriggerMembers(
        tx,
        await getSchema(tx, caller.workspaceId),
        input.source,
      );
      return this.insertTrigger(tx, caller, planId, { ...input, source });
    });
  }

  async activateDraftTrigger(caller: Caller, id: string, index: number) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await this.human(tx, caller, 'admin');
      const { workspaceId } = caller;
      await lockSchemaShared(tx, workspaceId);
      const candidate = await findJobDraft(tx, workspaceId, { id });
      if (!candidate) throw notFound('job trigger proposal');
      await this.lockCandidateGrant(tx, workspaceId, candidate.plan_id, candidate.version_id);
      await lockJobConfiguration(tx, workspaceId, true);
      await this.human(tx, caller, 'admin');
      await lockPlanRouting(tx, workspaceId, candidate.plan_id);
      const draft = await findJobDraft(tx, workspaceId, { id });
      const input = draft?.proposed_triggers[index];
      if (!draft || !input) throw notFound('job trigger proposal');
      const existing = draft.applied_triggers[index];
      if (existing) return { triggerId: existing };
      if (jobDraftState(draft) !== 'approved') throw staleVersion();
      if (draft.routing_review?.kind === 'replace') {
        const replaced = await this.replaceDraftRouting(tx, caller, draft, index);
        await recordLiveParts(tx, workspaceId, { draftId: id });
        return replaced;
      }
      const trigger = await this.insertTrigger(tx, caller, draft.plan_id, {
        ...input,
        expectedVersionId: draft.version_id,
      });
      const triggerId = trigger?.id;
      if (typeof triggerId !== 'string') throw new Error('job trigger insert returned no row');
      await tx`update job_drafts set applied_triggers=applied_triggers ||
        jsonb_build_object(${String(index)}::text,${triggerId}::text)
        where workspace_id=${workspaceId} and id=${id}`;
      await recordLiveParts(tx, workspaceId, { draftId: id });
      return { triggerId };
    });
  }

  private async replaceDraftRouting(tx: Tx, caller: Caller, draft: JobDraftRow, index: number) {
    const { workspaceId } = caller;
    const plan = await this.plan(tx, caller, draft.plan_id, true);
    const binding = draft.routing_review;
    const routing = await currentRouting(tx, workspaceId, plan.id);
    if (
      !binding ||
      binding.digest !== routing.digest ||
      draft.base_version_id !== plan.active_version_id
    )
      throw staleRouting();
    const version = await this.version(tx, workspaceId, plan.id, draft.version_id);
    this.requireValidated(version);
    await requireReviewedVoice(tx, workspaceId, version);
    if (draft.proposed_triggers.some(({ mode }) => mode === 'start'))
      await requireTriggerMember(tx, workspaceId, version);
    if (inboundSource(routing.triggers) || inboundSource(draft.proposed_triggers))
      await lockPhoneBudget(tx);
    const work = await routingWork(tx, workspaceId, plan.id);
    if (hasRoutingWork(work)) {
      if (binding.pending !== 'discard')
        throw new AppError(
          409,
          'job_routing_work_pending',
          plan.status === 'paused'
            ? 'Pending starts cannot drain while the plan is paused. Prepare a fix preserving start rules, or explicitly request a confirmed discard.'
            : 'Let the previous rule finish dispatching before switching.',
          work,
        );
      await this.sources.discardHeld(tx, workspaceId, plan.id);
    }
    await tx`update job_triggers set status='disabled',blocked_code=null,updated_at=clock_timestamp()
      where workspace_id=${workspaceId} and plan_id=${plan.id} and status<>'disabled'`;
    await this.selectVersion(tx, workspaceId, plan.id, version.id);
    const applied: Record<string, string> = {};
    for (const [position, proposed] of draft.proposed_triggers.entries()) {
      const trigger = await this.insertTrigger(tx, caller, plan.id, {
        ...proposed,
        expectedVersionId: version.id,
      });
      if (typeof trigger?.id !== 'string') throw new Error('job trigger insert returned no row');
      applied[position] = trigger.id;
    }
    await tx`update job_drafts set applied_triggers=${tx.json(applied)} where workspace_id=${workspaceId} and id=${draft.id}`;
    return { triggerId: applied[index] as string };
  }

  private async insertTrigger(
    tx: Tx,
    caller: Caller,
    planId: string,
    input: Omit<JobTriggerInput, 'source'> & { source: JobTriggerSpec },
  ) {
    const source = normalizeTrigger(input);
    const plan = await this.plan(tx, caller, planId, true);
    requireSharedVersion(plan, input.expectedVersionId, ['active', 'paused']);
    const version = await this.version(tx, caller.workspaceId, planId, input.expectedVersionId);
    if (version.grant_ceiling.fence && source.kind === 'schedule' && !source.records)
      throw fieldError('a fenced schedule needs a record sweep');
    if (input.mode === 'start') validateInput(inputSchema.parse(version.input_schema), {});
    if (input.mode === 'start' && (!version.consented_by || version.consent_withdrawn_at))
      throw conflict('job_consent_required', 'a start trigger needs a consenting member');
    const eventStart = source.kind === 'record_event' && input.mode === 'start';
    const inbound = source.kind === 'inbound_call';
    const feedSource = source.kind === 'record_event' || inbound;
    const sweep = source.kind === 'schedule' && !!source.records;
    if (
      (inbound && (input.mode !== 'start' || input.keyMode !== 'record')) ||
      (source.kind !== 'record_event' && input.mode === 'wake') ||
      (input.mode === 'wake' &&
        (input.keyMode || (source.kind === 'record_event' && source.focus))) ||
      (eventStart && (!source.focus || (input.keyMode ?? 'record') !== 'record')) ||
      (source.kind === 'record_change' && !input.keyMode) ||
      (source.kind === 'schedule' && input.keyMode && (input.keyMode === 'record') !== sweep)
    )
      throw fieldError('trigger mode and key mode do not match its source');
    const keyMode =
      source.kind === 'schedule'
        ? sweep
          ? 'record'
          : 'occurrence'
        : eventStart
          ? 'record'
          : (input.keyMode ?? null);
    // A filter names fields of one object; it is checked against the schema now (§7.1).
    const schema = await getSchema(tx, caller.workspaceId);
    const filtered =
      source.kind === 'record_change'
        ? source.filter && { objectTypeId: source.objectTypeId, filter: source.filter }
        : source.kind === 'record_event'
          ? source.focus
          : source.kind === 'schedule'
            ? source.records
            : undefined;
    if (filtered) {
      const object = schema.objectsById.get(filtered.objectTypeId);
      if (!object || object.isEvent || !schema.visibleObjectIds.includes(object.id))
        throw fieldError('a trigger filter needs a visible record type');
      await checkJobFilter(tx, caller.workspaceId, schema, filtered.objectTypeId, filtered.filter);
    }
    if (source.kind === 'schedule' && source.records)
      try {
        sweepQuery(tx, caller.workspaceId, schema, source.records);
      } catch (error) {
        if (error instanceof AppError) throw fieldError(error.message);
        throw error;
      }
    const [enabled] = await tx`select * from job_triggers where workspace_id=${caller.workspaceId}
      and plan_id=${planId} and status='enabled' and mode=${input.mode}
      and source_spec=${tx.json(jsonValue(source))}::jsonb and key_mode is not distinct from ${keyMode}`;
    if (enabled) return enabled;
    if (version.consent_scope && !version.consent_scope.rules.includes(ruleScope(input)))
      throw conflict(
        'job_routing_review_required',
        'Review and publish the new start rules with the account owner’s access.',
      );
    const actingMember = version.grant_ceiling.triggerMember;
    if (
      !version.consent_scope &&
      actingMember?.accounts.some(({ ownerId }) => ownerId) &&
      caller.userId !== actingMember.userId
    )
      throw conflict(
        'job_routing_review_required',
        'The private account owner must review the new rule.',
      );
    if (input.mode === 'start') {
      await requireReviewedVoice(tx, caller.workspaceId, version);
      await requireTriggerMember(tx, caller.workspaceId, version);
    }
    const [dedicated] = await tx<
      { id: string }[]
    >`select id from job_triggers where workspace_id=${caller.workspaceId}
      and plan_id=${planId} and status='enabled' and (${inbound} or source_kind='inbound_call') limit 1`;
    if (dedicated)
      throw conflict(
        'call_followup_plan_conflict',
        'This plan already has an enabled rule. Edit the existing setup.',
      );
    if (inbound) {
      this.requireValidated(version);
      if (version.record_action)
        throw fieldError('a call follow-up plan cannot have a record button');
      if (
        version.consent_digest !== jobReviewDigest(version) ||
        !(await triggerAvailable(tx, caller.workspaceId, version))
      )
        throw conflict(
          'job_consent_required',
          'The named member and their approved accounts must still be available.',
        );
      await requireInboundLine(tx, caller.workspaceId, source);
      const [owner] = await tx<{ plan_id: string }[]>`select plan_id from job_triggers
        where workspace_id=${caller.workspaceId} and status='enabled' and source_kind='inbound_call'
          and source_spec->>'lineId'=${source.lineId}`;
      if (owner)
        throw new AppError(
          409,
          'call_followup_line_conflict',
          'This line already has follow-up. Edit its plan or disable its existing rule.',
          { planId: owner.plan_id },
        );
    }
    if (source.kind !== 'schedule') {
      const object = schema.objectsById.get(source.objectTypeId);
      if (
        !object ||
        !schema.visibleObjectIds.includes(object.id) ||
        (feedSource && !object.isEvent)
      )
        throw fieldError('the trigger object type is unavailable');
      if (source.kind === 'record_change') {
        const [conflict] =
          await tx`select 1 from job_triggers where plan_id=${planId} and status='enabled'
          and source_kind='record_change' and key_mode<>${keyMode} limit 1`;
        if (conflict)
          throw fieldError('record change start triggers on one plan must share a key mode');
        if (
          Boolean(source.fieldKey) !== (source.enteredValue !== undefined) ||
          (source.fieldKey &&
            (!object.activeFields.some((field) => field.key === source.fieldKey) ||
              (source.enteredValue !== null && typeof source.enteredValue === 'object')))
        )
          throw fieldError('a transition needs a visible field key and scalar value');
      }
    }
    const [head] = await tx<
      { position: string; time_zone: string }[]
    >`select coalesce(c.position,0)::text as position,
      coalesce(w.settings->>'timeZone','UTC') as time_zone from workspaces w left join change_counters c on c.workspace_id=w.id where w.id=${caller.workspaceId}`;
    let next: Date | null = null;
    if (source.kind === 'schedule') {
      const invalid = cronProblem(source.cron);
      if (invalid) throw fieldError(invalid);
      next = nextInZone(
        source.cron,
        await jobClock(tx),
        version.consent_scope?.zone ?? head?.time_zone ?? 'UTC',
      );
    }
    const [trigger] = await tx<
      { id: string }[]
    >`insert into job_triggers(workspace_id,plan_id,mode,source_kind,source_spec,key_mode,
      after_position,next_tick_at,created_by,created_at) values(${caller.workspaceId},${planId},${input.mode},${source.kind},${tx.json(jsonValue(source))},
      ${keyMode},${feedSource ? (head?.position ?? '0') : null}::bigint,${next},${tx.json(jsonValue(caller.actor))},clock_timestamp()) returning id`;
    if (!trigger) throw new Error('job trigger insert returned no row');
    if (next)
      await tx`update job_triggers set due_at=${dueWithJitter(trigger.id, next)} where id=${trigger.id}`;
    if (feedSource)
      await tx`update job_plans set feed_position=case when ${inbound} or feed_error is not null then ${head?.position ?? '0'}::bigint
      else coalesce(feed_position,${head?.position ?? '0'}::bigint) end,feed_error=null where id=${planId}`;
    const [saved] = await tx`select * from job_triggers where id=${trigger.id}`;
    return saved;
  }

  async disableTrigger(caller: Caller, planId: string, triggerId: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await this.human(tx, caller, 'write');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      await this.disableRule(tx, caller.workspaceId, planId, triggerId);
    });
  }

  async disableRule(tx: Tx, workspace: string, planId: string, triggerId: string) {
    await lockPlanRouting(tx, workspace, planId);
    const [row] =
      await tx`update job_triggers set status='disabled',blocked_code=null,updated_at=clock_timestamp()
        where workspace_id=${workspace} and plan_id=${planId} and id=${triggerId} returning id`;
    if (!row) throw notFound('job trigger');
    await this.sources.discardHeld(tx, workspace, planId, triggerId);
    await tx`update job_plans p set feed_error=null where p.workspace_id=${workspace} and p.id=${planId}
      and p.feed_error is not null and not exists(select 1 from job_triggers t
        where t.workspace_id=p.workspace_id and t.plan_id=p.id and t.status='enabled'
          and t.source_kind in ('inbound_call','record_event'))`;
  }

  private signature(data: unknown) {
    return createHmac('sha256', this.secret).update(requestHash(data)).digest('hex');
  }

  private async previewVersion(
    tx: Tx,
    caller: Caller,
    plan: Plan,
    version: PreviewVersion,
    access: AuthoringAccess,
    surface: BuildSurface,
  ) {
    const draft = await findJobDraft(tx, caller.workspaceId, { versionId: version.id });
    const browser = surface === 'rest' && !access.cli;
    const own = draft && this.ownsDraft(draft, access);
    if (draft && !version.approved_at && !own && !browser) throw notFound('job plan version');
    if (plan.status === 'archived' || version.withdrawn_at || draft?.successor_id)
      throw browser ? staleVersion() : notFound('job plan version');
    if (draft && jobDraftState(draft) === 'pending' && own) return { visibility: 'details', draft };
    if (browser || (version.approved_at && plan.active_version_id === version.id)) {
      const visibility = jobPreviewAccess(plan, version, access.userId, access.role === 'admin');
      if (visibility) return { visibility, draft };
    } else if (
      plan.kind === 'one_off' ||
      (!draft &&
        !version.approved_at &&
        access.oauth &&
        sameActor(caller.actor, version.created_by))
    ) {
      return { visibility: 'details', draft };
    }
    throw notFound('job plan version');
  }

  preview(
    caller: Caller,
    planId: string,
    versionId: string,
    input: JobPreviewInput,
    surface: BuildSurface = 'rest',
  ) {
    return inWorkspace(this.sql, caller.workspaceId, (tx) =>
      this.previewInTransaction(tx, caller, planId, versionId, input, surface),
    );
  }

  async previewInTransaction(
    tx: Tx,
    caller: Caller,
    planId: string,
    versionId: string,
    input: JobPreviewInput,
    surface: BuildSurface,
    portable = false,
    callSample?: AutomationCallSample,
  ) {
    const access = await this.authoringAccess(tx, caller, surface);
    if (access.role === 'viewer')
      throw forbidden('the workspace role cannot request a job preview');
    const { workspaceId } = caller;
    await lockJobConfiguration(tx, workspaceId);
    const plan = await this.plan(tx, caller, planId, false, access.userId);
    const version = await this.version(tx, workspaceId, planId, versionId);
    const draft = portable
      ? await findJobDraft(tx, workspaceId, { versionId })
      : (await this.previewVersion(tx, caller, plan, version, access, surface)).draft;
    if (
      portable &&
      (!draft ||
        draft.member_id !== access.userId ||
        ['superseded', 'withdrawn'].includes(jobDraftState(draft)))
    )
      throw notFound('current job draft');
    if (draft) this.requireValidated(version);
    const data = normalizedStartInput(version, input.input);
    const focus = await lockJobFocus(tx, workspaceId, input.focusRecordId ?? null);
    if (input.focusRecordId && !focus) throw notFound('job preview focus');
    await checkFencedFocus(tx, caller.workspaceId, focus, version.grant_ceiling.fence);
    await lockPlanRouting(tx, workspaceId, planId);
    if (access.oauth)
      await this.authoringAccess(
        tx,
        caller,
        surface,
        !!draft && jobDraftState(draft) === 'pending',
      );
    if (!portable)
      await recheckCliDataWrite(tx, workspaceId, access.cli, 'editor', {
        kind: 'Previewed job plans',
        event: { type: 'previewed_plan', id: planId, version: versionId },
        detail: `Queued a preview for plan ${planId}, version ${versionId}`,
      });
    const [pending] = await tx<{ count: number }[]>`select count(*)::int as count
        from job_previews where workspace_id=${workspaceId} and plan_id=${planId}
        and requester_id=${access.userId} and status in ('queued','running')`;
    if ((pending?.count ?? 0) >= 3)
      throw new AppError(429, 'job_preview_limit', 'wait for one of your pending previews');
    const permissions = jobAccess(
      await getSchema(tx, workspaceId),
      version.grant_ceiling,
      undefined,
      await jobExternalAccess(tx, workspaceId, version.grant_ceiling),
    ).map(({ text }) => text);
    return createJobPreview(
      tx,
      workspaceId,
      access.userId,
      version,
      focus,
      data,
      permissions,
      access.oauth,
      callSample,
    );
  }

  getPreview(
    caller: Caller,
    planId: string,
    versionId: string,
    id: string,
    surface: BuildSurface = 'rest',
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const access = await this.authoringAccess(tx, caller, surface);
      if (access.role === 'viewer') throw notFound('job preview');
      await lockJobConfiguration(tx, caller.workspaceId);
      const plan = await this.plan(tx, caller, planId, false, access.userId);
      const [version] = await tx<PreviewVersion[]>`
        select id,grant_ceiling,approved_at,withdrawn_at,created_by from job_plan_versions
        where workspace_id=${caller.workspaceId}
          and plan_id=${planId} and id=${requireUuid.parse(versionId)}`;
      if (!version) throw notFound('job plan version');
      const { visibility, draft } = await this.previewVersion(
        tx,
        caller,
        plan,
        version,
        access,
        surface,
      );
      if (access.oauth && draft && jobDraftState(draft) === 'pending')
        await this.authoringAccess(tx, caller, surface, true);
      const report = await readJobPreview(
        tx,
        caller.workspaceId,
        access.userId,
        planId,
        versionId,
        id,
        access.oauth,
      );
      return visibility === 'details' ? report : { ...report, problems: [] };
    });
  }

  private async prepare(
    tx: Tx,
    caller: Caller,
    plan: Plan,
    input: PrepareJobStart,
    identity: { userId: string; credential: string },
  ) {
    const startAt = input.startAt && jobStartAt.parse(input.startAt);
    if (startAt && plan.kind !== 'one_off') throw fieldError('only one-off jobs can be scheduled');
    if (
      plan.status === 'archived' ||
      plan.status === 'paused' ||
      (plan.kind === 'shared' && plan.active_version_id !== input.expectedVersionId) ||
      (plan.kind === 'one_off' && plan.owner_user_id !== identity.userId)
    )
      throw staleVersion();
    await this.requireAgentOn(tx, caller.workspaceId, plan.id);
    const version = await this.version(tx, caller.workspaceId, plan.id, input.expectedVersionId);
    this.requireValidated(version);
    const normalizedInput = normalizedStartInput(version, input.input);
    const accounts = await this.accountBindings(
      tx,
      caller.workspaceId,
      version.grant_ceiling.tools,
      identity.userId,
    );
    await lockJobConfiguration(tx, caller.workspaceId);
    const focus = await lockJobFocus(tx, caller.workspaceId, input.focusRecordId ?? null);
    if (input.focusRecordId && !focus) throw notFound('job focus');
    await checkFencedFocus(tx, caller.workspaceId, focus, version.grant_ceiling.fence);
    const draft =
      plan.kind === 'one_off'
        ? await findJobDraft(tx, caller.workspaceId, { versionId: version.id })
        : undefined;
    const [record] = focus
      ? await tx<{ label: string | null }[]>`
      select label from records where workspace_id=${caller.workspaceId} and id=${focus}`
      : [];
    const member = await liveJobMember(tx, caller.workspaceId, identity.userId);
    const prepared = {
      versionId: version.id,
      focusRecordId: focus,
      principalUserId: identity.userId,
      accounts,
      limits: version.limits,
      ...(startAt && { startAt }),
    };
    const voiceVersionId = version.grant_ceiling.calls
      ? await currentJobVoice(tx, caller.workspaceId, version.grant_ceiling.calls)
      : undefined;
    const blocker =
      voiceVersionId &&
      (await this.linkedVoiceBlocker(
        tx,
        caller.workspaceId,
        version,
        identity.userId,
        voiceVersionId,
      ));
    if (blocker) throw forbidden(blocker.text);
    return {
      ...prepared,
      voiceVersionId,
      name: version.name,
      description: version.description,
      goal: version.goal,
      completionCriteria: version.completion_criteria,
      focusLabel: record?.label ?? null,
      principalName: member?.user_name ?? identity.userId,
      permissions: jobAccess(
        await getSchema(tx, caller.workspaceId),
        version.grant_ceiling,
        undefined,
        await jobExternalAccess(tx, caller.workspaceId, version.grant_ceiling),
      ).map(({ text }) => text),
      input: normalizedInput,
      version,
      draft,
      normalizedInput,
      approvalProof: this.signature({
        workspaceId: caller.workspaceId,
        credential: identity.credential,
        reviewed: jobReviewDigest(version),
        voiceVersionId,
        input: normalizedInput,
        ...prepared,
      }),
    };
  }

  private requireDraftStart(
    prepared: Awaited<ReturnType<Jobs['prepare']>>,
    input: PrepareJobStart,
    requestId?: string,
  ) {
    const { draft, focusRecordId, normalizedInput, startAt, version, voiceVersionId } = prepared;
    const calls = version.grant_ceiling.calls;
    if (
      calls &&
      (!voiceVersionId ||
        (draft && calls.voiceVersionId && calls.voiceVersionId !== voiceVersionId))
    )
      throw changedJobVoice();
    if (startAt && !draft) throw fieldError('a scheduled job needs a prepared draft');
    if (
      draft &&
      (jobDraftState(draft) !== 'pending' ||
        draft.focus_record_id !== focusRecordId ||
        draft.focus_record_id !== (input.focusRecordId ?? null) ||
        requestHash(draft.start_input) !== requestHash(normalizedInput) ||
        (draft.start_at?.getTime() ?? null) !== (startAt ? Date.parse(startAt.at) : null) ||
        draft.start_zone !== (startAt?.timeZone ?? null) ||
        (requestId !== undefined && draft.start_request_id !== requestId))
    )
      throw staleVersion();
  }

  async prepareStart(
    caller: Caller,
    planId: string,
    input: PrepareJobStart,
  ): Promise<PreparedJobStart> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const plan = await this.plan(tx, caller, planId, identity.admin);
      const candidate = await this.prepare(tx, caller, plan, input, identity);
      this.requireDraftStart(candidate, input);
      if (candidate.startAt && new Date(candidate.startAt.at) <= (await jobClock(tx)))
        throw startTimePassed();
      const {
        version,
        normalizedInput: _input,
        draft: _draft,
        voiceVersionId: _voice,
        ...prepared
      } = candidate;
      return { ...prepared, source: version.source, grant: version.grant_ceiling };
    });
  }

  private async prepareRecordBatch(
    tx: Tx,
    caller: Caller,
    planId: string,
    input: JobBulkPrepareInput,
    identity: { userId: string; credential: string },
    lockAccounts = true,
  ) {
    const { workspaceId } = caller;
    if ((await this.plan(tx, caller, planId)).kind !== 'shared') throw notFound('job plan');
    const version = await this.version(tx, workspaceId, planId, input.expectedVersionId);
    this.requireValidated(version);
    const normalized = normalizedStartInput(version, input.input);
    const accounts = await this.accountBindings(
      tx,
      workspaceId,
      version.grant_ceiling.tools,
      identity.userId,
      { lock: lockAccounts },
    );
    await lockJobConfiguration(tx, workspaceId);
    const plan = await this.plan(tx, caller, planId);
    requireSharedVersion(plan, version.id, ['active']);
    await this.requireAgentOn(tx, workspaceId, planId);
    if (!version.approved_at || !version.record_action) throw staleVersion();
    const schema = await getSchema(tx, workspaceId);
    const objectId = version.record_action.objectTypeId;
    if (!schema.visibleObjectIds.includes(objectId)) throw notFound('job record type');
    const records = await tx<{ id: string; label: string | null }[]>`
      select id,label from records where workspace_id=${workspaceId}
        and object_type_id=${objectId} and id=any(${input.recordIds}::uuid[])
        and deleted_at is null and merged_into_id is null and private_to_user is null
      order by id for share`;
    if (records.length !== input.recordIds.length) throw notFound('one or more selected records');
    const calls = version.grant_ceiling.calls;
    const voiceVersionId = calls && (await currentJobVoice(tx, workspaceId, calls));
    const voiceUnavailable = !!calls && !voiceVersionId;
    const blocker =
      voiceVersionId &&
      (await this.linkedVoiceBlocker(tx, workspaceId, version, identity.userId, voiceVersionId));
    if (blocker) throw forbidden(blocker.text);
    const principal = await liveJobMember(tx, workspaceId, identity.userId);
    const scope = {
      workspaceId,
      credential: identity.credential,
      version: jobReviewDigest(version),
      voiceVersionId,
      accounts,
      recordIds: input.recordIds,
    };
    return {
      version,
      voiceUnavailable,
      accounts,
      input: normalized,
      records: records.map((row) => ({ ...row, requestedId: row.id })),
      approvalProof: this.signature({ kind: 'record_action', ...scope, input: normalized }),
      scopeProof: this.signature({ kind: 'record_action_scope', ...scope }),
      principalUserId: identity.userId,
      principalName: principal?.user_name ?? identity.userId,
      permissions: jobAccess(
        schema,
        version.grant_ceiling,
        undefined,
        await jobExternalAccess(tx, workspaceId, version.grant_ceiling),
      ).map(({ text }) => text),
    };
  }

  async prepareBulkStart(caller: Caller, planId: string, input: JobBulkPrepareInput) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const candidate = await this.prepareRecordBatch(
        tx,
        caller,
        planId,
        bulkInput(input),
        identity,
      );
      if (candidate.voiceUnavailable) throw changedJobVoice();
      return candidate;
    });
  }

  async stageBulkStartReview(
    caller: Caller,
    surface: BuildSurface,
    planId: string,
    raw: JobBulkPrepareInput,
  ) {
    if (!caller.person || caller.staff) throw forbidden('job reviews need a workspace member');
    const { workspaceId } = caller;
    const userId = caller.person.id;
    const input = bulkInput(raw);
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      await this.proposer(tx, caller, surface, userId, 'the member cannot prepare a record action');
      return this.stageBulkReviewInTransaction(tx, caller, planId, input, userId);
    });
  }

  private async stageBulkReviewInTransaction(
    tx: Tx,
    caller: Caller,
    planId: string,
    input: JobBulkPrepareInput,
    userId: string,
  ) {
    const { workspaceId } = caller;
    input = bulkInput(input);
    const review = await this.prepareRecordBatch(tx, caller, planId, input, {
      userId,
      credential: 'proposal-only',
    });
    if (review.voiceUnavailable) throw changedJobVoice();
    await lockPlanRouting(tx, workspaceId, planId);
    const [pending] = await tx<{ count: number }[]>`select count(*)::int as count
        from job_bulk_reviews b where b.workspace_id=${workspaceId} and b.plan_id=${planId}
        and b.requester_id=${userId} and b.receipt is null and b.expires_at>clock_timestamp()
        and not exists(select 1 from automation_requests a where a.workspace_id=b.workspace_id
          and a.bulk_review_id=b.id and a.cancelled_at is not null)`;
    if ((pending?.count ?? 0) >= 10)
      throw new AppError(429, 'job_review_limit', 'finish a pending review first');
    return saveBulkReview(tx, workspaceId, userId, planId, { ...input, input: review.input });
  }

  async getBulkStartReview(caller: Caller, planId: string, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'read');
      return loadBulkReview(tx, caller.workspaceId, identity.userId, planId, id);
    });
  }

  /** Declining closes the review at once, as if its half hour had passed. Nothing starts. */
  async declineBulkStartReview(caller: Caller, planId: string, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { userId } = await this.human(tx, caller, 'write');
      const review = await loadBulkReview(tx, caller.workspaceId, userId, planId, id, true);
      if (review.receipt)
        throw conflict('job_review_confirmed', 'These jobs already started. Stop them instead.');
      if (review.status === 'pending') await closeBulkReview(tx, caller.workspaceId, id);
    });
  }

  async confirmBulkStartReview(caller: Caller, planId: string, id: string, approvalProof?: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const cli = caller.cli;
      if (cli && (!cli.windowId || approvalProof !== undefined))
        throw forbidden('Open the browser review to start these jobs.');
      const identity = cli
        ? {
            ...(await this.controlMember(tx, caller, 'write')),
            credential: requestHash(['cli', cli.loginId]),
          }
        : await this.human(tx, caller, 'write');
      const review = await loadBulkReview(
        tx,
        caller.workspaceId,
        identity.userId,
        planId,
        id,
        true,
      );
      if (review.receipt) {
        await recheckCliDecisionWrite(tx, caller.workspaceId, cli, 'editor', false);
        return review.receipt;
      }
      if (review.status === 'expired')
        throw new AppError(410, 'job_review_expired', 'prepare the record action again');
      if (cli) {
        const [authoring] = await tx`select 1 from automation_requests
          where workspace_id=${caller.workspaceId} and bulk_review_id=${id}`;
        if (authoring) throw forbidden('Open the browser review to start these jobs.');
        const prepared = await this.prepareRecordBatch(tx, caller, planId, review.input, identity);
        approvalProof = prepared.approvalProof;
      }
      if (!approvalProof) throw forbidden('The record review requires approval.');
      const result = await this.startRecordBatch(
        tx,
        caller,
        identity,
        planId,
        { ...review.input, approvalProof },
        id,
        'review',
        new Date(review.expiresAt),
      );
      await confirmBulkReviewReceipt(tx, caller.workspaceId, id, result);
      return result;
    });
  }

  async startBulk(
    caller: Caller,
    planId: string,
    input: JobBulkStartInput,
    key: string,
  ): Promise<JobBulkStartReceipt> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      return this.startRecordBatch(tx, caller, identity, planId, input, key, 'manual');
    });
  }

  private async startRecordBatch(
    tx: Tx,
    caller: Caller,
    identity: { userId: string; credential: string },
    planId: string,
    input: JobBulkStartInput,
    key: string,
    source: 'manual' | 'review' | 'automation',
    expiresAt?: Date,
  ): Promise<JobBulkStartReceipt> {
    const { workspaceId } = caller;
    // Automation authoring has already taken the account locks and sends its own notice.
    const portable = source === 'automation';
    const batch = bulkInput(input);
    const hash = requestHash(batch);
    const batchKey = {
      planId,
      sourceKind: `${source}_bulk_start`,
      sourceScope: identity.userId,
      sourceId: keySchema.parse(key),
    };
    const recordKey = (recordId: string) => ({
      ...batchKey,
      sourceKind: `${source}_bulk_record`,
      sourceId: requestHash([batchKey.sourceId, recordId]),
    });
    const replay = async (): Promise<JobBulkStartReceipt | undefined> => {
      if (!(await findReceipt(tx, workspaceId, batchKey, hash, identity.credential))) return;
      const items = [];
      for (const recordId of batch.recordIds) {
        const row = await findReceipt(
          tx,
          workspaceId,
          recordKey(recordId),
          hash,
          identity.credential,
        );
        if (!row?.jobId) throw new Error('record action batch receipt is incomplete');
        items.push({ recordId, jobId: row.jobId, receiptId: row.id });
      }
      return { items };
    };
    const accepted = await replay();
    if (accepted) return accepted;
    const prepared = await this.prepareRecordBatch(tx, caller, planId, batch, identity, !portable);
    await lockPlanRouting(tx, workspaceId, planId);
    const concurrent = await replay();
    if (concurrent) return concurrent;
    if (prepared.voiceUnavailable) throw changedJobVoice();
    if (source === 'review') {
      const [cancelled] = await tx`select 1 from automation_requests
        where workspace_id=${workspaceId} and bulk_review_id=${key} and cancelled_at is not null`;
      if (cancelled)
        throw new AppError(410, 'job_review_expired', 'This automation request was cancelled.');
    }
    if (expiresAt && expiresAt <= (await jobClock(tx)))
      throw new AppError(410, 'job_review_expired', 'prepare the record action again');
    if (!matchApproval(input.approvalProof, prepared.approvalProof))
      throw conflict(
        'job_approval_changed',
        'review these records, the acting accounts, and any voice again',
      );
    const [existing] = await tx<{ id: string; focus_record_id: string }[]>`
      select id,focus_record_id from jobs where workspace_id=${workspaceId} and plan_id=${planId}
        and key_mode='record' and focus_record_id=any(${batch.recordIds}::uuid[])
        and state in ('running','waiting','needs_you') order by id limit 1`;
    if (existing)
      throw new AppError(409, 'job_already_live', 'a selected record already has a live job', {
        jobId: existing.id,
        recordId: existing.focus_record_id,
      });
    const version = prepared.version;
    if (!portable)
      await recheckCliDecisionWrite(
        tx,
        workspaceId,
        caller.cli,
        'editor',
        await jobNotice(
          tx,
          workspaceId,
          version,
          prepared.records.map((record) => record.label ?? record.id),
        ),
      );
    for (const recordId of batch.recordIds)
      if (await jobRules.stopMatches(tx, workspaceId, version.rules, recordId))
        throw stopRuleConflict(recordId);
    const authority = authorityFor(version, identity.userId, false, prepared.accounts, true);
    authority.basis = 'shared_plan';
    const items = [];
    for (const recordId of batch.recordIds) {
      const job = await createJob(tx, workspaceId, {
        planId,
        planKind: 'shared',
        versionId: version.id,
        keyMode: 'record',
        focusRecordId: recordId,
        input: prepared.input,
        limits: version.limits,
        authority,
        startedBy: caller.actor,
      });
      const receipt = await saveReceipt(
        tx,
        workspaceId,
        recordKey(recordId),
        hash,
        'started',
        job.id,
        null,
        identity.credential,
      );
      await appendJobInbox(tx, workspaceId, job, receipt, 'start', { focusRecordId: recordId });
      items.push({ recordId, jobId: job.id, receiptId: receipt.id });
    }
    await saveReceipt(
      tx,
      workspaceId,
      batchKey,
      hash,
      'started',
      items[0]?.jobId,
      null,
      identity.credential,
    );
    return { items };
  }

  async startReceipt(caller: Caller, planId: string, key: string): Promise<DeliveryReceipt | null> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const plan = await this.plan(tx, caller, planId, identity.admin);
      const credential = plan.kind === 'one_off' ? identity.credential : null;
      const [row] = await tx<{ id: string; result_job_id: string }[]>`
        select id,result_job_id from job_delivery_receipts where workspace_id=${caller.workspaceId}
        and plan_id=${planId} and source_kind='manual_start' and source_scope=${identity.userId}
        and source_id=${keySchema.parse(key)} and approval_credential_ref is not distinct from ${credential}
        and disposition='started'`;
      return row
        ? { id: row.id, planId, disposition: 'started', jobId: row.result_job_id, actionId: null }
        : null;
    });
  }

  async start(
    caller: Caller,
    planId: string,
    input: StartJob,
    key: string,
  ): Promise<DeliveryReceipt> {
    const result = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      return this.startInTransaction(tx, caller, planId, input, key, identity);
    });
    if (result.disposition === 'active_job_conflict') {
      const startedBy = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
        const [row] = await tx<
          Pick<JobView, 'started_by'>[]
        >`select started_by from jobs where workspace_id=${caller.workspaceId} and id=${result.jobId}`;
        return row?.started_by;
      });
      throw new AppError(409, 'job_already_live', 'the approved plan already has its job', {
        jobId: result.jobId,
        startedBy,
      });
    }
    return result;
  }

  private async startAutomationOneOff(tx: Tx, caller: Caller, draft: JobDraftRow) {
    if (!draft.start_request_id) throw staleVersion();
    let receipt: DeliveryReceipt;
    try {
      receipt = await this.startInTransaction(
        tx,
        caller,
        draft.plan_id,
        draftStartInput(draft),
        draft.start_request_id,
        {
          userId: draft.member_id,
          admin: false,
          credential: requestHash(['automation', draft.id]),
        },
        true,
      );
    } catch (error) {
      if (error instanceof AppError && error.status === 404)
        throw conflict(
          'job_focus_changed',
          'The focus record is unavailable. Prepare a fresh one-off.',
        );
      throw error;
    }
    if (receipt.disposition !== 'started' || !receipt.jobId) throw staleVersion();
    const plan = await planTarget(tx, caller.workspaceId, draft.plan_id);
    await this.saveAutomationUndo(tx, caller.workspaceId, draft.id, {
      ...planUndo(plan, plan),
      jobs: [receipt.jobId],
    });
  }

  private async startInTransaction(
    tx: Tx,
    caller: Caller,
    planId: string,
    input: StartJob,
    key: string,
    identity: { userId: string; admin: boolean; credential: string },
    automatic = false,
  ) {
    const plan = await this.plan(tx, caller, planId, identity.admin, identity.userId);
    if (plan.kind === 'one_off' && plan.owner_user_id !== identity.userId)
      throw forbidden('only the owner can approve this one-off job');
    const receiptKey = {
      planId,
      sourceKind: 'manual_start',
      sourceScope: identity.userId,
      sourceId: keySchema.parse(key),
    };
    const hash = requestHash({ planId, input });
    const credential = plan.kind === 'one_off' ? identity.credential : null;
    const replay = await findReceipt(tx, caller.workspaceId, receiptKey, hash, credential);
    if (replay) return replay;
    const prepared = await this.prepare(tx, caller, plan, input, identity);
    await lockPlanRouting(tx, caller.workspaceId, planId);
    const prior = await findReceipt(tx, caller.workspaceId, receiptKey, hash, credential);
    if (prior) return prior;
    const current = await this.plan(tx, caller, planId, identity.admin, identity.userId);
    const version = await this.version(tx, caller.workspaceId, planId, input.expectedVersionId);
    if (
      current.status === 'archived' ||
      current.status === 'paused' ||
      version.withdrawn_at ||
      (current.kind === 'shared' && current.active_version_id !== version.id)
    )
      throw staleVersion();
    await this.requireAgentOn(tx, caller.workspaceId, planId);
    if (await jobRules.stopMatches(tx, caller.workspaceId, version.rules, prepared.focusRecordId))
      throw stopRuleConflict(prepared.focusRecordId);
    if (current.kind === 'one_off') {
      this.requireDraftStart(prepared, input, receiptKey.sourceId);
      const proof = input.approvalProof;
      if (!automatic && !matchApproval(proof, prepared.approvalProof))
        throw conflict(
          'job_approval_changed',
          'review the one-off job and its exact account again',
        );
      const [existing] = await tx<
        { id: string }[]
      >`select id from jobs where workspace_id=${caller.workspaceId} and plan_id=${planId}`;
      if (existing)
        return saveReceipt(
          tx,
          caller.workspaceId,
          receiptKey,
          hash,
          'active_job_conflict',
          existing.id,
          null,
          credential,
        );
      await tx`update job_plan_versions set approved_at=clock_timestamp(),approved_by=${tx.json(jsonValue(caller.actor))} where id=${version.id}`;
      await tx`update job_plans set active_version_id=${version.id},status='active' where id=${planId}`;
    } else {
      const existing = await findLiveRecordJob(
        tx,
        caller.workspaceId,
        planId,
        prepared.focusRecordId,
      );
      if (existing)
        return saveReceipt(
          tx,
          caller.workspaceId,
          receiptKey,
          hash,
          'active_job_conflict',
          existing.id,
        );
    }
    const authority = authorityFor(version, identity.userId, false, prepared.accounts);
    authority.basis = current.kind === 'shared' ? 'shared_plan' : 'member';
    const job = await createJob(tx, caller.workspaceId, {
      planId,
      planKind: current.kind,
      versionId: version.id,
      keyMode: prepared.focusRecordId ? 'record' : 'occurrence',
      focusRecordId: prepared.focusRecordId,
      input: prepared.normalizedInput,
      limits: version.limits,
      authority,
      startedBy: caller.actor,
      startAt: prepared.startAt,
    });
    const receipt = await saveReceipt(
      tx,
      caller.workspaceId,
      receiptKey,
      hash,
      'started',
      job.id,
      null,
      credential,
    );
    if (prepared.draft) {
      await tx`update job_drafts set started_job_id=${job.id}
        where workspace_id=${caller.workspaceId} and id=${prepared.draft.id}`;
      await recordLiveParts(tx, caller.workspaceId, { draftId: prepared.draft.id });
    }
    await appendJobInbox(tx, caller.workspaceId, job, receipt, 'start', {
      focusRecordId: prepared.focusRecordId,
    });
    return receipt;
  }

  private async jobForControl(
    tx: Tx,
    caller: Caller,
    jobId: string,
    identity: { userId: string; admin: boolean },
    grantLocks = false,
  ) {
    const [candidate] = await tx<
      JobView[]
    >`select * from jobs where workspace_id=${caller.workspaceId} and id=${requireUuid.parse(jobId)}
      and plan_kind<>'agent'`;
    if (!candidate) throw notFound('job');
    const error = jobControlError(
      { ...identity, canWrite: true },
      candidate.authority.principalUserId,
    );
    if (error) throw error;
    if (grantLocks) await lockAuthority(tx, caller.workspaceId, candidate.authority);
    await lockJobConfiguration(tx, caller.workspaceId);
    await lockPlanRouting(tx, caller.workspaceId, candidate.plan_id);
    const job = await lockJob(tx, caller.workspaceId, jobId);
    if (!job) throw notFound('job');
    return job;
  }

  async note(caller: Caller, jobId: string, text: string, key: string) {
    const body = z.string().trim().min(1).max(8000).parse(text);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.controlMember(tx, caller, 'write', true);
      const job = await this.jobForControl(tx, caller, jobId, identity);
      await recheckCliDataWrite(tx, caller.workspaceId, identity.cli, 'editor', {
        kind: 'Added job notes',
        event: { type: 'added_job_note', id: jobId },
        detail: `Added a note to job ${jobId}`,
      });
      const receipt = await routeJobDelivery(tx, caller.workspaceId, {
        planId: job.plan_id,
        sourceKind: 'note',
        sourceScope: `${jobId}/${identity.userId}`,
        sourceId: keySchema.parse(key),
        kind: 'note',
        payload: { text: body, author: { type: caller.actor.type, id: caller.actor.id } },
        jobIds: [jobId],
      });
      if (receipt.disposition === 'ignored') throw terminalConflict();
      return receipt;
    });
  }

  async answer(caller: Caller, questionId: string, input: JobAnswer) {
    const answer = z
      .union([
        z.strictObject({ text: z.string().trim().min(1).max(8000) }),
        z.strictObject({ option: z.string().min(1).max(1000) }),
      ])
      .parse(input);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const [candidate] = await tx<
        Question[]
      >`select * from job_questions where workspace_id=${caller.workspaceId} and id=${questionId}`;
      if (!candidate || candidate.recipient_user_id !== identity.userId)
        throw notFound('job question');
      const job = await this.jobForControl(tx, caller, candidate.job_id, identity);
      const [question] = await tx<
        Question[]
      >`select * from job_questions where workspace_id=${caller.workspaceId} and id=${questionId} for update`;
      if (!question || question.recipient_user_id !== identity.userId)
        throw notFound('job question');
      const key = {
        planId: job.plan_id,
        sourceKind: 'answer' as const,
        sourceScope: job.id,
        sourceId: questionId,
      };
      const payload = { questionId, ...answer };
      if (question.closed_at || !isLiveJob(job.state)) {
        try {
          const prior = await findReceipt(
            tx,
            caller.workspaceId,
            key,
            requestHash({ kind: 'answer', payload }),
          );
          if (prior) return prior;
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== 'idempotency_conflict') throw error;
        }
        throw conflict('job_question_closed', 'the question already has an answer or is closed');
      }
      if ('option' in answer && !question.options?.includes(answer.option))
        throw fieldError('choose an offered answer');
      await tx`update job_questions set answer=${tx.json(jsonValue(answer))},answered_by=${tx.json(jsonValue(caller.actor))},closed_at=clock_timestamp() where id=${questionId}`;
      return routeJobDelivery(tx, caller.workspaceId, {
        ...key,
        kind: 'answer',
        payload,
        jobIds: [job.id],
      });
    });
  }

  /** Takes back a note its author sent, while no run has read it. */
  async withdrawNote(caller: Caller, jobId: string, receiptId: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.controlMember(tx, caller, 'write');
      const job = await this.jobForControl(tx, caller, jobId, identity);
      await withdrawJobDelivery(tx, caller.workspaceId, job, {
        id: requireUuid.parse(receiptId),
        kind: 'note',
        scope: `${jobId}/${identity.userId}`,
      });
      await recheckCliDecisionWrite(tx, caller.workspaceId, identity.cli, 'editor', {
        kind: 'Withdrew a job note',
        event: { type: 'withdrew_job_note', id: jobId },
        detail: `Withdrew a note to job ${jobId}`,
      });
    });
  }

  /** Takes back one answer and asks the question again, while no run has read the answer. */
  async withdrawAnswer(caller: Caller, questionId: string, receiptId: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const [question] = await tx<
        Question[]
      >`select * from job_questions where workspace_id=${caller.workspaceId} and id=${questionId}`;
      if (!question || question.recipient_user_id !== identity.userId)
        throw notFound('job question');
      const job = await this.jobForControl(tx, caller, question.job_id, identity);
      const [other] = await tx`select 1 from job_questions where workspace_id=${caller.workspaceId}
        and job_id=${job.id} and closed_at is null and id<>${questionId}`;
      if (other) throw deliveryRead();
      await withdrawJobDelivery(tx, caller.workspaceId, job, {
        id: requireUuid.parse(receiptId),
        sourceId: questionId,
        kind: 'answer',
        scope: job.id,
      });
      await tx`update job_questions set answer=null,answered_by=null,closed_at=null
        where workspace_id=${caller.workspaceId} and id=${questionId}`;
    });
  }

  /**
   * Stops every live job of a shared plan, or tries every one that has an error
   * now (§10.5). An admin decision on the active version; jobs a retry cannot
   * start, such as one that still has no access, are not counted.
   */
  async controlPlanJobs(
    caller: Caller,
    planId: string,
    expectedVersionId: string,
    control: 'stop' | 'retry',
  ): Promise<JobPlanJobsResult> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { workspaceId } = caller;
      const { cli } = await this.controlMember(tx, caller, 'admin');
      if (control === 'retry') {
        // Authority locks come before the configuration lock, as a single retry takes them.
        const authorities = await tx<
          { authority: JobAuthority }[]
        >`select distinct authority from jobs
          where workspace_id=${workspaceId} and plan_id=${requireUuid.parse(planId)} and failing_since is not null`;
        await lockAuthorities(
          tx,
          workspaceId,
          authorities.map(({ authority }) => authority),
        );
      }
      await this.adminPlan(tx, caller, planId, expectedVersionId);
      await recheckCliDecisionWrite(tx, workspaceId, cli, 'admin', {
        kind: control === 'stop' ? 'Stopped plan jobs' : 'Retried plan jobs',
        event: { type: control === 'stop' ? 'stopped_plan_jobs' : 'retried_plan_jobs', id: planId },
        urgent: true,
        detail: `${control} jobs in plan ${planId}`,
      });
      if (control === 'retry')
        return { planId, affectedJobs: await this.retryFailing(tx, workspaceId, planId) };
      const jobs = await tx<JobView[]>`select * from jobs where workspace_id=${workspaceId}
        and plan_id=${planId} and state=any(${[...liveJobStates]}::text[]) order by id for update`;
      for (const job of jobs) await closeJob(tx, job, 'stopped', 'person_stopped');
      return { planId, affectedJobs: jobs.length };
    });
  }

  /** Whether a job of this plan has an error a person could retry now. */
  async canRetryFailing(tx: Tx, workspaceId: string, planId: string) {
    const [job] = await tx`select 1 from jobs where workspace_id=${workspaceId}
      and plan_id=${planId} and ${retryable(tx)} limit 1`;
    return !!job;
  }

  /** Tries a plan's jobs that have an error now, and returns how many a retry could start. */
  async retryFailing(tx: Tx, workspaceId: string, planId: string) {
    const jobs = await tx<JobView[]>`select * from jobs where workspace_id=${workspaceId}
      and plan_id=${planId} and ${retryable(tx)} order by id for update`;
    let retried = 0;
    for (const job of jobs) {
      try {
        await this.retryLockedJob(tx, workspaceId, job);
        retried++;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
      }
    }
    return retried;
  }

  /** A plan an admin or its owner reads. A CLI read reports the login's role; a browser session reports admin directly. */
  private async adminOrOwnerPlan(tx: Tx, caller: Caller, planId: string, what: string) {
    const identity = await this.controlMember(tx, caller, 'read');
    const admin = identity.admin || identity.role === 'admin';
    const plan = await this.plan(tx, caller, planId, admin);
    if (!admin && plan.owner_user_id !== identity.userId)
      throw forbidden(`${what} need an admin or the plan owner`);
    return plan;
  }

  /** What a shared plan's jobs are doing (§14): live by state, ended by outcome, sends. */
  async planStats(caller: Caller, planId: string): Promise<JobPlanStats> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const plan = await this.adminOrOwnerPlan(tx, caller, planId, 'plan statistics');
      const live = { running: 0, waiting: 0, needs_you: 0 };
      let failing = 0;
      const ended: JobPlanStats['ended'] = [];
      const rows = await tx<
        { state: JobView['state']; outcome: string | null; count: number; failing: number }[]
      >`
        select state,case when state=any(${[...liveJobStates]}::text[]) then null else outcome end as outcome,
          count(*)::integer as count,count(failing_since)::integer as failing
        from jobs where workspace_id=${caller.workspaceId} and plan_id=${plan.id}
        group by 1,2 order by 3 desc,1,2`;
      for (const row of rows) {
        failing += row.failing;
        if (row.state in live) live[row.state as keyof typeof live] += row.count;
        else
          ended.push({
            state: row.state as 'done' | 'stopped' | 'expired',
            outcome: row.outcome,
            count: row.count,
          });
      }
      const [sends] = await tx<{ n: number; last: Date | null }[]>`select
          count(*) filter (where a.created_at>clock_timestamp()-interval '30 days')::integer as n,
          max(a.created_at) as last from job_actions a
        join jobs j on j.workspace_id=a.workspace_id and j.id=a.job_id
        where a.workspace_id=${caller.workspaceId} and j.plan_id=${plan.id} and a.effect_class='send'
          and a.status in ('done','unknown')`;
      return {
        live,
        failing,
        ended,
        sendsLast30Days: sends?.n ?? 0,
        lastSendAt: sends?.last?.toISOString() ?? null,
      };
    });
  }

  /** A plan's latest sweeps, newest first (§14). */
  async planSweeps(caller: Caller, planId: string, options: JobPage = {}) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const plan = await this.adminOrOwnerPlan(tx, caller, planId, 'sweeps');
      const n = pageSize(options);
      const rows = await tx<
        {
          id: string;
          trigger_id: string;
          tick_at: Date;
          matched: number;
          started: number;
          skipped_live: number;
          skipped_stop: number;
          skipped_reentry: number;
          capped: number;
          started_at: Date;
          finished_at: Date | null;
          stamp: string;
        }[]
      >`select *,started_at::text as stamp from job_sweeps where workspace_id=${caller.workspaceId}
        and plan_id=${plan.id} and ${after(tx, tx`started_at`, tx`id`, options.cursor, true)}
        order by started_at desc,id desc limit ${n + 1}`;
      const result = page(rows, n);
      return {
        ...result,
        items: result.items.map(
          (row): JobSweep => ({
            id: row.id,
            triggerId: row.trigger_id,
            tickAt: row.tick_at.toISOString(),
            matched: row.matched,
            started: row.started,
            skippedLive: row.skipped_live,
            skippedStop: row.skipped_stop,
            skippedReentry: row.skipped_reentry,
            capped: row.capped,
            startedAt: row.started_at.toISOString(),
            finishedAt: row.finished_at?.toISOString() ?? null,
          }),
        ),
      };
    });
  }

  /**
   * What a trigger's filter matches now, before it is saved (§7.3): how many
   * records, five of them, and how many would start a job now (no live job,
   * not stopped by the rule, allowed to enter again, under the start cap).
   */
  async previewTrigger(
    caller: Caller,
    planId: string,
    source: JobTriggerSource,
  ): Promise<JobTriggerPreview> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.controlMember(tx, caller, 'read');
      if (!identity.canWrite) throw forbidden('previewing a trigger needs an editor');
      return this.previewTriggerInTransaction(tx, caller, planId, source, identity.userId);
    });
  }

  async previewTriggerInTransaction(
    tx: Tx,
    caller: Caller,
    planId: string,
    source: JobTriggerSource,
    userId: string,
    candidateId?: string,
    eligibleSample = false,
  ): Promise<JobTriggerPreview> {
    const plan = await this.plan(tx, caller, planId, false, userId);
    const schema = await getSchema(tx, caller.workspaceId);
    if (source.kind === 'inbound_call')
      throw fieldError('call follow-up only starts from new answered calls');
    const spec =
      source.kind === 'schedule'
        ? source.records
        : source.kind === 'record_event'
          ? source.focus && { ...source.focus, reenter: 'always' as const }
          : {
              objectTypeId: source.objectTypeId,
              filter: source.filter,
              reenter: 'always' as const,
            };
    if (!spec) throw fieldError('only a trigger that names records can be previewed');
    const query = sweepQuery(tx, caller.workspaceId, schema, spec);
    if (query.object.isEvent) throw fieldError('a trigger filter needs a visible record type');
    const versionId = candidateId ?? plan.active_version_id;
    const [version] = versionId
      ? await tx<
          JobVersion[]
        >`select * from job_plan_versions where workspace_id=${caller.workspaceId}
            and plan_id=${planId} and id=${versionId}`
      : [];
    const stop = version?.rules?.stopWhen;
    let stopClause = tx`false`;
    if (stop) {
      try {
        const stopObject = jobFilterObject(schema, stop.objectTypeId);
        stopClause = tx`exists (select 1 from records r where ${jobFilterClause(tx, caller.workspaceId, schema, stopObject, stop.filter)} and r.id=f.focus)`;
      } catch {
        stopClause = tx`true`;
      }
    }
    const reenter = spec.reenter;
    const days = typeof reenter === 'object' ? reenter.afterDays : 0;
    const eligible = tx`with m as (select r.id,${query.focus} as focus from records r where ${query.where}),
      f as (select distinct focus from m where focus is not null), eligible as (select focus from f where not exists (
        select 1 from jobs j where j.workspace_id=${caller.workspaceId} and j.plan_id=${plan.id}
          and j.focus_record_id=f.focus and (j.state=any(${[...liveJobStates]}::text[])
            or (${reenter !== 'always'} and j.ended_at is not null
              and (${reenter === 'never'} or j.ended_at>clock_timestamp()-${days}*interval '24 hours')))) and not ${stopClause})`;
    const [counts] = await tx<{ matched: number; would_start: number }[]>`${eligible}
      select (select count(*)::int from m) as matched,(select count(*)::int from eligible) as would_start`;
    const sample = eligibleSample
      ? await tx<{ id: string; label: string | null }[]>`${eligible}
      select r.id,r.label from eligible e join records r on r.workspace_id=${caller.workspaceId} and r.id=e.focus
      where r.deleted_at is null and r.merged_into_id is null and r.private_to_user is null order by r.id limit 3`
      : await tx<
          { id: string; label: string | null }[]
        >`select r.id,r.label from records r where ${query.where} order by r.id limit 5`;
    const cap =
      source.kind === 'schedule'
        ? ((spec as { maxStarts?: number }).maxStarts ?? JOB_SWEEP_DEFAULT_STARTS)
        : Infinity;
    return {
      matched: counts?.matched ?? 0,
      sample,
      wouldStart: Math.min(
        counts?.would_start ?? 0,
        cap,
        Math.max(0, JOB_PLAN_LIVE_JOBS_MAX - (await liveJobCount(tx, caller.workspaceId, plan.id))),
      ),
    };
  }

  async stop(caller: Caller, jobId: string): Promise<JobView> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.controlMember(tx, caller, 'write', true);
      const job = await this.jobForControl(tx, caller, jobId, identity);
      await recheckCliDataWrite(
        tx,
        caller.workspaceId,
        identity.cli,
        'editor',
        job.state === 'stopped'
          ? false
          : {
              kind: 'Stopped jobs',
              event: { type: 'stopped_job', id: jobId },
              detail: `Stopped job ${jobId}`,
            },
      );
      if (job.state === 'stopped') return job;
      if (!isLiveJob(job.state)) throw terminalConflict();
      await closeJob(tx, job, 'stopped', 'person_stopped');
      return (await lockJob(tx, caller.workspaceId, jobId)) as JobView;
    });
  }

  async retry(caller: Caller, jobId: string): Promise<JobView> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.controlMember(tx, caller, 'write', true);
      const job = await this.jobForControl(tx, caller, jobId, identity, true);
      await recheckCliDataWrite(tx, caller.workspaceId, identity.cli, 'editor', {
        kind: 'Retried jobs',
        event: { type: 'retried_job', id: jobId },
        urgent: true,
        detail: `Retried job ${jobId}`,
      });
      return this.retryLockedJob(tx, caller.workspaceId, job);
    });
  }

  /** The caller holds the job's grant, configuration, routing and row locks. */
  async retryLockedJob(tx: Tx, workspaceId: string, job: JobView): Promise<JobView> {
    const error = jobRetryError(job, await jobClock(tx));
    if (error) throw error;
    await checkLiveAuthority(tx, workspaceId, job);
    // The error stays until a run succeeds: retrying changes when, not whether it is fixed.
    const [saved] = await tx<
      JobView[]
    >`update jobs set retry_after=null,next_run_at=clock_timestamp() where id=${job.id} returning *`;
    if (!saved) throw notFound('job');
    return saved;
  }

  async acknowledgeMissedStart(caller: Caller, jobId: string) {
    return inWorkspace(this.sql, caller.workspaceId, (tx) =>
      this.acknowledgeMissedStartInTransaction(tx, caller, jobId),
    );
  }

  async acknowledgeMissedStartInTransaction(tx: Tx, caller: Caller, jobId: string) {
    const identity = await this.human(tx, caller, 'write');
    const job = await this.jobForControl(tx, caller, jobId, identity);
    if (job.plan_kind !== 'one_off' || job.authority.principalUserId !== identity.userId)
      throw notFound('job');
    if (job.state_reason !== 'missed_start') {
      if (!missedStart(job, await jobClock(tx)))
        throw conflict('job_start_not_missed', 'Only a missed start can be acknowledged.');
      await closeMissedStart(tx, job);
    }
    await tx`update jobs set missed_start_acknowledged_at=clock_timestamp()
        where id=${jobId} and missed_start_acknowledged_at is null`;
  }

  async authorizeActionRetry(
    caller: Caller,
    jobId: string,
    actionId: string,
    input: ActionRetry,
    key: string,
  ): Promise<JobAction> {
    return inWorkspace(this.sql, caller.workspaceId, (tx) =>
      this.authorizeActionRetryInTransaction(tx, caller, jobId, actionId, input, key),
    );
  }

  /** A send whose first result is unknown, for a review of sending it again. */
  async unknownSend(tx: Tx, workspaceId: string, jobId: string, actionId: string) {
    const action = await readAction(tx, workspaceId, jobId, actionId);
    return action.status === 'unknown' && action.effect_class === 'send' && !action.retry_of
      ? action
      : undefined;
  }

  async authorizeActionRetryInTransaction(
    tx: Tx,
    caller: Caller,
    jobId: string,
    actionId: string,
    input: ActionRetry,
    key: string,
  ): Promise<JobAction> {
    const identity = await this.human(tx, caller, 'write');
    const job = await this.jobForControl(tx, caller, jobId, identity, true);
    if (job.authority.principalUserId !== identity.userId)
      throw forbidden('the sending member must authorize another send');
    const source = {
      planId: job.plan_id,
      sourceKind: 'action_retry',
      sourceScope: `${jobId}/${identity.userId}`,
      sourceId: keySchema.parse(key),
    };
    const hash = requestHash({ actionId, input });
    const prior = await findReceipt(tx, caller.workspaceId, source, hash);
    if (prior?.actionId) return readAction(tx, caller.workspaceId, jobId, prior.actionId);
    if (!isLiveJob(job.state) || job.expires_at <= (await jobClock(tx))) throw terminalConflict();
    await checkLiveAuthority(tx, caller.workspaceId, job);
    const action = await readAction(tx, caller.workspaceId, jobId, actionId, true);
    const [existing] = await tx<
      JobAction[]
    >`select * from job_actions where job_id=${jobId} and retry_of=${actionId}`;
    if (
      !input.acknowledgeUnknown ||
      action.status !== 'unknown' ||
      action.effect_class !== 'send' ||
      action.retry_of ||
      input.expectedRequestHash !== action.request_hash ||
      (existing && !isRuleRefusal(existing))
    )
      throw conflict('job_action_not_retryable', 'this unknown send cannot be authorized again');
    const replacement = await reserveActionReplacement(
      tx,
      action,
      caller.workspaceId,
      job.limits.maxSends,
      { ...caller.actor },
    );
    const accepted = await saveReceipt(
      tx,
      caller.workspaceId,
      source,
      hash,
      'delivered',
      job.id,
      replacement.id,
    );
    await appendJobInbox(tx, caller.workspaceId, job, accepted, 'action_retry', {
      actionId: replacement.id,
    });
    return replacement;
  }

  async plans(caller: Caller, options: JobPage = {}) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
        throw forbidden('read scope required');
      const n = pageSize(options);
      const rows = await tx<
        (Plan & { stamp: string })[]
      >`select id,kind,status,owner_user_id,active_version_id,created_at,created_at::text as stamp
        from job_plans where workspace_id=${caller.workspaceId} and kind<>'agent' and (kind='shared' or owner_user_id=${caller.userId ?? null} or ${this.humanAdmin(caller)})
        and ${after(tx, tx`created_at`, tx`id`, options.cursor, true)} order by created_at desc,id desc limit ${n + 1}`;
      return page(rows, n);
    });
  }

  async getPlan(caller: Caller, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
        throw forbidden('read scope required');
      const plan = await this.plan(tx, caller, id, this.humanAdmin(caller));
      const rows = await tx<
        JobVersion[]
      >`select * from job_plan_versions where workspace_id=${caller.workspaceId}
        and plan_id=${id} order by number desc limit 100`;
      const versions = rows.map(({ source: _source, validation, ...version }) => ({
        ...version,
        validation: {
          status: validation.status,
          ...(validation.status === 'invalid' ? { problems: validation.problems } : {}),
        },
        approvalDigest: jobReviewDigest(version),
      }));
      const triggers =
        await tx`select id,mode,source_kind,source_spec,status,key_mode,next_tick_at,due_at,blocked_code
        from job_triggers where workspace_id=${caller.workspaceId} and plan_id=${id} order by created_at,id limit 100`;
      return { ...plan, versions, triggers };
    });
  }

  private humanAdmin(caller: Caller) {
    return (
      caller.actor.type === 'user' &&
      caller.person?.check.kind === 'session' &&
      caller.scopes.includes('admin')
    );
  }

  async list(caller: Caller, options: JobFilter = {}) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
        throw forbidden('read scope required');
      const n = pageSize(options);
      const rows = await tx<
        (Pick<
          JobView,
          'id' | 'plan_id' | 'version_id' | 'state' | 'started_at' | 'ended_at' | 'focus_record_id'
        > & { stamp: string })[]
      >`
        select id,plan_id,version_id,state,started_at,ended_at,focus_record_id,started_at::text as stamp from jobs
        where workspace_id=${caller.workspaceId} and plan_kind<>'agent' and (${this.humanAdmin(caller)} or authority->>'principalUserId'=${caller.userId ?? null})
        and (${options.planId ?? null}::uuid is null or plan_id=${options.planId ?? null})
        and (${options.focusRecordId ?? null}::uuid is null or focus_record_id=${options.focusRecordId ?? null})
        and (${options.state ?? null}::text is null or state=${options.state ?? null})
        and ${after(tx, tx`started_at`, tx`id`, options.cursor, true)} order by started_at desc,id desc limit ${n + 1}`;
      return page(rows, n);
    });
  }

  private async visibleJob(tx: Tx, caller: Caller, id: string) {
    if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
      throw forbidden('read scope required');
    const [job] = await tx<
      JobView[]
    >`select * from jobs where workspace_id=${caller.workspaceId} and id=${id} and plan_kind<>'agent'
      and (${this.humanAdmin(caller)} or authority->>'principalUserId'=${caller.userId ?? null})`;
    if (!job) throw notFound('job');
    return job;
  }

  async get(caller: Caller, jobId: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const job = await this.visibleJob(tx, caller, jobId);
      const [question] =
        await tx`select id,question,options,created_at from job_questions where workspace_id=${caller.workspaceId}
        and job_id=${jobId} and recipient_user_id=${caller.userId ?? null} and closed_at is null`;
      const [metadata] = await tx<
        { goal: string; completion_criteria: string; focus_label: string | null }[]
      >`
        select v.goal,v.completion_criteria,r.label as focus_label from job_plan_versions v left join records r
        on r.workspace_id=v.workspace_id and r.id=${job.focus_record_id}
        where v.workspace_id=${caller.workspaceId} and v.id=${job.version_id}`;
      return { ...job, ...metadata, question: question ?? null };
    });
  }

  async runs(caller: Caller, jobId: string, options: JobPage = {}) {
    return this.history(caller, jobId, options, 'runs');
  }
  async actions(caller: Caller, jobId: string, options: JobPage = {}) {
    return this.history(caller, jobId, options, 'actions');
  }
  private async history(caller: Caller, jobId: string, options: JobPage, kind: 'runs' | 'actions') {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await this.visibleJob(tx, caller, jobId);
      const n = pageSize(options);
      const rows =
        kind === 'runs'
          ? await tx<
              { id: string; stamp: string }[]
            >`select id,number,state,attempt,claimed_at,finished_at,reported_ending,
        log_line,changed,failure_code,claimed_at::text as stamp from job_runs where workspace_id=${caller.workspaceId} and job_id=${jobId}
        and ${after(tx, tx`claimed_at`, tx`id`, options.cursor, true)} order by claimed_at desc,id desc limit ${n + 1}`
          : await tx<
              { id: string; stamp: string }[]
            >`select id,kind,operation,intent_key,request_hash,status,error_code,created_at,
        finished_at,created_at::text as stamp from job_actions where workspace_id=${caller.workspaceId} and job_id=${jobId}
        and ${after(tx, tx`created_at`, tx`id`, options.cursor, true)} order by created_at desc,id desc limit ${n + 1}`;
      return page(rows, n);
    });
  }
}
