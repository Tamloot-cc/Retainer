import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  type Actor,
  checkInputSchema,
  inputSchema,
  type JobBulkPrepareInput,
  type JobBulkStartInput,
  type JobBulkStartReceipt,
  type JobDraftCard,
  type JobDraftInput,
  type JobHeldInput,
  type JobHeldResult,
  type JobPlan,
  type JobPreviewInput,
  type JobRunNowInput,
  jobBulkPrepareInput,
  jobRecordActionConfig,
  sameActor,
} from '@retainer/shared';
import { z } from 'zod';
import { type BuildSurface, prepareAccess } from '../builds/service.js';
import type { Caller } from '../caller.js';
import { CLI_CLIENT_ID, recheckCliDataWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { inWorkspace, jsonValue, lockExtension, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { validateInput } from '../extension-runtime/queue.js';
import { installedTools } from '../extensions/tools.js';
import { requestHash } from '../idempotency.js';
import { readAction, reserveActionReplacement } from '../job-runtime/actions.js';
import {
  checkJobAccount,
  checkLiveAuthority,
  liveJobMember,
  lockAuthority,
  lockJobMember,
} from '../job-runtime/authority.js';
import { isJobCliDecision, jobCliIdentity } from '../job-runtime/cli-access.js';
import { cronProblem, nextInZone } from '../job-runtime/cron.js';
import {
  appendJobInbox,
  createJob,
  findLiveRecordJob,
  findReceipt,
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
  saveReceipt,
} from '../job-runtime/delivery.js';
import { canEditJobPlan, jobPermissions, jobReviewDigest } from '../job-runtime/review.js';
import {
  closeJob,
  fenceJobRun,
  isLiveJob,
  jobClock,
  lockJob,
  openRun,
  terminalConflict,
} from '../job-runtime/state.js';
import {
  type ActionRetry,
  ceilingSchema,
  type DeliveryReceipt,
  intentStepsSchema,
  type JobAccountBinding,
  type JobAction,
  type JobAnswer,
  type JobValidation,
  type JobVersion,
  type JobView,
  type KeyMode,
  limitsSchema,
  objectSchema,
  type PlanKind,
  type PreparedJobStart,
  type PrepareJobStart,
  type StartJob,
  type TriggerSource,
  triggerSourceSchema,
} from '../job-runtime/types.js';
import { getSchema } from '../schema/compiled.js';
import { confirmBulkReviewReceipt, loadBulkReview, saveBulkReview } from './bulk-reviews.js';
import { createJobPreview, jobPreviewAccess, readJobPreview } from './previews.js';
import { authorityFor, dueWithJitter, JobSources, lockJobFocus } from './sources.js';
import { jobToolBinding, jobToolReady, matchesJobTool } from './tool-contracts.js';

const sourceSchema = z.strictObject({
  goal: z.string().min(1).max(5000),
  completionCriteria: z.string().min(1).max(5000),
  source: z.string().min(1),
  sdkVersion: z.string().min(1).max(100).default('1'),
  inputSchema,
  grantCeiling: ceilingSchema,
  limits: limitsSchema,
  intentSteps: intentStepsSchema,
  recordAction: jobRecordActionConfig.optional(),
});
export type NewJobVersion = z.input<typeof sourceSchema>;
export type JobTriggerSpec =
  | TriggerSource
  | { kind: 'record_event'; objectId: string }
  | {
      kind: 'record_change';
      objectId: string;
      operation: 'create' | 'update';
      transition?: { fieldKey: string; enteredValue: string | number | boolean | null };
    };
type Plan = {
  id: string;
  kind: PlanKind;
  status: JobPlan['status'];
  owner_user_id: string | null;
  active_version_id: string | null;
  created_at: Date;
};
type PreviewVersion = Pick<JobVersion, 'id' | 'grant_ceiling' | 'approved_at' | 'withdrawn_at'> & {
  created_by: Actor;
};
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
const staleVersion = () => conflict('stale_version', 'the plan version has changed');
const requireUuid = z.uuid();
const keySchema = z.string().min(1).max(200);
const pageSize = (options: JobPage) => Math.min(100, Math.max(1, options.limit ?? 40));

function fieldError(message: string) {
  return new AppError(422, 'invalid_job_spec', message);
}

export { jobReviewDigest } from '../job-runtime/review.js';

function normalizeVersion(input: unknown) {
  const parsed = sourceSchema.safeParse(input);
  if (!parsed.success || Buffer.byteLength(parsed.data.source) > 65536)
    throw fieldError('the plan version is invalid or exceeds source limits');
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
  return version;
}

function normalizedStartInput(version: JobVersion, input: unknown) {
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
  if (
    plan.kind !== 'shared' ||
    !statuses.includes(plan.status) ||
    plan.active_version_id !== versionId
  )
    throw staleVersion();
}

export class Jobs {
  readonly sources: JobSources;
  private readonly secret: string | Buffer;
  constructor(
    private readonly sql: Sql,
    private readonly options: { catalog?: RuntimeCatalog; approvalSecret?: string | Buffer } = {},
  ) {
    this.secret = options.approvalSecret ?? randomBytes(32);
    this.sources = new JobSources(sql);
  }

  private async human(tx: Tx, caller: Caller, scope: 'read' | 'write' | 'admin') {
    const check = caller.person?.check;
    if (caller.actor.type !== 'user' || !caller.userId || caller.staff || check?.kind !== 'session')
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

  /** Browser review stays on human(). Only explicitly opted-in controls use this admission. */
  private async controlMember(tx: Tx, caller: Caller, scope: 'read' | 'write' | 'admin') {
    const cli = jobCliIdentity(caller);
    if (!cli) return { ...(await this.human(tx, caller, scope)), cli: undefined };
    if (scope !== 'read' && !isJobCliDecision(caller, cli))
      throw forbidden('this job control needs a first-party CLI decision');
    await lockSchemaShared(tx, caller.workspaceId);
    await lockJobMember(tx, caller.workspaceId, cli.userId);
    const [access] = await tx<{ role: string | null }[]>`
      select role from retainer_cli_access(${cli.userId}::uuid, ${CLI_CLIENT_ID},
        ${cli.loginId}::uuid, ${caller.workspaceId}::uuid)`;
    const role = access?.role;
    const canWrite = role === 'admin' || role === 'editor';
    if (!role || (scope === 'admin' && role !== 'admin') || (scope === 'write' && !canWrite))
      throw forbidden('the CLI login cannot make this job control decision');
    // CLI job-level controls act on owned jobs. Plan-level admin decisions are separate.
    return { userId: cli.userId, admin: scope === 'admin', canWrite, cli };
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
    >`select * from job_plans where workspace_id=${caller.workspaceId} and id=${requireUuid.parse(planId)}`;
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

  private checkEditor(plan: Plan, userId: string, admin: boolean) {
    if (!canEditJobPlan(plan, userId, admin))
      throw forbidden('this plan requires its human approver');
  }

  async createPlan(caller: Caller, kind: PlanKind) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { userId } = await this.human(tx, caller, kind === 'shared' ? 'admin' : 'write');
      return this.insertPlan(tx, caller, kind, userId);
    });
  }

  private async insertPlan(tx: Tx, caller: Caller, kind: PlanKind, userId: string) {
    const [plan] = await tx<
      Plan[]
    >`insert into job_plans(workspace_id,kind,owner_user_id,created_by)
      values(${caller.workspaceId},${kind},${kind === 'one_off' ? userId : null},${tx.json(jsonValue(caller.actor))}) returning *`;
    if (!plan) throw new Error('job plan insert returned no row');
    return plan;
  }

  async createVersion(caller: Caller, planId: string, input: unknown) {
    const version = normalizeVersion(input);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { userId, admin } = await this.human(tx, caller, 'write');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const plan = await this.plan(tx, caller, planId, admin);
      this.checkEditor(plan, userId, admin);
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
    if (plan.kind === 'one_off' && version.grantCeiling.triggerMember)
      throw fieldError('a one-off version cannot run from a trigger');
    if (
      version.recordAction &&
      (plan.kind !== 'shared' ||
        !schema.visibleObjectIds.includes(version.recordAction.objectTypeId))
    )
      throw fieldError('record actions require a shared plan and a visible record type');
    const [saved] = await tx<
      JobVersion[]
    >`insert into job_plan_versions(workspace_id,plan_id,number,goal,completion_criteria,
        source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,record_action,created_by)
        values(${caller.workspaceId},${plan.id},(select coalesce(max(number),0)+1 from job_plan_versions where plan_id=${plan.id}),
        ${version.goal},${version.completionCriteria},${version.source},${createHash('sha256').update(version.source).digest('hex')},${version.sdkVersion},
        ${tx.json(jsonValue(version.inputSchema))},${tx.json(jsonValue(version.intentSteps))},${tx.json(jsonValue(version.grantCeiling))},${tx.json(jsonValue(version.limits))},
        ${version.recordAction ? tx.json(version.recordAction) : null},${tx.json(jsonValue(caller.actor))}) returning *`;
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

  /** A builder may stage an immutable version while the member retains the approval. */
  async proposeDraft(
    caller: Caller,
    surface: BuildSurface,
    draft: JobDraftInput,
    input: unknown,
  ): Promise<JobDraftCard> {
    if (!caller.person || caller.staff) throw forbidden('job drafts need a workspace member');
    const userId = caller.person.id;
    const version = normalizeVersion(input);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const member = await this.proposer(
        tx,
        caller,
        surface,
        userId,
        'the member cannot propose job plans',
      );
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const plan =
        draft.kind === 'shared' && draft.planId
          ? await this.plan(tx, caller, draft.planId, member.role === 'admin')
          : await this.insertPlan(tx, caller, draft.kind, userId);
      if (
        draft.kind === 'shared' &&
        (plan.kind !== 'shared' || (draft.planId && member.role !== 'admin'))
      )
        throw forbidden('only an admin can edit this shared job plan');
      const saved = await this.insertVersion(tx, caller, plan, version);
      if (draft.kind === 'shared')
        return {
          kind: 'job_plan',
          planId: plan.id,
          versionId: saved.id,
          goal: saved.goal,
          ...(draft.triggers ? { triggers: draft.triggers } : {}),
        };
      return {
        kind: 'job_start',
        planId: plan.id,
        requestId: randomUUID(),
        start: {
          expectedVersionId: saved.id,
          input: draft.input,
          ...(draft.focusRecordId ? { focusRecordId: draft.focusRecordId } : {}),
        },
      };
    });
  }

  async chatDraftStatus(caller: Caller, planId: string, versionId: string) {
    if (!caller.person || caller.staff) throw forbidden('job drafts need a workspace member');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await prepareAccess(tx, caller, 'chat', true);
      const [version] = await tx<
        {
          created_by: Actor;
          status: JobValidation['status'];
          problems: unknown;
          withdrawn_at: Date | null;
          archived: boolean;
        }[]
      >`select v.created_by,v.validation->>'status' as status,v.validation->'problems' as problems,
          v.withdrawn_at,p.status='archived' as archived
        from job_plan_versions v join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
        where v.workspace_id=${caller.workspaceId} and v.plan_id=${planId} and v.id=${versionId}`;
      if (!version || !sameActor(caller.actor, version.created_by))
        throw notFound('job plan version');
      if (version.archived) return { status: 'archived' };
      if (version.withdrawn_at) return { status: 'withdrawn' };
      return {
        status: version.status,
        ...(version.status === 'invalid' ? { problems: version.problems } : {}),
      };
    });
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
        Buffer.byteLength(artifact.javascript) > 131072 ||
        createHash('sha256').update(artifact.javascript).digest('hex') !== artifact.compiledDigest
      ) {
        throw fieldError(
          'validation must include the compiled artifact for this exact source and SDK',
        );
      }
    }
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const [row] = await tx<
        JobVersion[]
      >`update job_plan_versions set validation=${tx.json(jsonValue(validation))}
        where workspace_id=${workspaceId} and plan_id=${planId} and id=${versionId} and source_digest=${validation.sourceDigest}
        and sdk_version=${validation.sdkVersion} and validation->>'status'='pending' and approved_at is null and withdrawn_at is null
        and (${attempt ?? null}::int is null or (job_plan_versions.validation->>'attempt')::int=${attempt ?? null}) returning *`;
      if (row) return row;
      const prior = await this.version(tx, workspaceId, planId, versionId);
      if (requestHash(prior.validation) === requestHash(validation)) return prior;
      throw staleVersion();
    });
  }

  async claimValidation(workspaceId: string) {
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const [version] = await tx<
        (JobVersion & { validation: { status: 'pending'; attempt: number } })[]
      >`with candidate as (
          select v.id from job_plan_versions v join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
          where v.workspace_id=${workspaceId} and v.validation->>'status'='pending'
            and v.approved_at is null and v.withdrawn_at is null and p.status<>'archived'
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

  private async accountBindings(
    tx: Tx,
    workspaceId: string,
    version: JobVersion,
    userId: string,
  ): Promise<JobAccountBinding[]> {
    if (!version.grant_ceiling.tools.length) return [];
    if (!this.options.catalog)
      throw conflict('job_tools_unavailable', 'the jobs extension catalog is unavailable');
    const registrations = [
      ...new Set(version.grant_ceiling.tools.map((tool) => tool.registrationId)),
    ].sort();
    for (const id of registrations) await lockExtension(tx, workspaceId, id, true);
    const installed = await installedTools(tx, this.options.catalog);
    const accounts = new Map<string, JobAccountBinding>();
    for (const grant of version.grant_ceiling.tools) {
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
      if (tool.connection === 'member' && !connection)
        throw conflict('job_authority_lost', 'connect the reviewed tool account first');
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
        const accounts = await this.accountBindings(tx, caller.workspaceId, version, userId);
        if (
          requestHash(accounts) !== requestHash(named.accounts) ||
          digest !== jobReviewDigest(version)
        )
          throw staleVersion();
      }
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const [saved] = withdraw
        ? await tx<
            JobVersion[]
          >`update job_plan_versions set consent_withdrawn_at=coalesce(consent_withdrawn_at,clock_timestamp())
        where workspace_id=${caller.workspaceId} and id=${versionId} and consented_by=${userId} returning *`
        : await tx<
            JobVersion[]
          >`update job_plan_versions set consented_by=${userId},consented_at=coalesce(consented_at,clock_timestamp()),consent_digest=${digest}
          where workspace_id=${caller.workspaceId} and id=${versionId} and withdrawn_at is null and consent_withdrawn_at is null returning *`;
      if (!saved) throw staleVersion();
      return saved;
    });
  }

  async approveVersion(
    caller: Caller,
    planId: string,
    versionId: string,
    expectedActiveVersionId: string | null,
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await this.human(tx, caller, 'admin');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const plan = await this.plan(tx, caller, planId, true);
      if (
        plan.kind !== 'shared' ||
        plan.status === 'archived' ||
        plan.active_version_id !== expectedActiveVersionId
      )
        throw staleVersion();
      const version = await this.version(tx, caller.workspaceId, planId, versionId);
      this.requireValidated(version);
      const named = version.grant_ceiling.triggerMember;
      if (
        named &&
        (version.consented_by !== named.userId ||
          version.consent_digest !== jobReviewDigest(version) ||
          version.consent_withdrawn_at)
      )
        throw conflict(
          'job_consent_required',
          'the named member must consent to this exact version',
        );
      const [trigger] =
        await tx`select 1 from job_triggers where plan_id=${planId} and status='enabled' and mode='start' limit 1`;
      if (trigger) validateInput(inputSchema.parse(version.input_schema), {});
      if (trigger && !named)
        throw conflict(
          'job_consent_required',
          'enabled start triggers require a named consenting member',
        );
      await tx`update job_plan_versions set approved_at=coalesce(approved_at,clock_timestamp()),approved_by=coalesce(approved_by,${tx.json(jsonValue(caller.actor))}::jsonb)
        where workspace_id=${caller.workspaceId} and id=${versionId}`;
      await tx`update job_plans set active_version_id=${versionId},
        status=case when status='paused' then status else 'active' end,
        updated_at=clock_timestamp() where id=${planId}`;
      return this.version(tx, caller.workspaceId, planId, versionId);
    });
  }

  async archive(caller: Caller, planId: string) {
    return this.closePlan(caller, planId);
  }

  private async setPlanPause(tx: Tx, workspaceId: string, plan: Plan, status: 'active' | 'paused') {
    if (status === plan.status) return;
    await tx`update job_plans set status=${status},updated_at=clock_timestamp()
      where workspace_id=${workspaceId} and id=${plan.id}`;
    if (status === 'paused') {
      const leased = await tx<JobView[]>`select j.* from jobs j
        where j.workspace_id=${workspaceId} and j.plan_id=${plan.id} and exists (
          select 1 from job_runs r where r.workspace_id=j.workspace_id and r.job_id=j.id and r.state='leased'
        ) order by j.id for update`;
      for (const job of leased) await fenceJobRun(tx, job, 'plan_paused', true);
      return;
    }
    const [workspace] = await tx<{ time_zone: string }[]>`
      select coalesce(settings->>'timeZone','UTC') as time_zone from workspaces where id=${workspaceId}`;
    const now = await jobClock(tx);
    const schedules = await tx<{ id: string; cron: string }[]>`
      select id,source_spec->>'cron' as cron from job_triggers where workspace_id=${workspaceId}
        and plan_id=${plan.id} and status='enabled' and source_kind='schedule' and next_tick_at<=${now}
      order by id for update`;
    for (const schedule of schedules) {
      const next = nextInZone(schedule.cron, now, workspace?.time_zone ?? 'UTC');
      await tx`update job_triggers set next_tick_at=${next},due_at=${dueWithJitter(schedule.id, next)}
        where id=${schedule.id}`;
    }
  }

  private async adminPlan(tx: Tx, caller: Caller, planId: string, expectedVersionId: string) {
    await lockJobConfiguration(tx, caller.workspaceId, true);
    const plan = await this.plan(tx, caller, planId, true);
    requireSharedVersion(plan, expectedVersionId, ['active', 'paused']);
    await lockPlanRouting(tx, caller.workspaceId, planId);
    return plan;
  }

  async pause(caller: Caller, planId: string, expectedVersionId: string, paused: boolean) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { cli } = await this.controlMember(tx, caller, 'admin');
      const plan = await this.adminPlan(tx, caller, planId, expectedVersionId);
      await recheckCliDataWrite(tx, caller.workspaceId, cli, 'admin');
      await this.setPlanPause(tx, caller.workspaceId, plan, paused ? 'paused' : 'active');
    });
  }

  async held(caller: Caller, planId: string, input: JobHeldInput): Promise<JobHeldResult> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { workspaceId } = caller;
      const { cli } = await this.controlMember(tx, caller, 'admin');
      const plan = await this.adminPlan(tx, caller, planId, input.expectedVersionId);
      await recheckCliDataWrite(tx, workspaceId, cli, 'admin');
      if (plan.status !== 'paused') throw conflict('job_plan_not_paused', 'pause the plan first');
      const held = await tx<JobView[]>`select j.* from jobs j where j.workspace_id=${workspaceId}
        and j.plan_id=${planId} and j.state in ('running','waiting','needs_you','stuck')
        and (j.next_run_at is not null or j.timer_at<=clock_timestamp() or exists (
          select 1 from job_runs r where r.workspace_id=j.workspace_id and r.job_id=j.id and r.state='retry_due'
        )) order by j.id for update`;
      if (input.action === 'run') {
        await this.setPlanPause(tx, workspaceId, plan, 'active');
        return { planId, status: 'active', affectedJobs: held.length };
      }
      for (const job of held) await closeJob(tx, job, 'stopped', 'discarded_by_admin');
      await this.sources.discardHeld(tx, workspaceId, planId);
      return { planId, status: 'paused', affectedJobs: held.length };
    });
  }

  async runNow(caller: Caller, planId: string, input: JobRunNowInput, key: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.controlMember(tx, caller, 'admin');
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
        await recheckCliDataWrite(tx, workspaceId, identity.cli, 'admin');
        return saved;
      }
      const version = await this.version(tx, workspaceId, planId, input.expectedVersionId);
      this.requireValidated(version);
      const member = version.grant_ceiling.triggerMember;
      if (!member) throw conflict('job_consent_required', 'the schedule needs a consenting member');
      const data = normalizedStartInput(version, input.input);
      if (identity.userId !== member.userId && Object.keys(data).length)
        throw forbidden('only the consenting member can change the schedule input');
      const authority = authorityFor(version, member.userId, true, member.accounts, true);
      await lockAuthority(tx, workspaceId, authority);
      await lockJobConfiguration(tx, workspaceId);
      await lockPlanRouting(tx, workspaceId, planId);
      await recheckCliDataWrite(tx, workspaceId, identity.cli, 'admin');
      const replay = await findReceipt(tx, workspaceId, receiptKey, hash);
      if (replay) return replay;
      const plan = await this.plan(tx, caller, planId, true);
      requireSharedVersion(plan, version.id, ['active']);
      const [trigger] = await tx<{ id: string }[]>`
        select id from job_triggers where workspace_id=${workspaceId} and plan_id=${planId}
        and status='enabled' and source_kind='schedule' order by id limit 1`;
      if (!trigger) throw conflict('job_no_schedule', 'this plan has no enabled schedule');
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
    });
  }

  async withdrawVersion(caller: Caller, planId: string, versionId: string) {
    return this.closePlan(caller, planId, versionId);
  }

  private async closePlan(caller: Caller, planId: string, versionId?: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const { userId, admin } = await this.human(tx, caller, 'write');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const plan = await this.plan(tx, caller, planId, admin);
      this.checkEditor(plan, userId, admin);
      if (versionId) {
        await this.version(tx, caller.workspaceId, planId, versionId);
        await tx`update job_plan_versions set withdrawn_at=coalesce(withdrawn_at,clock_timestamp()),withdrawn_by=coalesce(withdrawn_by,${tx.json(jsonValue(caller.actor))}::jsonb)
          where workspace_id=${caller.workspaceId} and id=${versionId}`;
      }
      if (!versionId || plan.active_version_id === versionId) {
        if (plan.status === 'paused') {
          await lockPlanRouting(tx, caller.workspaceId, planId);
          const held = await tx<JobView[]>`select * from jobs
            where workspace_id=${caller.workspaceId} and plan_id=${planId}
              and state in ('running','waiting','needs_you','stuck') order by id for update`;
          for (const job of held) await closeJob(tx, job, 'stopped', 'paused_plan_closed');
          await this.sources.discardHeld(tx, caller.workspaceId, planId);
        }
        await tx`update job_plans set status=${versionId ? 'draft' : 'archived'},active_version_id=null,updated_at=clock_timestamp() where id=${planId}`;
        await tx`update job_triggers set status='disabled',updated_at=clock_timestamp() where plan_id=${planId} and status<>'disabled'`;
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
    const source = triggerSourceSchema.parse(
      'objectId' in input.source
        ? input.source.kind === 'record_event'
          ? { kind: 'record_event', objectTypeId: input.source.objectId }
          : {
              kind: 'record_change',
              objectTypeId: input.source.objectId,
              operation: input.source.operation,
              ...input.source.transition,
            }
        : input.source,
    );
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await this.human(tx, caller, 'admin');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const plan = await this.plan(tx, caller, planId, true);
      requireSharedVersion(plan, input.expectedVersionId, ['active', 'paused']);
      const version = await this.version(tx, caller.workspaceId, planId, input.expectedVersionId);
      if (input.mode === 'start') validateInput(inputSchema.parse(version.input_schema), {});
      if (input.mode === 'start' && (!version.consented_by || version.consent_withdrawn_at))
        throw conflict('job_consent_required', 'a start trigger needs a consenting member');
      if (
        (source.kind === 'record_event') !== (input.mode === 'wake') ||
        (input.mode === 'wake' && input.keyMode) ||
        (source.kind === 'record_change' && !input.keyMode) ||
        (source.kind === 'schedule' && input.keyMode === 'record')
      )
        throw fieldError('trigger mode and key mode do not match its source');
      const keyMode = source.kind === 'schedule' ? 'occurrence' : (input.keyMode ?? null);
      const [enabled] = await tx`select * from job_triggers where workspace_id=${caller.workspaceId}
        and plan_id=${planId} and status='enabled' and mode=${input.mode}
        and source_spec=${tx.json(jsonValue(source))}::jsonb and key_mode is not distinct from ${keyMode}`;
      if (enabled) return enabled;
      if (source.kind !== 'schedule') {
        const schema = await getSchema(tx, caller.workspaceId);
        const object = schema.objectsById.get(source.objectTypeId);
        if (
          !object ||
          !schema.visibleObjectIds.includes(object.id) ||
          (source.kind === 'record_event' && !object.isEvent)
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
        next = nextInZone(source.cron, await jobClock(tx), head?.time_zone ?? 'UTC');
      }
      const [trigger] = await tx<
        { id: string }[]
      >`insert into job_triggers(workspace_id,plan_id,mode,source_kind,source_spec,key_mode,
        after_position,next_tick_at,created_by) values(${caller.workspaceId},${planId},${input.mode},${source.kind},${tx.json(jsonValue(source))},
        ${keyMode},${source.kind === 'record_event' ? (head?.position ?? '0') : null}::bigint,${next},${tx.json(jsonValue(caller.actor))}) returning id`;
      if (!trigger) throw new Error('job trigger insert returned no row');
      if (next)
        await tx`update job_triggers set due_at=${dueWithJitter(trigger.id, next)} where id=${trigger.id}`;
      if (source.kind === 'record_event')
        await tx`update job_plans set feed_position=case when feed_error is not null then ${head?.position ?? '0'}::bigint
        else coalesce(feed_position,${head?.position ?? '0'}::bigint) end,feed_error=null where id=${planId}`;
      const [saved] = await tx`select * from job_triggers where id=${trigger.id}`;
      return saved;
    });
  }

  async disableTrigger(caller: Caller, planId: string, triggerId: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await this.human(tx, caller, 'admin');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const [row] = await tx`update job_triggers set status='disabled',updated_at=clock_timestamp()
        where workspace_id=${caller.workspaceId} and plan_id=${planId} and id=${triggerId} returning id`;
      if (!row) throw notFound('job trigger');
    });
  }

  private signature(data: unknown) {
    return createHmac('sha256', this.secret).update(requestHash(data)).digest('hex');
  }

  private async previewIdentity(tx: Tx, caller: Caller, scope: 'read' | 'write', mcp: boolean) {
    if (!mcp) return this.controlMember(tx, caller, scope);
    const person = caller.person;
    const check = person?.check;
    if (
      !person ||
      check?.kind !== 'oauth' ||
      check.subject !== person.id ||
      check.workspace !== caller.workspaceId ||
      caller.connectedBy !== person.id ||
      caller.actor.type !== 'agent' ||
      !caller.scopes.some((scope) => scope === 'read' || scope === 'admin')
    )
      throw forbidden('job previews need a workspace member connected over MCP');
    await lockSchemaShared(tx, caller.workspaceId);
    await lockJobMember(tx, caller.workspaceId, person.id);
    await prepareAccess(tx, caller, 'mcp', true);
    const member = await liveJobMember(tx, caller.workspaceId, person.id);
    if (!member || (scope === 'write' && member.role === 'viewer'))
      throw forbidden('the workspace role cannot request this job preview');
    return {
      userId: person.id,
      admin: member.role === 'admin',
      canWrite: member.role !== 'viewer',
      cli: undefined,
    };
  }

  private requirePreviewVersion(plan: Plan, version: PreviewVersion, draftAuthor?: Actor) {
    if (plan.kind === 'one_off' && !draftAuthor) return;
    if (plan.status === 'archived' || version.withdrawn_at) throw notFound('job plan version');
    if (plan.kind === 'one_off') return;
    if (plan.active_version_id === version.id && version.approved_at) return;
    if (!version.approved_at && draftAuthor && sameActor(draftAuthor, version.created_by)) return;
    throw notFound('job plan version');
  }

  preview(caller: Caller, planId: string, versionId: string, input: JobPreviewInput) {
    return this.queuePreview(caller, planId, versionId, input, false);
  }

  previewMcp(caller: Caller, planId: string, versionId: string, input: JobPreviewInput) {
    return this.queuePreview(caller, planId, versionId, input, true);
  }

  private async queuePreview(
    caller: Caller,
    planId: string,
    versionId: string,
    input: JobPreviewInput,
    mcp: boolean,
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.previewIdentity(tx, caller, 'write', mcp);
      const { workspaceId } = caller;
      await lockJobConfiguration(tx, workspaceId);
      const plan = await this.plan(tx, caller, planId, false, identity.userId);
      if (!mcp && plan.status === 'archived') throw staleVersion();
      const version = await this.version(tx, workspaceId, planId, versionId);
      if (mcp || identity.cli)
        this.requirePreviewVersion(plan, version, mcp ? caller.actor : undefined);
      else if (!jobPreviewAccess(plan, version, identity.userId, identity.admin))
        throw notFound('job plan version');
      if (version.withdrawn_at) throw staleVersion();
      const data = normalizedStartInput(version, input.input);
      const focus = await lockJobFocus(tx, workspaceId, input.focusRecordId ?? null);
      if (input.focusRecordId && !focus) throw notFound('job preview focus');
      await lockPlanRouting(tx, workspaceId, planId);
      await recheckCliDataWrite(tx, workspaceId, identity.cli);
      const [pending] = await tx<{ count: number }[]>`select count(*)::int as count
        from job_previews where workspace_id=${workspaceId} and plan_id=${planId}
        and requester_id=${identity.userId} and status in ('queued','running')`;
      if ((pending?.count ?? 0) >= 3)
        throw new AppError(429, 'job_preview_limit', 'wait for one of your pending previews');
      const permissions = jobPermissions(await getSchema(tx, workspaceId), version.grant_ceiling);
      return createJobPreview(tx, workspaceId, identity.userId, version, focus, data, permissions);
    });
  }

  getPreview(caller: Caller, planId: string, versionId: string, id: string) {
    return this.previewReport(caller, planId, versionId, id, false);
  }

  getMcpPreview(caller: Caller, planId: string, versionId: string, id: string) {
    return this.previewReport(caller, planId, versionId, id, true);
  }

  private async previewReport(
    caller: Caller,
    planId: string,
    versionId: string,
    id: string,
    mcp: boolean,
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.previewIdentity(tx, caller, 'read', mcp);
      await lockJobConfiguration(tx, caller.workspaceId);
      const plan = await this.plan(tx, caller, planId, false, identity.userId);
      // Clients poll this, so skip the stored source and compiled artifact.
      const [version] = await tx<PreviewVersion[]>`
        select id,grant_ceiling,approved_at,withdrawn_at,created_by from job_plan_versions
        where workspace_id=${caller.workspaceId}
          and plan_id=${planId} and id=${requireUuid.parse(versionId)}`;
      if (!version) throw notFound('job plan version');
      if (mcp || identity.cli)
        this.requirePreviewVersion(plan, version, mcp ? caller.actor : undefined);
      const access =
        jobPreviewAccess(plan, version, identity.userId, identity.admin) ??
        (mcp ? 'details' : null);
      if (!identity.canWrite || !access) throw notFound('job preview');
      const report = await readJobPreview(
        tx,
        caller.workspaceId,
        identity.userId,
        planId,
        versionId,
        id,
      );
      return access === 'details' ? report : { ...report, problems: [] };
    });
  }

  private async prepare(
    tx: Tx,
    caller: Caller,
    plan: Plan,
    input: PrepareJobStart,
    identity: { userId: string; credential: string },
  ) {
    if (
      plan.status === 'archived' ||
      plan.status === 'paused' ||
      (plan.kind === 'shared' && plan.active_version_id !== input.expectedVersionId) ||
      (plan.kind === 'one_off' && plan.owner_user_id !== identity.userId)
    )
      throw staleVersion();
    const version = await this.version(tx, caller.workspaceId, plan.id, input.expectedVersionId);
    this.requireValidated(version);
    const normalizedInput = normalizedStartInput(version, input.input);
    const accounts = await this.accountBindings(tx, caller.workspaceId, version, identity.userId);
    await lockJobConfiguration(tx, caller.workspaceId);
    const focus = await lockJobFocus(tx, caller.workspaceId, input.focusRecordId ?? null);
    if (input.focusRecordId && !focus) throw notFound('job focus');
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
    };
    return {
      ...prepared,
      goal: version.goal,
      completionCriteria: version.completion_criteria,
      focusLabel: record?.label ?? null,
      principalName: member?.user_name ?? identity.userId,
      permissions: jobPermissions(await getSchema(tx, caller.workspaceId), version.grant_ceiling),
      input: normalizedInput,
      version,
      normalizedInput,
      approvalProof: this.signature({
        workspaceId: caller.workspaceId,
        credential: identity.credential,
        reviewed: jobReviewDigest(version),
        input: normalizedInput,
        ...prepared,
      }),
    };
  }

  async prepareStart(
    caller: Caller,
    planId: string,
    input: PrepareJobStart,
  ): Promise<PreparedJobStart> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const plan = await this.plan(tx, caller, planId, identity.admin);
      const {
        version,
        normalizedInput: _input,
        ...prepared
      } = await this.prepare(tx, caller, plan, input, identity);
      return { ...prepared, source: version.source };
    });
  }

  private async prepareRecordBatch(
    tx: Tx,
    caller: Caller,
    planId: string,
    input: JobBulkPrepareInput,
    identity: { userId: string; credential: string },
  ) {
    const { workspaceId } = caller;
    if ((await this.plan(tx, caller, planId)).kind !== 'shared') throw notFound('job plan');
    const version = await this.version(tx, workspaceId, planId, input.expectedVersionId);
    this.requireValidated(version);
    const normalized = normalizedStartInput(version, input.input);
    const accounts = await this.accountBindings(tx, workspaceId, version, identity.userId);
    await lockJobConfiguration(tx, workspaceId);
    const plan = await this.plan(tx, caller, planId);
    requireSharedVersion(plan, version.id, ['active']);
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
    const principal = await liveJobMember(tx, workspaceId, identity.userId);
    const approvalProof = this.signature({
      kind: 'record_action',
      workspaceId,
      credential: identity.credential,
      version: jobReviewDigest(version),
      accounts,
      recordIds: input.recordIds,
      input: normalized,
    });
    return {
      version,
      accounts,
      input: normalized,
      records: records.map((row) => ({ ...row, requestedId: row.id })),
      approvalProof,
      principalUserId: identity.userId,
      principalName: principal?.user_name ?? identity.userId,
      permissions: jobPermissions(schema, version.grant_ceiling),
    };
  }

  async prepareBulkStart(caller: Caller, planId: string, input: JobBulkPrepareInput) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      return this.prepareRecordBatch(tx, caller, planId, bulkInput(input), identity);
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
      const review = await this.prepareRecordBatch(tx, caller, planId, input, {
        userId,
        credential: 'proposal-only',
      });
      await lockPlanRouting(tx, workspaceId, planId);
      const [pending] = await tx<{ count: number }[]>`select count(*)::int as count
        from job_bulk_reviews where workspace_id=${workspaceId} and plan_id=${planId}
        and requester_id=${userId} and receipt is null and expires_at>clock_timestamp()`;
      if ((pending?.count ?? 0) >= 10)
        throw new AppError(429, 'job_review_limit', 'finish a pending review first');
      return saveBulkReview(tx, workspaceId, userId, planId, { ...input, input: review.input });
    });
  }

  async getBulkStartReview(caller: Caller, planId: string, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'read');
      return loadBulkReview(tx, caller.workspaceId, identity.userId, planId, id);
    });
  }

  async confirmBulkStartReview(caller: Caller, planId: string, id: string, approvalProof: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.human(tx, caller, 'write');
      const review = await loadBulkReview(
        tx,
        caller.workspaceId,
        identity.userId,
        planId,
        id,
        true,
      );
      if (review.receipt) return review.receipt;
      if (review.status === 'expired')
        throw new AppError(410, 'job_review_expired', 'prepare the record action again');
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
    source: 'manual' | 'review',
    expiresAt?: Date,
  ): Promise<JobBulkStartReceipt> {
    const { workspaceId } = caller;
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
    const prepared = await this.prepareRecordBatch(tx, caller, planId, batch, identity);
    await lockPlanRouting(tx, workspaceId, planId);
    const concurrent = await replay();
    if (concurrent) return concurrent;
    if (expiresAt && expiresAt <= (await jobClock(tx)))
      throw new AppError(410, 'job_review_expired', 'prepare the record action again');
    if (!matchApproval(input.approvalProof, prepared.approvalProof))
      throw conflict('job_approval_changed', 'review these records and their exact accounts again');
    const [existing] = await tx<{ id: string; focus_record_id: string }[]>`
      select id,focus_record_id from jobs where workspace_id=${workspaceId} and plan_id=${planId}
        and key_mode='record' and focus_record_id=any(${batch.recordIds}::uuid[])
        and state in ('running','waiting','needs_you','stuck') order by id limit 1`;
    if (existing)
      throw new AppError(409, 'job_already_live', 'a selected record already has a live job', {
        jobId: existing.id,
        recordId: existing.focus_record_id,
      });
    const version = prepared.version;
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
      const plan = await this.plan(tx, caller, planId, identity.admin);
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
      const current = await this.plan(tx, caller, planId, identity.admin);
      const version = await this.version(tx, caller.workspaceId, planId, input.expectedVersionId);
      if (
        current.status === 'archived' ||
        current.status === 'paused' ||
        version.withdrawn_at ||
        (current.kind === 'shared' && current.active_version_id !== version.id)
      )
        throw staleVersion();
      if (current.kind === 'one_off') {
        const proof = input.approvalProof;
        if (!matchApproval(proof, prepared.approvalProof))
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
      await appendJobInbox(tx, caller.workspaceId, job, receipt, 'start', {
        focusRecordId: prepared.focusRecordId,
      });
      return receipt;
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

  private async jobForControl(
    tx: Tx,
    caller: Caller,
    jobId: string,
    identity: { userId: string; admin: boolean },
    grantLocks = false,
  ) {
    const [candidate] = await tx<
      JobView[]
    >`select * from jobs where workspace_id=${caller.workspaceId} and id=${requireUuid.parse(jobId)}`;
    if (!candidate || (!identity.admin && candidate.authority.principalUserId !== identity.userId))
      throw notFound('job');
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
      const identity = await this.controlMember(tx, caller, 'write');
      const job = await this.jobForControl(tx, caller, jobId, identity);
      await recheckCliDataWrite(tx, caller.workspaceId, identity.cli);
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

  async stop(caller: Caller, jobId: string): Promise<JobView> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.controlMember(tx, caller, 'write');
      const job = await this.jobForControl(tx, caller, jobId, identity);
      await recheckCliDataWrite(tx, caller.workspaceId, identity.cli);
      if (job.state === 'stopped') return job;
      if (!isLiveJob(job.state)) throw terminalConflict();
      await closeJob(tx, job, 'stopped', 'person_stopped');
      return (await lockJob(tx, caller.workspaceId, jobId)) as JobView;
    });
  }

  async retry(caller: Caller, jobId: string): Promise<JobView> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.controlMember(tx, caller, 'write');
      const job = await this.jobForControl(tx, caller, jobId, identity, true);
      await recheckCliDataWrite(tx, caller.workspaceId, identity.cli);
      if (job.state !== 'stuck') throw conflict('job_not_stuck', 'only Stuck jobs can be retried');
      const run = await openRun(tx, job);
      if (
        job.expires_at <= (await jobClock(tx)) ||
        (!run && job.runs_started >= job.limits.maxRuns)
      )
        throw conflict('job_run_limit', 'the job has exhausted its run limit');
      await checkLiveAuthority(tx, caller.workspaceId, job);
      const [saved] = await tx<
        JobView[]
      >`update jobs set state='waiting',state_reason=null,failure_streak=0,
        retry_after=null,next_run_at=clock_timestamp() where id=${jobId} returning *`;
      if (!saved) throw notFound('job');
      return saved;
    });
  }

  async authorizeActionRetry(
    caller: Caller,
    jobId: string,
    actionId: string,
    input: ActionRetry,
    key: string,
  ): Promise<JobAction> {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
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
      const [existing] =
        await tx`select 1 from job_actions where job_id=${jobId} and retry_of=${actionId}`;
      if (
        !input.acknowledgeUnknown ||
        action.status !== 'unknown' ||
        action.effect_class !== 'send' ||
        action.retry_of ||
        input.expectedRequestHash !== action.request_hash ||
        existing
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
    });
  }

  async plans(caller: Caller, options: JobPage = {}) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
        throw forbidden('read scope required');
      const n = pageSize(options);
      const rows = await tx<
        (Plan & { stamp: string })[]
      >`select id,kind,status,owner_user_id,active_version_id,created_at,created_at::text as stamp
        from job_plans where workspace_id=${caller.workspaceId} and (kind='shared' or owner_user_id=${caller.userId ?? null} or ${this.humanAdmin(caller)})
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
        where workspace_id=${caller.workspaceId} and (${this.humanAdmin(caller)} or authority->>'principalUserId'=${caller.userId ?? null})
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
    >`select * from jobs where workspace_id=${caller.workspaceId} and id=${id}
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
