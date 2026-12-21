import { randomUUID } from 'node:crypto';
import type {
  AutomationCapabilities,
  AutomationChangeDecision,
  AutomationChangeInput,
  AutomationChangeReceipt,
  AutomationChangeReview,
  AutomationControlOption,
  AutomationDetail,
  AutomationDetailInput,
  AutomationPreviewInput,
  AutomationPreviewResult,
  AutomationRef,
  AutomationSetupDecision,
  AutomationStatus,
  automationCandidate,
  automationPrepareInput,
  JobCapabilities,
  JobDraftInput,
} from '@retainer/shared';
import { hasRoutingWork } from '@retainer/shared';
import type { z } from 'zod';
import { type BuildSurface, buildPreviewLink, type FeatureBuilds } from '../builds/service.js';
import type { Caller } from '../caller.js';
import { automationDecisionAudience } from '../db/automation-decisions.js';
import { recheckCliDataWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, type Tx, unlessRefused } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { lockJobConfiguration, lockPlanRouting } from '../job-runtime/delivery.js';
import { inboundSource } from '../job-runtime/inbound-calls.js';
import { closeJob, isLiveJob, lockJob } from '../job-runtime/state.js';
import { liveJobStates } from '../job-runtime/types.js';
import { retireAutomationPlan } from '../jobs/automation-controls.js';
import { findJobDraft, type JobDraftRow, jobDraftState } from '../jobs/drafts.js';
import { currentRouting, routingWork } from '../jobs/edit-routing.js';
import { planTarget, planUndo } from '../jobs/plan-target.js';
import { type Jobs, setPlanPause } from '../jobs/service.js';
import { type AutomationAvailability, listAutomations } from '../reads/automations.js';
import { admin, editor, getAssignedQuestion, JobReads, member } from '../reads/jobs.js';
import { getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { type VoiceEditTarget, voiceAutomationImpact } from '../voice-agents/automation-impact.js';
import type { VoiceAgents } from '../voice-agents/service.js';
import {
  controlChanged,
  inspectControl,
  needsDecision,
  requireControlChoices,
  type SavedControl,
  staleControl,
} from './controls.js';
import {
  authoredResource,
  loadRequest,
  type RequestRow,
  requestStatus,
  setupForResource,
  voiceStep,
} from './status.js';
import { controlHistory, ownedJob, planDefinition, planWork } from './targets.js';

type PrepareRequest = ReturnType<typeof automationPrepareInput.parse>;

const stale = (target: AutomationRef) =>
  new AppError(
    409,
    'automation_target_changed',
    'Read the current automation and prepare a fresh edit.',
    { target },
  );
const invalid = (message: string) => new AppError(422, 'invalid_automation', message);

type VoiceImpact = Awaited<ReturnType<typeof voiceAutomationImpact>>;

/** What undo restores, and the revision that must still be current when it runs. */
const voiceUndo = (voiceId: string, before: VoiceImpact, after: VoiceImpact) => ({
  voiceId,
  beforeVersion: before.active_version_id,
  afterVersion: after.active_version_id,
  beforeStatus: before.pause_reason ?? 'active',
  expectedRevision: after.revision,
});

async function voiceEditTarget(
  tx: Tx,
  workspace: string,
  target: AutomationRef,
  expectedRevision: string | null,
): Promise<VoiceEditTarget> {
  const current = await voiceAutomationImpact(tx, workspace, target.id);
  if (current.revision !== expectedRevision) throw stale(target);
  return {
    id: target.id,
    expectedVersionId: current.active_version_id,
    expectedImpact: current.revision,
  };
}

/** The result saved when this exact decision was already made, for a retry after a lost response. */
async function priorDecision<T>(
  tx: Tx,
  workspace: string,
  userId: string,
  decision: {
    id: string;
    operation: 'change_decision' | 'setup_decision';
    key: string;
    hash: string;
  },
) {
  const [prior] = await tx<{ request_id: string; payload_digest: string; result: T }[]>`
    select request_id,payload_digest,result from automation_request_steps where workspace_id=${workspace}
      and owner_id=${userId} and operation=${decision.operation} and key=${decision.key}`;
  if (prior && (prior.request_id !== decision.id || prior.payload_digest !== decision.hash))
    throw new AppError(
      409,
      'idempotency_key_reused',
      decision.operation === 'setup_decision'
        ? 'Use the original setup decision with this key.'
        : 'Use the original decision and request with this key.',
    );
  return prior?.result;
}

/** Irreversible, admin-only and start-rule changes stay on the browser review. */
const clientDecidable = ({ state, role, action, impact }: AutomationChangeReview) =>
  state === 'pending' &&
  !impact.blockers.length &&
  role !== 'admin' &&
  action !== 'delete' &&
  action !== 'stop' &&
  !impact.rules;

export class Automations {
  private readonly reads: JobReads;

  constructor(
    private readonly sql: Sql,
    private readonly jobs: Jobs,
    private readonly voice: VoiceAgents,
    private readonly builds: FeatureBuilds,
    readonly availability: AutomationAvailability,
    private readonly jobCapabilities: ((caller: Caller) => Promise<JobCapabilities>) | undefined,
    private readonly accounts: boolean,
    private readonly publicOrigin?: string,
  ) {
    this.reads = new JobReads(sql);
  }

  private async access(tx: Tx, caller: Caller, surface: BuildSurface, write = false) {
    if (!this.accounts)
      throw forbidden('Automation requests need an accounts-mode workspace member.');
    return this.jobs.authoringAccess(tx, caller, surface, write);
  }

  private async permissions(caller: Caller, surface: BuildSurface) {
    if (!this.accounts || !caller.person || caller.apiKey || caller.staff) return null;
    try {
      return await inWorkspace(this.sql, caller.workspaceId, (tx) =>
        this.access(tx, caller, surface, true),
      );
    } catch (error) {
      if (error instanceof AppError && error.status === 403) return null;
      throw error;
    }
  }

  async capabilities(caller: Caller, surface: BuildSurface): Promise<AutomationCapabilities> {
    const [access, jobs, voice] = await Promise.all([
      this.permissions(caller, surface),
      this.jobCapabilities?.(caller),
      this.availability.calling || this.voice.options.text ? this.voice.capabilities(caller) : null,
    ]);
    return {
      authoring: {
        available: this.accounts,
        write: !!access,
        ...(!access && {
          reason:
            'An authorized workspace member with write access is required to prepare a request.',
        }),
      },
      jobs: jobs ?? null,
      voice: voice && {
        ...voice,
        phone: !!this.availability.phone,
        web: !!this.availability.web,
        text: !!this.voice.options.text,
      },
    };
  }

  async detail(
    caller: Caller,
    surface: BuildSurface,
    { target, cursor, historyCursor, limit = 30 }: AutomationDetailInput,
  ): Promise<AutomationDetail> {
    const workspace = caller.workspaceId;
    const id = target.id;
    const off = { canPrepareEdit: false, canApprove: false, canReuse: false };
    if (target.kind === 'question') {
      const question = await getAssignedQuestion(this.sql, caller, id);
      return {
        ref: target,
        title: 'Needs a decision',
        revision: requestHash(question),
        actions: off,
        question,
      };
    }
    const access = await this.permissions(caller, surface);
    const history = (tx: Tx) =>
      access && controlHistory(tx, workspace, access.userId, target, limit, historyCursor);
    if (target.kind === 'job') {
      this.requireJobs();
      const job = await this.reads.job(caller, id);
      const view = await inWorkspace(this.sql, workspace, async (tx) => {
        const original = await ownedJob(tx, workspace, id, member(caller));
        const controls: AutomationControlOption[] = [];
        const revision = requestHash([id, job.versionId]);
        if (access) {
          const [record] = await tx<{ owner: string; kind: string; plan: string }[]>`
            select j.authority->>'principalUserId' as owner,j.plan_kind as kind,p.status as plan
            from jobs j join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
            where j.workspace_id=${workspace} and j.id=${id}`;
          if (record && (record.owner === access.userId || access.role === 'admin')) {
            const offer = (action: AutomationControlOption['action']) =>
              controls.push({ action, component: { kind: 'job' }, expectedRevision: revision });
            if (!job.endedAt) offer('stop');
            else if (record.kind === 'one_off') {
              if (record.plan !== 'archived') offer('archive');
              else if (access.role === 'admin') offer('delete');
            }
          }
        }
        return { original, history: await history(tx), controls, revision };
      });
      return {
        ref: target,
        title: job.name,
        revision: view.revision,
        actions: { ...off, canReuse: !!view.original && !!access },
        job: view.original || admin(caller) ? job : { ...job, goal: '', completionCriteria: '' },
        controls: view.controls,
        ...(view.history && { history: view.history }),
      };
    }
    if (target.kind === 'plan') {
      this.requireJobs();
      const plan = await this.reads.plan(caller, id);
      return inWorkspace(this.sql, workspace, async (tx) => {
        await lockJobConfiguration(tx, workspace);
        const current = await planTarget(tx, workspace, id);
        const canPrepareEdit =
          !!access &&
          access.role !== 'viewer' &&
          current.kind === 'shared' &&
          current.status !== 'archived';
        const definition = canPrepareEdit && (await planDefinition(tx, workspace, id));
        const controls: AutomationControlOption[] = [];
        const sharedEditor = current.kind === 'shared' && !!access && access.role !== 'viewer';
        const privateOwner = current.kind === 'one_off' && access?.userId === current.owner_user_id;
        if (sharedEditor || privateOwner) {
          const option = (
            action: AutomationControlOption['action'],
            component: AutomationControlOption['component'] = { kind: 'plan' },
          ) => controls.push({ action, component, expectedRevision: current.revision });
          if (current.status !== 'archived' && (privateOwner || access?.role === 'admin'))
            option('archive');
          if (
            access?.role === 'admin' &&
            (current.status === 'archived' || current.status === 'draft')
          )
            option('delete');
          if (
            current.status === 'archived' &&
            current.active_version_id &&
            (privateOwner || access?.role === 'admin')
          )
            option('restore_archive');
          if (sharedEditor) {
            if (current.status === 'active') option('pause');
            if (
              access?.role === 'admin' &&
              (current.status === 'active' || current.status === 'paused')
            )
              option('stop');
            if (current.status === 'paused') option('resume');
            for (const rule of current.routing.triggers)
              option('disable', { kind: 'rule', triggerId: rule.id });
          }
        }
        const changes = await history(tx);
        const [recent] = await tx<
          {
            request_id: string;
            note: string | null;
            origin: import('@retainer/shared').Actor;
            updated_at: Date;
            can_undo: boolean;
          }[]
        >`
          select a.id as request_id,a.note,a.origin,a.updated_at,
            (a.undo is not null and a.undone_at is null and a.owner_id=${access?.userId ?? null} and a.undo->>'expectedRevision'=${current.revision}) as can_undo
          from automation_requests a left join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
          where a.workspace_id=${workspace} and (a.control_plan_id=${id} and a.control->'receipt'->>'decision'='approve' or d.plan_id=${id} and d.version_id=${current.active_version_id})
            and a.journey and a.cancelled_at is null order by a.updated_at desc,a.id desc limit 1`;
        const setupRequestId = await setupForResource(tx, caller, target);
        return {
          ref: target,
          title: plan.name ?? 'Job plan',
          revision: current.revision,
          controls,
          ...(changes && { history: changes }),
          actions: { ...off, canPrepareEdit, canApprove: editor(caller) && canPrepareEdit },
          plan: {
            plan,
            routing: current.routing.triggers,
            work: await planWork(tx, workspace, id),
            ...(definition && { definition }),
          },
          ...(setupRequestId && { setupRequestId }),
          ...(recent && {
            recentChange: {
              requestId: recent.request_id,
              note: recent.note,
              actor: recent.origin,
              at: recent.updated_at.toISOString(),
              canUndo: recent.can_undo,
            },
          }),
        };
      });
    }
    this.requireVoice();
    const [current, usedBy] = await Promise.all([
      inWorkspace(this.sql, workspace, async (tx) => {
        await lockJobConfiguration(tx, workspace);
        const voice = await voiceAutomationImpact(tx, workspace, id);
        const followUps = await Promise.all(
          voice.bindings.slice(0, 100).map(async (binding) => {
            const plan = await planTarget(tx, workspace, binding.planId);
            return { ...binding, revision: plan.revision, paused: plan.status === 'paused' };
          }),
        );
        const setupRequestId = await setupForResource(tx, caller, target);
        // An unpublished Voice definition remains with its author and browser reviewer.
        if (
          !voice.active_version_id &&
          !setupRequestId &&
          !admin(caller) &&
          !(await authoredResource(tx, caller, target))
        )
          throw notFound('voice automation');
        return { ...voice, followUps, setupRequestId, history: await history(tx) };
      }),
      listAutomations(
        this.sql,
        caller,
        this.availability,
        { filter: 'all', limit, ...(cursor && { cursor }) },
        id,
      ),
    ]);
    const controls: AutomationControlOption[] = [];
    if (access && access.role !== 'viewer') {
      const voiceOption = (action: AutomationControlOption['action']) =>
        controls.push({
          action,
          component: { kind: 'voice_agent' },
          expectedRevision: current.revision,
        });
      if (current.active_version_id && !current.pause_reason) voiceOption('pause');
      if (current.pause_reason === 'admin' && current.active_version_id) voiceOption('resume');
      if (access.role === 'admin') {
        if (current.pause_reason !== 'archived') voiceOption('archive');
        voiceOption('delete');
      }
      for (const binding of current.followUps) {
        const component = {
          kind: 'follow_up' as const,
          lineId: binding.lineId,
          triggerId: binding.triggerId,
        };
        controls.push({
          action: binding.paused ? 'resume' : 'pause',
          component,
          expectedRevision: binding.revision,
        });
        if (access.role === 'admin')
          controls.push({
            action: 'remove_follow_up',
            component,
            expectedRevision: binding.revision,
          });
      }
    }
    return {
      ref: target,
      title: current.name,
      revision: current.revision,
      actions: {
        ...off,
        canPrepareEdit: !!access && access.role !== 'viewer' && current.pause_reason !== 'archived',
        canApprove: editor(caller) && current.pause_reason !== 'archived',
      },
      controls,
      ...(current.history && { history: current.history }),
      voice: {
        versionId: current.active_version_id,
        status: current.pause_reason ?? (current.active_version_id ? 'active' : 'draft'),
        lines: current.lines,
        followUps: current.followUps,
        usedBy,
        ...(access &&
          access.role !== 'viewer' &&
          current.definition && { definition: current.definition }),
      },
      ...(current.setupRequestId && { setupRequestId: current.setupRequestId }),
    };
  }

  private requireJobs() {
    if (!this.availability.jobs)
      throw new AppError(503, 'jobs_unavailable', 'Jobs are unavailable in this workspace.');
  }

  private requireVoice() {
    if (!this.availability.calling && !this.voice.options.text)
      throw new AppError(
        503,
        'voice_agents_unavailable',
        'Voice agents are unavailable in this workspace.',
      );
  }

  status(caller: Caller, surface: BuildSurface, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const access = await this.access(tx, caller, surface);
      const { userId } = access;
      // Only a read that can publish needs the exclusive lock, which holds up deliveries.
      const candidate = await this.advanceable(tx, caller, access, id);
      if (candidate) await this.jobs.lockAutomationGrant(tx, caller.workspaceId, candidate.id);
      await lockJobConfiguration(tx, caller.workspaceId, !!candidate);
      const identity = await this.access(tx, caller, surface);
      const [row] = await tx<RequestRow[]>`select a.* from automation_requests a
        where a.workspace_id=${caller.workspaceId} and a.id=${id}
          and ${automationDecisionAudience(tx, userId, identity.role === 'admin')}`;
      if (!row) throw notFound('automation request');
      if (row.control) return this.controlStatus(tx, caller.workspaceId, row, identity);
      // The checker applies safe drafts. A status read can still preview a decision or use an active unattended window.
      const draft = candidate && (await this.advanceable(tx, caller, identity, id));
      if (draft) await this.advanceDraft(tx, caller, surface, row, draft);
      const result = await requestStatus(tx, caller.workspaceId, row, this.publicOrigin);
      if (row.owner_id !== userId) {
        // Reviewers can see dry run outcomes, but the author's chat, Undo and
        // sandbox diagnostics remain private.
        delete result.chatId;
        delete result.undo;
        if (result.preview) {
          const { component, state, reports, report } = result.preview;
          const samples = reports ?? (report ? [report] : []);
          const counts = ['complete', 'incomplete', 'failed', 'queued', 'running']
            .map((status) => ({
              status,
              count: samples.filter((sample) => sample.status === status).length,
            }))
            .filter(({ count }) => count > 0)
            .map(({ status, count }) => `${count} ${status}`);
          const explanation = counts.length
            ? `${samples.length} dry run sample${samples.length === 1 ? '' : 's'}: ${counts.join(', ')}.`
            : {
                available: 'Dry run available.',
                queued: 'Dry run pending.',
                skipped: 'Dry run skipped.',
                unavailable: 'Dry run could not complete.',
              }[state];
          result.preview = { component, state, explanation };
        }
      }
      return result;
    });
  }

  /** The checked draft a status read by its writing owner can move forward. */
  private async advanceable(
    tx: Tx,
    caller: Caller,
    { userId, role, cli }: Awaited<ReturnType<Automations['access']>>,
    id: string,
  ) {
    const writes = cli || caller.scopes.some((scope) => scope === 'write' || scope === 'admin');
    if (role === 'viewer' || !writes) return;
    const [request] = await tx<
      { job_draft_id: string }[]
    >`select job_draft_id from automation_requests
      where workspace_id=${caller.workspaceId} and owner_id=${userId} and id=${id} and journey
        and control is null and cancelled_at is null and job_draft_id is not null`;
    const draft =
      request && (await findJobDraft(tx, caller.workspaceId, { id: request.job_draft_id }));
    if (
      draft?.validation.status === 'valid' &&
      jobDraftState(draft) === 'pending' &&
      !draft.start_request_id
    )
      return draft;
  }

  private mutate<T extends AutomationStatus | AutomationPreviewResult>(
    caller: Caller,
    surface: BuildSurface,
    operation: 'prepare' | 'preview' | 'change',
    key: string,
    payload: unknown,
    work: (tx: Tx, ownerId: string, role: string) => Promise<{ row: RequestRow; result: T }>,
    beforeConfiguration?: (tx: Tx) => Promise<void>,
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const workspace = caller.workspaceId;
      const { userId, cli } = await this.access(tx, caller, surface, true);
      await beforeConfiguration?.(tx);
      // Steps, source selection and Jobs/Voice configuration use one lock order.
      await lockJobConfiguration(tx, workspace, true);
      const { role } = await this.access(tx, caller, surface, true);
      const hash = requestHash(payload);
      const [prior] = await tx<{ request_id: string; payload_digest: string; result: T }[]>`select
        request_id,payload_digest,result from automation_request_steps where workspace_id=${workspace}
        and owner_id=${userId} and operation=${operation} and key=${key}`;
      if (prior) {
        const request = await loadRequest(tx, workspace, userId, prior.request_id);
        if (request.control?.role === 'admin' && role !== 'admin')
          throw forbidden('A workspace admin must read this change.');
        if (prior.payload_digest !== hash)
          throw new AppError(
            409,
            'idempotency_key_reused',
            'Use the original payload with this key, or use a new key for new work.',
          );
        await recheckCliDataWrite(tx, workspace, cli, 'editor', false);
        if (
          operation === 'prepare' &&
          'steps' in prior.result &&
          prior.result.revision === request.revision &&
          prior.result.steps.some(({ state }) => state === 'checking')
        ) {
          const current = await requestStatus(tx, workspace, request, this.publicOrigin);
          if (current.applied) return current as T;
        }
        return prior.result;
      }
      const { row, result } = await work(tx, userId, role);
      const kind =
        operation === 'preview'
          ? 'Previewed automation'
          : 'applied' in result && result.applied
            ? 'Applied automation change'
            : 'Prepared automation';
      await this.access(tx, caller, surface, true);
      await recheckCliDataWrite(tx, workspace, cli, 'editor', {
        kind,
        event: {
          type:
            operation === 'preview'
              ? 'automation_previewed'
              : 'applied' in result && result.applied
                ? 'automation_change_applied'
                : 'automation_prepared',
          name: row.note ?? row.title,
        },
        detail: row.note ?? row.title,
        ...('undo' in result && result.undo && { undo: `retainer automation undo ${row.id}` }),
        ...(operation === 'prepare' &&
          'steps' in result &&
          result.steps.some(({ state }) => state === 'checking') && {
            undo: `If applied after checking: retainer automation undo ${row.id}`,
            undoPresentation: { kind: 'if_applied', command: `retainer automation undo ${row.id}` },
          }),
      });
      await tx`insert into automation_request_steps(workspace_id,request_id,owner_id,operation,key,payload_digest,revision,actor,result)
        values(${workspace},${row.id},${userId},${operation},${key},${hash},${row.revision},
          ${tx.json(caller.actor)},${tx.json(jsonValue(result))})`;
      return result;
    });
  }

  requestChange(caller: Caller, surface: BuildSurface, input: AutomationChangeInput) {
    const workspace = caller.workspaceId;
    return this.mutate(
      caller,
      surface,
      'change',
      input.idempotencyKey,
      input,
      async (tx, userId, role) => {
        const { action, component, target, expectedRevision } = input;
        if (target.kind !== 'voice_agent' || component.kind === 'follow_up') this.requireJobs();
        if (target.kind === 'voice_agent') this.requireVoice();
        const scope = { action, component, target };
        const current = await inspectControl(
          tx,
          workspace,
          { userId, role, caller },
          scope,
          this.resources,
        );
        if (current.revision !== expectedRevision) throw staleControl();
        const control: SavedControl = {
          scope,
          configuration: current.configuration,
          role: current.role,
          impact: current.impact,
          digest: requestHash([current.configuration, current.impact]),
        };
        const [row] = await tx<RequestRow[]>`insert into automation_requests
        (workspace_id,owner_id,origin,title,intent,revision,target,expected_revision,control,control_plan_id,note,journey)
        values(${workspace},${userId},${tx.json(caller.actor)},${current.title},'change',${randomUUID()},
          ${tx.json(target)},${expectedRevision},${tx.json(jsonValue(control))},${current.planId ?? null},${input.note ?? null},true) returning *`;
        if (!row) throw new Error('Automation change insertion returned no row');
        row.note = input.note ?? null;
        if (!needsDecision(scope, current.impact)) {
          const plan = current.planId && (await planTarget(tx, workspace, current.planId));
          const voice =
            !plan && target.kind === 'voice_agent'
              ? await voiceAutomationImpact(tx, workspace, target.id)
              : undefined;
          const decision = {
            decision: 'approve' as const,
            expectedRevision: row.revision,
            impact: control.digest,
            idempotencyKey: input.idempotencyKey,
            ...(current.impact.heldChoice && { held: 'run' as const }),
            ...(current.impact.liveChoice && { live: 'finish' as const }),
          };
          const result = await current.apply(decision);
          control.receipt = {
            id: randomUUID(),
            actor: caller.actor,
            at: new Date().toISOString(),
            decision: 'approve',
            impact: current.impact,
            ...result,
          };
          if (plan && action !== 'stop') {
            const after = await planTarget(tx, workspace, plan.id);
            row.undo = planUndo(plan, after);
          }
          if (voice?.active_version_id && action !== 'stop') {
            const after = await voiceAutomationImpact(tx, workspace, target.id);
            row.undo = voiceUndo(target.id, voice, after);
          }
          row.control = control;
          await tx`update automation_requests set control=${tx.json(jsonValue(control))}, undo=${row.undo ? tx.json(jsonValue(row.undo)) : null}, note=${input.note ?? null} where id=${row.id}`;
        }
        return {
          row,
          result: await this.controlStatus(tx, workspace, row, { userId, role }, true),
        };
      },
    );
  }

  private get resources() {
    return { jobs: this.jobs, voice: this.voice };
  }

  private async controlStatus(
    tx: Tx,
    workspace: string,
    row: RequestRow,
    identity: { userId: string; role: string },
    fresh = false,
  ): Promise<AutomationStatus> {
    const base = await requestStatus(tx, workspace, row, this.publicOrigin);
    const control = row.control;
    if (!control) return base;
    const { scope, receipt, digest, role, impact } = control;
    if (role === 'admin' && identity.role !== 'admin')
      throw forbidden('A workspace admin must read this change.');
    let state: AutomationChangeReview['state'] = receipt
      ? receipt.decision === 'approve'
        ? 'applied'
        : 'declined'
      : row.cancelled_at
        ? 'cancelled'
        : impact.blockers.length
          ? 'blocked'
          : 'pending';
    if (!fresh && state === 'pending') {
      try {
        const current = await inspectControl(tx, workspace, identity, scope, this.resources);
        if (controlChanged(control, current)) state = 'stale';
      } catch (error) {
        if (!(error instanceof AppError) || ![404, 409].includes(error.status)) throw error;
        state = 'stale';
      }
    }
    const [cleanup] =
      receipt?.live === 'stop' && row.control_plan_id
        ? await tx<{ stopped: number; remaining: number }[]>`select
          count(*) filter (where state='stopped' and state_reason='plan_retired')::int as stopped,
          count(*) filter (where state=any(${[...liveJobStates]}::text[]))::int as remaining
          from jobs where workspace_id=${workspace} and plan_id=${row.control_plan_id}`
        : [];
    const path = base.statusPath;
    const url = this.publicOrigin && new URL(path, this.publicOrigin).href;
    return {
      ...base,
      ...(row.undone_at && { undone: true as const }),
      ...(state === 'applied' && {
        applied: true as const,
        summary: `${scope.action}: ${row.title}`,
      }),
      ...(state === 'pending' && {
        needsDecision: { path, ...(url && { url }), summary: `${scope.action}: ${row.title}` },
      }),
      target: scope.target,
      complete: state !== 'pending' && !cleanup?.remaining,
      next:
        state === 'pending'
          ? 'Review the change in Retainer.'
          : state === 'stale'
            ? 'The automation changed. Prepare a fresh review.'
            : state === 'blocked'
              ? 'Resolve the blockers before preparing another review.'
              : cleanup?.remaining
                ? 'Stopping existing jobs.'
                : state === 'applied'
                  ? 'Change applied.'
                  : 'Review closed.',
      decisions: state === 'pending' ? [{ kind: 'change', role, path, ...(url && { url }) }] : [],
      receipts: receipt
        ? [{ kind: 'change', id: receipt.id, at: receipt.at, actor: receipt.actor }]
        : [],
      change: {
        action: scope.action,
        component: scope.component,
        ...(row.control_plan_id && receipt?.state !== 'deleted' && { planId: row.control_plan_id }),
        digest,
        role,
        state,
        impact,
        ...(cleanup && { cleanup }),
        ...(receipt && { receipt }),
      },
    };
  }

  decideChange(caller: Caller, id: string, input: AutomationChangeDecision) {
    if (caller.person?.check.kind !== 'session' || caller.actor.type !== 'user' || caller.staff)
      throw forbidden('A signed-in workspace member must confirm this automation change.');
    return inWorkspace(this.sql, caller.workspaceId, (tx) =>
      this.decideChangeInTransaction(tx, caller, 'rest', id, input),
    );
  }

  private async decideChangeInTransaction(
    tx: Tx,
    caller: Caller,
    surface: 'rest' | 'mcp',
    id: string,
    input: AutomationChangeDecision,
  ) {
    const workspace = caller.workspaceId;
    const { userId } = await this.access(tx, caller, surface, true);
    await lockJobConfiguration(tx, workspace, true);
    const identity = await this.access(tx, caller, surface, true);
    const row = await loadRequest(tx, workspace, userId, id);
    if (row.intent !== 'change') throw notFound('automation change');
    const hash = requestHash([id, input]);
    if ((!row.control || row.control.role === 'admin') && identity.role !== 'admin')
      throw forbidden('A workspace admin must confirm this automation change.');
    const prior = await priorDecision<AutomationChangeReceipt>(tx, workspace, userId, {
      id,
      operation: 'change_decision',
      key: input.idempotencyKey,
      hash,
    });
    if (prior) return prior;
    const control = row.control;
    if (
      !control ||
      control.receipt ||
      row.cancelled_at ||
      row.revision !== input.expectedRevision ||
      control.digest !== input.impact
    )
      throw staleControl();
    let actual = control.impact;
    let result = { state: 'declined', stopped: 0 };
    if (input.decision === 'approve') {
      const current = await inspectControl(
        tx,
        workspace,
        { ...identity, caller },
        control.scope,
        this.resources,
      ).catch((error: unknown) => {
        if (error instanceof AppError && error.status === 404) throw staleControl();
        throw error;
      });
      if (controlChanged(control, current) || current.impact.blockers.length) throw staleControl();
      requireControlChoices(control.impact, control.scope.action, input);
      actual = current.impact;
      const before =
        current.planId && ['archive', 'disable', 'restore_archive'].includes(control.scope.action)
          ? await planTarget(tx, workspace, current.planId)
          : undefined;
      result = await current.apply(input);
      if (before) {
        const after = await planTarget(tx, workspace, before.id);
        row.undo = planUndo(before, after);
      }
    }
    const [clock] = await tx<{ at: Date }[]>`select clock_timestamp() as at`;
    if (!clock) throw new Error('Database clock unavailable');
    const choices =
      input.decision === 'approve'
        ? {
            ...(input.held && { held: input.held }),
            ...(input.live && { live: input.live }),
            ...(input.resumeLive && { resumeLive: input.resumeLive }),
            ...(input.irreversible && { irreversible: input.irreversible }),
            ...(input.rules && { rules: input.rules }),
          }
        : {};
    const receipt: AutomationChangeReceipt = {
      id: randomUUID(),
      actor: caller.actor,
      at: clock.at.toISOString(),
      decision: input.decision,
      impact: actual,
      ...choices,
      ...result,
    };
    const saved = { ...control, receipt };
    await tx`update automation_requests set control=${tx.json(jsonValue(saved))},undo=${row.undo ? tx.json(jsonValue(row.undo)) : null},
        title=${result.state === 'deleted' ? 'Deleted automation' : row.title},
        cancelled_at=null,updated_at=clock_timestamp()
        where workspace_id=${workspace} and owner_id=${userId} and id=${id}`;
    await tx`insert into automation_request_steps
        (workspace_id,request_id,owner_id,operation,key,payload_digest,revision,actor,result)
        values(${workspace},${id},${userId},'change_decision',${input.idempotencyKey},${hash},
          ${row.revision},${tx.json(caller.actor)},${tx.json(jsonValue(receipt))})`;
    return receipt;
  }

  private async exactRequest(
    tx: Tx,
    workspace: string,
    owner: string,
    id: string,
    revision: string,
  ) {
    const row = await loadRequest(tx, workspace, owner, id);
    if (row.revision !== revision || row.cancelled_at)
      throw new AppError(
        409,
        'automation_request_changed',
        'Read the current setup status before continuing.',
        {
          requestId: row.id,
          revision: row.revision,
        },
      );
    return row;
  }

  /** Withdraws whatever a setup staged and has not published. */
  private async retireComponents(tx: Tx, workspace: string, row: RequestRow) {
    if (row.voice_draft_id)
      await this.builds.retireAutomationVoice(
        tx,
        workspace,
        row.voice_draft_id,
        true,
        row.voice_receipt,
      );
    if (row.job_draft_id)
      await this.jobs.cancelAutomationDraft(tx, workspace, row.job_draft_id, row.owner_id);
  }

  prepare(caller: Caller, surface: BuildSurface, input: PrepareRequest) {
    const workspace = caller.workspaceId;
    return this.mutate(
      caller,
      surface,
      'prepare',
      input.idempotencyKey,
      input,
      async (tx, owner) => {
        const previous =
          input.intent === 'continue' || input.intent === 'cancel'
            ? await this.exactRequest(tx, workspace, owner, input.requestId, input.expectedRevision)
            : undefined;
        const id = previous?.id ?? randomUUID();
        const revision = randomUUID();
        const automation =
          previous ??
          ({
            id,
            owner_id: owner,
            origin: caller.actor,
            title: '',
            revision,
            target: null,
            intent: input.intent,
            expected_revision: null,
            job_setup: null,
            job_draft_id: null,
            voice_draft_id: null,
            voice_receipt: null,
            bulk_review_id: null,
            cancelled_at: null,
          } satisfies RequestRow);
        if (input.intent === 'cancel') {
          await this.retireComponents(tx, workspace, automation);
          automation.cancelled_at = new Date();
        } else if (input.intent === 'start') {
          this.requireJobs();
          const plan = await planTarget(tx, workspace, input.target.id);
          if (
            plan.revision !== input.expectedRevision ||
            plan.active_version_id !== input.candidate.expectedVersionId
          )
            throw stale(input.target);
          const receipt = await this.jobs.startAutomationBatch(
            tx,
            caller,
            surface,
            plan.id,
            input.candidate,
            input.idempotencyKey,
          );
          automation.title =
            (await planDefinition(tx, workspace, plan.id))?.name ?? 'Selected records';
          automation.target = input.target;
          automation.undo = {
            planId: plan.id,
            beforeVersion: plan.active_version_id,
            afterVersion: plan.active_version_id,
            beforeStatus: plan.status,
            expectedRevision: plan.revision,
            jobs: receipt.items.map((item) => item.jobId),
          };
        } else if (input.intent === 'restore') {
          this.requireJobs();
          const plan = await planTarget(tx, workspace, input.target.id);
          if (
            plan.revision !== input.expectedRevision ||
            !plan.active_version_id ||
            plan.kind !== 'shared' ||
            plan.status === 'archived'
          )
            throw stale(input.target);
          const saved = await this.jobs.prepareAutomationRestore(
            tx,
            caller,
            surface,
            plan.id,
            input.versionId,
            plan.active_version_id,
          );
          automation.target = input.target;
          automation.expected_revision = input.expectedRevision;
          automation.job_draft_id = saved.reference.draftId;
          automation.title =
            (await planDefinition(tx, workspace, plan.id))?.name ?? 'Restore version';
        } else {
          if (input.intent === 'edit') automation.target = input.target;
          if ('target' in input) automation.expected_revision = input.expectedRevision;
          await this.prepareStep(tx, caller, surface, input, automation);
        }
        const {
          title,
          target,
          job_setup,
          job_draft_id,
          voice_draft_id,
          voice_receipt,
          bulk_review_id,
          expected_revision,
          cancelled_at,
        } = automation;
        await tx`insert into automation_requests(id,workspace_id,owner_id,origin,title,intent,revision,target,
        expected_revision,job_setup,job_draft_id,voice_draft_id,voice_receipt,bulk_review_id,cancelled_at,journey)
        values(${id},${workspace},${owner},${tx.json(caller.actor)},${title},${automation.intent},${revision},
          ${target && tx.json(target)},${expected_revision},${job_setup && tx.json(job_setup)},
          ${job_draft_id},${voice_draft_id},${voice_receipt && tx.json(jsonValue(voice_receipt))},${bulk_review_id},${cancelled_at},true)
        on conflict(id) do update set title=excluded.title,revision=excluded.revision,target=excluded.target,
          job_draft_id=excluded.job_draft_id,voice_draft_id=excluded.voice_draft_id,voice_receipt=excluded.voice_receipt,
          cancelled_at=excluded.cancelled_at,updated_at=clock_timestamp()`;
        automation.revision = revision;
        automation.note = input.note ?? automation.note;
        automation.chat_id =
          caller.agent && !caller.agent.cli && surface === 'chat'
            ? caller.agent.sessionId
            : automation.chat_id;
        automation.unattended_window_id =
          (await this.access(tx, caller, surface, true)).cli?.windowId ?? null;
        await tx`update automation_requests set note=${automation.note ?? null}, chat_id=${automation.chat_id ?? null},
          unattended_window_id=${automation.unattended_window_id},
          undo=${automation.undo ? tx.json(jsonValue(automation.undo)) : null} where id=${id}`;
        if (automation.voice_receipt && automation.chat_id) {
          const voiceId = automation.voice_receipt.savedId;
          await tx`update voice_agents set chat_id=${automation.chat_id} where workspace_id=${workspace} and id=${voiceId} and chat_id is null`;
          await tx`update agent_sessions set automation_voice_ids=array_append(automation_voice_ids,${voiceId}::uuid)
            where workspace_id=${workspace} and id=${automation.chat_id} and not (${voiceId}::uuid=any(automation_voice_ids))`;
        }
        if (automation.job_draft_id && !automation.cancelled_at) {
          const draft = await findJobDraft(tx, workspace, { id: automation.job_draft_id });
          if (draft) {
            if (automation.note)
              await tx`update job_plan_versions set note=${automation.note} where workspace_id=${workspace} and id=${draft.version_id}`;
            if (automation.chat_id)
              await this.attachChat(tx, workspace, draft.plan_id, automation.chat_id);
            await this.advanceDraft(tx, caller, surface, automation, draft);
          }
        }
        return {
          row: automation,
          result: await requestStatus(tx, workspace, automation, this.publicOrigin),
        };
      },
      input.intent === 'start'
        ? (tx) =>
            this.jobs.lockAutomationStart(
              tx,
              workspace,
              input.target.id,
              input.candidate.expectedVersionId,
            )
        : undefined,
    );
  }

  decideSetup(caller: Caller, id: string, input: AutomationSetupDecision) {
    if (caller.person?.check.kind !== 'session' || caller.actor.type !== 'user' || caller.staff)
      throw forbidden('A signed-in workspace member must confirm this automation setup.');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const workspace = caller.workspaceId;
      const { userId } = await this.access(tx, caller, 'rest', true);
      const initial = await loadRequest(tx, workspace, userId, id);
      if (!initial.job_setup?.combined || !initial.job_draft_id) throw notFound('combined setup');
      await this.jobs.lockAutomationGrant(tx, workspace, initial.job_draft_id);
      await lockJobConfiguration(tx, workspace, true);
      await this.access(tx, caller, 'rest', true);
      const row = await loadRequest(tx, workspace, userId, id);
      const hash = requestHash([id, input]);
      const prior = await priorDecision<AutomationStatus>(tx, workspace, userId, {
        id,
        operation: 'setup_decision',
        key: input.idempotencyKey,
        hash,
      });
      if (prior) return prior;
      if (
        row.revision !== input.expectedRevision ||
        row.cancelled_at ||
        !row.job_draft_id ||
        !row.voice_draft_id ||
        !row.voice_receipt
      )
        throw new AppError(409, 'automation_request_changed', 'Read the current setup decision.');
      const current = await requestStatus(tx, workspace, row, this.publicOrigin);
      if (current.applied) return current;
      const draft = await findJobDraft(tx, workspace, { id: row.job_draft_id });
      if (input.decision === 'decline') {
        await this.declineSetup(tx, workspace, row);
      } else {
        if (
          !draft ||
          jobDraftState(draft) !== 'pending' ||
          !current.needsDecision ||
          draft.validation.status !== 'valid' ||
          !input.voiceAccess ||
          !input.voiceImpact ||
          !input.jobAccess
        )
          throw invalid('Wait for the phone number and the exact after-call check.');
        // No calls can use the Voice until this transaction also publishes the
        // checked Job and enables its dedicated, exact line rule.
        await this.voice.publishCombinedVoice(
          tx,
          caller,
          row.voice_receipt.savedId,
          row.voice_receipt.revision,
          row.id,
          input.voiceAccess,
          input.voiceImpact,
          row.note,
        );
        await this.jobs.publishCombinedDraft(tx, caller, draft.id, row.id, input.jobAccess);
      }
      const result = await requestStatus(tx, workspace, row, this.publicOrigin);
      await tx`insert into automation_request_steps
        (workspace_id,request_id,owner_id,operation,key,payload_digest,revision,actor,result)
        values(${workspace},${id},${userId},'setup_decision',${input.idempotencyKey},${hash},${row.revision},
          ${tx.json(caller.actor)},${tx.json(jsonValue(result))})`;
      return result;
    });
  }

  private async declineSetup(tx: Tx, workspace: string, row: RequestRow) {
    await this.retireComponents(tx, workspace, row);
    await tx`update automation_requests set cancelled_at=clock_timestamp(),updated_at=clock_timestamp()
      where workspace_id=${workspace} and id=${row.id}`;
    row.cancelled_at = new Date();
  }

  /** The bearer token is not itself approval authority. The member must have
   * opted in to trusting this exact OAuth connection to present MCP forms. */
  private async clientApproval(tx: Tx, caller: Caller) {
    const identity = await this.access(tx, caller, 'mcp', true);
    if (!identity.oauth) return;
    const [grant] = await tx`select 1 from automation_client_approvals
      where workspace_id=${caller.workspaceId} and user_id=${identity.userId} and client_id=${identity.oauth}
      for share`;
    return grant ? identity : undefined;
  }

  private async clientSnapshot(
    tx: Tx,
    caller: Caller,
    row: RequestRow,
    identity: Awaited<ReturnType<Automations['access']>>,
  ) {
    const workspace = caller.workspaceId;
    if (row.cancelled_at) return;
    if (row.intent === 'change') {
      const status = await this.controlStatus(tx, workspace, row, identity);
      const change = status.change;
      if (!change || !clientDecidable(change)) return;
      const { impact } = change;
      const message = [
        `${change.action.replaceAll('_', ' ')} ${row.title}?`,
        `Live jobs: ${impact.live}. Scheduled: ${impact.scheduled}. Waiting starts: ${impact.held}. Admitted starts: ${impact.admitted}.`,
        ...(impact.unread || impact.lateCalls
          ? ['More work may arrive from events or calls not yet processed.']
          : []),
        ...(impact.liveChoice
          ? [
              impact.finishResumesLive
                ? 'Resume existing jobs so they can finish.'
                : 'Let existing jobs finish.',
            ]
          : []),
        ...(impact.heldChoice ? ['Let waiting starts run.'] : []),
        ...(impact.keepsAnswering ? ['The phone agent keeps answering.'] : []),
      ].join('\n');
      return {
        kind: 'change' as const,
        status,
        message,
        digest: requestHash([row.revision, change]),
      };
    }
    const status = await requestStatus(tx, workspace, row, this.publicOrigin);
    if (!status.needsDecision || status.waitingFor || status.applied || status.complete) return;
    const voiceStep = status.steps.find(
      (step) => step.kind === 'voice_agent' && step.state === 'waiting_for_publication',
    );
    const jobStep = status.steps.find(
      (step) =>
        step.kind === 'job' &&
        ['needs_approval', 'needs_start', 'needs_consent'].includes(step.state),
    );
    const voice =
      voiceStep?.ref &&
      voiceStep.proposalId &&
      (await this.voice.clientProposalReview(
        tx,
        caller,
        voiceStep.ref.id,
        voiceStep.proposalId,
        identity.userId,
      ));
    const draft = jobStep?.draftId && (await findJobDraft(tx, workspace, { id: jobStep.draftId }));
    const job =
      draft && (await this.jobs.clientAutomationReview(tx, caller, draft, identity.userId));
    if ((voiceStep && !voice) || (jobStep && !job) || (!voice && !job)) return;
    if (row.job_setup?.combined && (!voice || !job)) return;
    const reports =
      status.preview?.reports ?? (status.preview?.report ? [status.preview.report] : []);
    const preview = reports.length
      ? `Dry run: ${reports.map(({ status }) => status).join(', ')}.`
      : status.preview?.explanation;
    const message = [voice && voice.message, job && job.message, preview]
      .filter(Boolean)
      .join('\n\n');
    return {
      kind: 'setup' as const,
      status,
      message,
      digest: requestHash([row.revision, voice && voice.digest, job && job.digest]),
      ...(voice &&
        voiceStep?.ref &&
        voiceStep.proposalId && {
          voice: { ...voice, id: voiceStep.ref.id, proposalId: voiceStep.proposalId },
        }),
      ...(job && draft && { job: { ...job, draft } }),
    };
  }

  /** Persist an opaque, short-lived challenge. Its exact candidate and originating
   * tool arguments stay server-side; an agent cannot submit an approval as a tool argument. */
  async offerClientDecision(caller: Caller, status: AutomationStatus, callDigest: string) {
    if (!status.needsDecision || status.ownerId !== caller.person?.id) return { status };
    // Skip the exclusive configuration lock for changes only the browser can decide.
    if (status.change && !clientDecidable(status.change)) return { status };
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.clientApproval(tx, caller);
      if (!identity) return { status };
      const workspace = caller.workspaceId;
      let row = await loadRequest(tx, workspace, identity.userId, status.requestId);
      if (row.job_draft_id) await this.jobs.lockAutomationGrant(tx, workspace, row.job_draft_id);
      await lockJobConfiguration(tx, workspace, true);
      row = await loadRequest(tx, workspace, identity.userId, status.requestId);
      if (row.revision !== status.revision) return { status };
      if (row.voice_draft_id && !row.voice_receipt && !row.cancelled_at) {
        const current = await voiceStep(tx, workspace, row);
        if (!current?.receipt && !current?.expired) {
          const draftId = row.voice_draft_id;
          const staged = await unlessRefused(tx, (sp) =>
            this.builds.stageClientAutomationVoice(sp, caller, draftId, identity.userId),
          );
          if (staged) {
            row.voice_receipt = staged;
            await tx`update automation_requests set voice_receipt=${tx.json(jsonValue(staged))}
              where workspace_id=${workspace} and id=${row.id}`;
          }
        }
      }
      const offer = await unlessRefused(tx, (sp) => this.clientSnapshot(sp, caller, row, identity));
      if (!offer || offer.message.length > 6000)
        return {
          status:
            row.intent === 'change'
              ? status
              : await requestStatus(tx, workspace, row, this.publicOrigin),
        };
      const key = randomUUID();
      await tx`insert into automation_request_steps
        (workspace_id,request_id,owner_id,operation,key,payload_digest,revision,actor,result)
        values(${workspace},${row.id},${identity.userId},'client_question',${key},${callDigest},${row.revision},${tx.json(caller.actor)},
          ${tx.json({ digest: offer.digest, client: identity.oauth })})`;
      return {
        status: offer.status,
        offer: {
          key,
          message: `${offer.message}\n\nDetails: ${offer.status.needsDecision?.url ?? offer.status.statusPath}`,
        },
      };
    });
  }

  async answerClientDecision(
    caller: Caller,
    key: string,
    callDigest: string,
    answer: 'accept' | 'decline' | 'cancel',
  ) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const identity = await this.clientApproval(tx, caller);
      if (!identity)
        throw forbidden('This connection is not allowed to present automation decisions.');
      const workspace = caller.workspaceId;
      const find = () => tx<
        {
          request_id: string;
          revision: string;
          payload_digest: string;
          actor: Caller['actor'];
          result: { digest: string; client: string; answer?: string; status?: AutomationStatus };
          expired: boolean;
        }[]
      >`select request_id,revision,payload_digest,actor,result,created_at < clock_timestamp()-interval '5 minutes' as expired
        from automation_request_steps where workspace_id=${workspace} and owner_id=${identity.userId}
          and operation='client_question' and key=${key}`;
      const [initial] = await find();
      if (
        !initial ||
        initial.payload_digest !== callDigest ||
        initial.actor.id !== caller.actor.id ||
        initial.result.client !== identity.oauth
      )
        throw invalid('Read the current automation decision.');
      let row = await loadRequest(tx, workspace, identity.userId, initial.request_id);
      if (row.job_draft_id) await this.jobs.lockAutomationGrant(tx, workspace, row.job_draft_id);
      await lockJobConfiguration(tx, workspace, true);
      const [question] = await find();
      if (
        !question ||
        question.expired ||
        question.payload_digest !== callDigest ||
        question.result.client !== identity.oauth
      )
        throw invalid('The automation decision has expired. Open its decision link.');
      if (question.result.status) {
        if (question.result.answer !== answer) throw invalid('This decision was already answered.');
        return question.result.status;
      }
      row = await loadRequest(tx, workspace, identity.userId, question.request_id);
      if (row.revision !== question.revision)
        throw invalid('The automation changed. Read its current decision.');
      const offer = await this.clientSnapshot(tx, caller, row, identity);
      if (!offer || offer.digest !== question.result.digest)
        throw invalid('The automation or its access changed. Read its current decision.');
      if (answer !== 'cancel') {
        if (offer.kind === 'change') {
          const change = offer.status.change;
          if (!change) throw invalid('Read the current change.');
          const impact = change.impact;
          await this.decideChangeInTransaction(tx, caller, 'mcp', row.id, {
            decision: answer === 'accept' ? 'approve' : 'decline',
            expectedRevision: row.revision,
            impact: change.digest,
            idempotencyKey: key,
            ...(answer === 'accept' && {
              ...(impact.liveChoice && { live: 'finish' as const }),
              ...(impact.heldChoice && { held: 'run' as const }),
              ...(impact.liveChoice && impact.finishResumesLive && { resumeLive: true as const }),
            }),
          });
        } else if (answer === 'decline') {
          await this.declineSetup(tx, workspace, row);
        } else {
          if (offer.voice)
            await this.voice.publishClientAutomationVoice(
              tx,
              caller,
              offer.voice.id,
              offer.voice.proposalId,
              identity.userId,
              offer.voice.access,
              offer.voice.impact,
              row.note,
              row.job_setup?.combined ? row.id : undefined,
            );
          if (offer.job)
            await this.jobs.publishClientAutomationJob(
              tx,
              caller,
              offer.job.draft,
              offer.job.access,
              row.job_setup?.combined ? row.id : undefined,
            );
        }
      }
      let result: AutomationStatus = offer.status;
      if (answer !== 'cancel') {
        row = await loadRequest(tx, workspace, identity.userId, row.id);
        result = await this.controlStatus(tx, workspace, row, identity);
      }
      await tx`update automation_request_steps set result=${tx.json(jsonValue({ ...question.result, answer, status: result }))}
        where workspace_id=${workspace} and owner_id=${identity.userId} and operation='client_question' and key=${key}`;
      return result;
    });
  }

  private async advanceDraft(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    row: RequestRow,
    draft: JobDraftRow,
  ) {
    if (row.job_setup?.combined || draft.start_request_id || jobDraftState(draft) !== 'pending')
      return;
    const workspace = caller.workspaceId;
    const before = await planTarget(tx, workspace, draft.plan_id);
    const access = await this.access(tx, caller, surface, true);
    const unattended = !!access.cli?.windowId && access.cli.windowId === row.unattended_window_id;
    // The decision/status page remains readable when a candidate goes stale or loses access.
    const applied = await unlessRefused(tx, (sp) =>
      this.jobs.applyAutomationDraft(sp, caller, surface, draft, row.origin, unattended),
    );
    if (applied === undefined) return;
    if (!applied) {
      if (draft.validation.status === 'valid' && draft.base_version_id === before.active_version_id)
        await this.automaticPreview(tx, caller, surface, row, draft);
      return;
    }
    // Publishing recorded what undo restores.
    const [published] = await tx<
      Pick<RequestRow, 'undo'>[]
    >`select undo from automation_requests where workspace_id=${workspace} and id=${row.id}`;
    row.undo = published?.undo;
    await recheckCliDataWrite(tx, workspace, access.cli, 'editor', {
      kind: 'Automation applied',
      event: { type: 'automation_applied', name: row.note ?? row.title },
      detail: row.note ?? row.title,
      ...(row.undo && { undo: `retainer automation undo ${row.id}` }),
    });
  }

  private async automaticPreview(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    row: RequestRow,
    draft: JobDraftRow,
  ) {
    const workspace = caller.workspaceId;
    const [previous] =
      await tx`select 1 from automation_request_steps where workspace_id=${workspace} and request_id=${row.id} and revision=${row.revision} and operation='preview' limit 1`;
    if (previous) return;
    let result: AutomationPreviewResult;
    try {
      result = await tx.savepoint(async (sp) => {
        const scope = sp as unknown as Tx;
        const retained =
          draft.routing_review?.kind !== 'replace'
            ? (await currentRouting(scope, workspace, draft.plan_id)).triggers
            : [];
        const rule = [...draft.proposed_triggers, ...retained].find(
          (r) =>
            r.mode === 'start' &&
            r.source.kind !== 'inbound_call' &&
            (r.source.kind !== 'schedule' || r.source.records),
        );
        let samples: (string | undefined)[] = [undefined];
        if (rule) {
          const match = await this.jobs.previewTriggerInTransaction(
            scope,
            caller,
            draft.plan_id,
            rule.source,
            row.owner_id,
            draft.version_id,
            true,
          );
          samples = match.wouldStart
            ? match.sample.slice(0, Math.min(3, match.wouldStart)).map((record) => record.id)
            : [];
        } else {
          const [version] = await scope<
            { record_action: { objectTypeId: string } | null }[]
          >`select record_action from job_plan_versions where workspace_id=${workspace} and id=${draft.version_id}`;
          if (version?.record_action) {
            const records = await scope<
              { id: string }[]
            >`select id from records where workspace_id=${workspace} and object_type_id=${version.record_action.objectTypeId} and deleted_at is null and merged_into_id is null and private_to_user is null order by id limit 3`;
            samples = records.map((record) => record.id);
          }
        }
        if (!samples.length)
          return {
            component: 'job',
            state: 'skipped',
            explanation: 'No eligible records for a dry run.',
          } as const;
        const previewIds: string[] = [];
        for (const id of samples) {
          const preview = await this.jobs.previewInTransaction(
            scope,
            caller,
            draft.plan_id,
            draft.version_id,
            { input: {}, ...(id && { focusRecordId: id }) },
            surface,
            true,
          );
          previewIds.push(preview.id);
        }
        return {
          component: 'job',
          state: 'queued',
          explanation: `Dry run on ${samples.length} sample${samples.length === 1 ? '' : 's'}.`,
          previewIds,
        } as const;
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      result = {
        component: 'job',
        state: 'unavailable',
        explanation: `Dry run could not complete: ${error.message}`,
      };
    }
    await tx`insert into automation_request_steps(workspace_id,request_id,owner_id,operation,key,payload_digest,revision,actor,result)
      values(${workspace},${row.id},${row.owner_id},'preview',${`automatic:${row.revision}`},${requestHash(row.revision)},${row.revision},${tx.json(caller.actor)},${tx.json(jsonValue(result))})`;
  }

  private async attachChat(tx: Tx, workspace: string, planId: string, chatId: string) {
    await tx`update job_plans set chat_id=${chatId} where workspace_id=${workspace} and id=${planId} and
      (chat_id is null or not exists(select 1 from agent_sessions where workspace_id=${workspace} and id=job_plans.chat_id and status='open'))`;
    await tx`update agent_sessions set automation_plan_ids=array_append(automation_plan_ids,${planId}::uuid)
      where workspace_id=${workspace} and id=${chatId} and not (${planId}::uuid=any(automation_plan_ids))`;
  }

  undo(caller: Caller, surface: BuildSurface, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const workspace = caller.workspaceId;
      const access = await this.access(tx, caller, surface, true);
      await lockJobConfiguration(tx, workspace, true);
      const row = await loadRequest(tx, workspace, access.userId, id);
      if (!row.undo) throw invalid('There is no reversible change.');
      if (row.undone_at) return { applied: true as const, summary: 'Already undone.' };
      const undo = row.undo;
      if ('voiceId' in undo) {
        const voice = await voiceAutomationImpact(tx, workspace, undo.voiceId);
        if (voice.revision !== undo.expectedRevision)
          throw stale({ kind: 'voice_agent', id: undo.voiceId });
        if (row.control?.role === 'admin' && access.role !== 'admin')
          throw forbidden('An admin must undo this change.');
        await this.voice.undoAutomationVoice(
          tx,
          caller,
          undo.voiceId,
          undo.beforeVersion,
          undo.beforeStatus,
        );
      } else {
        const plan = await planTarget(tx, workspace, undo.planId);
        if (undo.jobs) {
          for (const id of undo.jobs) {
            const job = await lockJob(tx, workspace, id);
            if (job && isLiveJob(job.state)) await closeJob(tx, job, 'stopped', 'person_stopped');
          }
        } else {
          if (plan.revision !== undo.expectedRevision) throw stale({ kind: 'plan', id: plan.id });
          if (row.control?.role === 'admin' && access.role !== 'admin')
            throw forbidden('An admin must undo this change.');
          if (
            plan.status === 'archived' &&
            undo.beforeVersion &&
            (undo.beforeStatus === 'paused' || undo.beforeStatus === 'active')
          ) {
            await this.jobs.restoreArchivedAutomation(
              tx,
              caller,
              plan.id,
              undo.beforeVersion,
              undo.rules ?? [],
              undo.beforeStatus,
            );
          } else if (undo.beforeStatus === 'archived') {
            await lockPlanRouting(tx, workspace, plan.id);
            const work = await routingWork(tx, workspace, plan.id);
            if (hasRoutingWork(work))
              throw new AppError(
                409,
                'job_routing_work_pending',
                'Starts are waiting since the restore. Let them finish, or archive the plan and decide about them.',
              );
            await retireAutomationPlan(tx, this.jobs, workspace, plan.id, false);
          } else {
            if (undo.beforeVersion !== undo.afterVersion) {
              if (!undo.beforeVersion || !undo.afterVersion)
                throw invalid('The published version is missing.');
              await this.jobs.undoAutomationVersion(
                tx,
                caller,
                plan.id,
                undo.beforeVersion,
                undo.afterVersion,
              );
            }
            if (
              (plan.status === 'active' || plan.status === 'paused') &&
              (undo.beforeStatus === 'active' || undo.beforeStatus === 'paused')
            )
              await setPlanPause(
                tx,
                workspace,
                { id: plan.id, status: plan.status },
                undo.beforeStatus,
              );
            else
              await tx`update job_plans set status=${undo.beforeStatus},stop_on_retirement=false,updated_at=clock_timestamp() where id=${plan.id} and workspace_id=${workspace}`;
            if (undo.beforeStatus === 'paused' && undo.beforeFailureStreak !== undefined)
              await tx`update job_plans set paused_reason='failures',failed_streak=${undo.beforeFailureStreak}
                where workspace_id=${workspace} and id=${plan.id}`;
            if (undo.beforeVersion)
              await this.jobs.restoreAutomationRules(
                tx,
                caller,
                plan.id,
                undo.beforeVersion,
                undo.rules ?? [],
              );
          }
        }
      }
      await recheckCliDataWrite(tx, workspace, access.cli, 'editor', {
        kind: 'Automation undone',
        event: { type: 'automation_undone', name: row.title },
        detail: row.title,
      });
      await tx`update automation_requests set undone_at=clock_timestamp() where id=${id} and workspace_id=${workspace}`;
      await tx`insert into automation_request_steps(workspace_id,request_id,owner_id,operation,key,payload_digest,revision,actor,result)
        values(${workspace},${id},${access.userId},'undo',${id},${requestHash(id)},${row.revision},${tx.json(caller.actor)},${tx.json({ applied: true })})`;
      return { applied: true as const, summary: 'Change undone. Completed effects remain.' };
    });
  }

  private async prepareStep(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    input: Exclude<PrepareRequest, { intent: 'cancel' | 'start' | 'restore' }>,
    request: RequestRow,
  ) {
    const workspace = caller.workspaceId;
    const candidate: z.output<typeof automationCandidate> = input.candidate;
    if (
      input.intent === 'continue' &&
      (input.step === 'voice_agent') !== (candidate.kind === 'voice_agent')
    )
      throw invalid('Use a complete candidate for the selected step.');
    if (input.intent === 'reuse' || input.intent === 'repeat') {
      const original =
        input.target.kind === 'job' &&
        (await ownedJob(tx, workspace, input.target.id, request.owner_id));
      if (!original) throw notFound('owned one-off');
      if (original.revision !== input.expectedRevision) throw stale(input.target);
      if (
        (input.intent === 'repeat' && candidate.kind !== 'one_off') ||
        (input.intent === 'reuse' && candidate.kind !== 'shared')
      )
        throw invalid(
          'Repeat with a fresh one-off, or generalize the one-off into a fresh shared plan.',
        );
    }
    if (candidate.kind === 'voice_agent') {
      this.requireVoice();
      if (!candidate.definition.voice && !this.voice.options.text)
        throw invalid('A text channel is unavailable in this workspace.');
      let target: VoiceEditTarget | undefined;
      if (input.intent === 'edit') {
        if (
          input.target.kind !== 'voice_agent' ||
          input.component.kind !== 'voice_agent' ||
          input.routing
        )
          throw invalid('A Voice edit needs a Voice target and component.');
        target = await voiceEditTarget(tx, workspace, input.target, input.expectedRevision);
      }
      if (input.intent === 'continue') {
        if (request.job_setup?.combined)
          throw invalid('Cancel and prepare both components again to replace this staged Voice.');
        if (!request.voice_draft_id) throw invalid('This setup does not have a Voice step.');
        const prior = await voiceStep(tx, workspace, request);
        if ((!prior || prior.expired) && !input.replaceClosed)
          throw new AppError(
            409,
            'automation_step_closed',
            'Explicitly replace the expired or missing Voice draft.',
          );
        if (request.intent === 'edit') {
          if (request.target?.kind !== 'voice_agent')
            throw invalid('The original Voice target is missing.');
          target = await voiceEditTarget(tx, workspace, request.target, request.expected_revision);
        }
        await this.builds.retireAutomationVoice(
          tx,
          workspace,
          request.voice_draft_id,
          false,
          request.voice_receipt,
        );
        request.voice_receipt = null;
      }
      if (
        input.intent === 'create' &&
        input.candidate.kind === 'voice_agent' &&
        input.candidate.jobSetup
      ) {
        this.requireJobs();
        if (!candidate.definition.voice || !this.availability.phone)
          throw invalid('A combined setup requires an available telephone Voice.');
        request.job_setup = input.candidate.jobSetup;
      }
      request.voice_draft_id = await this.builds.prepareAutomationVoice(
        tx,
        caller,
        request.owner_id,
        candidate.definition,
        target,
      );
      request.title = candidate.definition.name;
      if (
        input.intent === 'create' &&
        input.candidate.kind === 'voice_agent' &&
        input.candidate.followUp
      ) {
        await this.prepareCombinedFollowUp(tx, caller, surface, request, input.candidate);
        return;
      }
      const access = await this.access(tx, caller, surface, true);
      const beforeVoice = target && (await voiceAutomationImpact(tx, workspace, target.id));
      // When it cannot go live as it is, the draft stays for a person to decide.
      const applied = await unlessRefused(tx, (sp) =>
        this.voice.applyAutomationVoice(
          sp,
          caller,
          access.userId,
          candidate.definition,
          target,
          !!access.cli?.windowId,
          input.note,
        ),
      );
      if (applied) {
        request.voice_receipt = {
          draftId: request.voice_draft_id,
          action: 'publish',
          savedId: applied.id,
          revision: applied.updatedAt,
          reviewer: caller.actor,
          keptAt: new Date().toISOString(),
        };
        if (beforeVoice?.active_version_id && target) {
          const after = await voiceAutomationImpact(tx, workspace, target.id);
          request.undo = voiceUndo(target.id, beforeVoice, after);
        }
        await tx`update feature_build_drafts set receipt=${tx.json(jsonValue(request.voice_receipt))} where workspace_id=${workspace} and id=${request.voice_draft_id}`;
      }
      return;
    }
    this.requireJobs();
    let draft: JobDraftInput = candidate;
    let expectedRoutingDigest: string | undefined;
    if (input.intent === 'edit') {
      if (candidate.kind !== 'shared')
        throw invalid('Use a shared plan candidate to edit a shared automation.');
      let planId = input.target.id;
      if (input.component.kind === 'follow_up') {
        if (input.target.kind !== 'voice_agent')
          throw invalid('A follow-up edit needs a Voice target.');
        const component = input.component;
        const current = await voiceAutomationImpact(tx, workspace, input.target.id);
        const binding = current.bindings.find(
          (item) => item.lineId === component.lineId && item.triggerId === component.triggerId,
        );
        if (!binding) throw stale(input.target);
        planId = binding.planId;
      } else if (input.component.kind !== 'plan' || input.target.kind !== 'plan') {
        throw invalid('A plan edit needs a Plan target or the exact Voice follow-up binding.');
      }
      const current = await planTarget(tx, workspace, planId);
      if (current.revision !== input.expectedRevision) throw stale(input.target);
      if (current.kind !== 'shared' || !current.active_version_id || current.status === 'archived')
        throw stale(input.target);
      expectedRoutingDigest = current.routing.digest;
      if (
        input.component.kind === 'follow_up' &&
        input.routing?.kind === 'replace' &&
        (input.routing.triggers.length !== 1 ||
          input.routing.triggers.some(
            ({ source }) => source.kind !== 'inbound_call' || source.agentId !== input.target.id,
          ))
      )
        throw invalid('A follow-up replacement must stay attached to the same Voice.');
      draft = {
        ...candidate,
        target: { planId, expectedActiveVersionId: current.active_version_id },
        ...(input.routing && { routing: input.routing }),
      };
    }
    if (input.intent === 'continue') {
      if (!request.job_draft_id && !request.job_setup)
        throw invalid('This setup does not have a Job step.');
      draft = await this.continueJob(tx, input, draft, request, workspace);
    }
    const { calls } = draft.version.grantCeiling;
    if (calls && calls.voiceVersionId === undefined)
      throw invalid('Use the exact published Voice version and number from capabilities.');
    if (
      (calls ||
        (draft.kind === 'shared' &&
          inboundSource([
            ...(draft.triggers ?? []),
            ...(draft.routing?.kind === 'replace' ? draft.routing.triggers : []),
          ]))) &&
      !this.availability.phone
    )
      throw new AppError(503, 'calling_unavailable', 'Telephone calling is unavailable.');
    const saved = await this.jobs.proposeDraftInTransaction(tx, caller, surface, draft, {
      portable: true,
      ...(expectedRoutingDigest && { expectedRoutingDigest }),
      ...(input.intent === 'continue' && input.replaceClosed && { replaceClosed: true }),
      ...(request.job_setup?.combined &&
        request.voice_receipt && {
          pendingVoiceProposal: request.voice_receipt.revision,
        }),
    });
    request.job_draft_id = saved.reference.draftId;
    if (!request.voice_draft_id) request.title = candidate.version.name;
  }

  private async prepareCombinedFollowUp(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    request: RequestRow,
    candidate: Extract<
      Extract<PrepareRequest, { intent: 'create' }>['candidate'],
      { kind: 'voice_agent' }
    >,
  ) {
    const workspace = caller.workspaceId;
    const followUp = candidate.followUp;
    if (
      !followUp ||
      !request.voice_draft_id ||
      candidate.jobSetup ||
      !candidate.definition.voice ||
      !this.availability.phone
    )
      throw invalid('Prepare a telephone Voice and its complete after-call plan together.');
    this.requireJobs();
    if (followUp.version.grantCeiling.calls && !followUp.version.grantCeiling.calls.voiceVersionId)
      throw invalid('Use the exact published Voice version and number from capabilities.');
    // The existing separate approval flow remains available when a different
    // member's account requires an independent consent decision.
    if (
      followUp.version.grantCeiling.triggerMember?.userId !== request.owner_id ||
      candidate.definition.actions.some(
        (action) => 'accountOwner' in action && action.accountOwner !== request.owner_id,
      )
    )
      throw invalid(
        'A combined setup must use your own accounts. Request other owners’ consent in separate reviews.',
      );
    const schema = await getSchema(tx, workspace);
    const event =
      schema.objectsById.get(candidate.definition.event) ??
      schema.objectsByUniversalId.get(candidate.definition.event);
    const bindings = await readWorkspaceBindings(tx, workspace);
    if (!event?.isEvent || !bindings?.contact.object)
      throw invalid('The Voice must save calls to a visible event with a workspace contact.');
    const saved = await this.voice.propose(tx, caller, candidate.definition);
    // The proposal id is the reserved Voice version id. The operator assigns
    // the reserved line; no live trigger points at either reservation yet.
    const source = {
      kind: 'inbound_call' as const,
      agentId: saved.id,
      voiceVersionId: saved.updatedAt,
      lineId: randomUUID(),
      objectTypeId: event.id,
      focus: { objectTypeId: bindings.contact.object },
    };
    const draft = await this.jobs.proposeDraftInTransaction(
      tx,
      caller,
      surface,
      {
        ...followUp,
        triggers: [{ mode: 'start', keyMode: 'record', source }],
      },
      { portable: true, pendingVoiceProposal: saved.updatedAt },
    );
    request.job_setup = {
      direction: 'inbound',
      goal: followUp.version.goal.slice(0, 1500),
      start: 'After answered calls',
      combined: true,
    };
    request.job_draft_id = draft.reference.draftId;
    request.voice_receipt = {
      draftId: request.voice_draft_id,
      action: 'propose',
      savedId: saved.id,
      revision: saved.updatedAt,
      reviewer: caller.actor,
      keptAt: new Date().toISOString(),
    };
    await tx`update feature_build_drafts set receipt=${tx.json(jsonValue(request.voice_receipt))}
      where workspace_id=${workspace} and id=${request.voice_draft_id}`;
  }

  private async continueJob(
    tx: Tx,
    input: Extract<PrepareRequest, { intent: 'continue' }>,
    draft: JobDraftInput,
    request: RequestRow,
    workspace: string,
  ): Promise<JobDraftInput> {
    const prior = request.job_draft_id
      ? await findJobDraft(tx, workspace, { id: request.job_draft_id })
      : undefined;
    if (prior && jobDraftState(prior) === 'withdrawn' && !input.replaceClosed)
      throw new AppError(
        409,
        'automation_step_closed',
        'Explicitly replace the withdrawn Job draft.',
      );
    if (request.job_draft_id && !prior && !input.replaceClosed)
      throw new AppError(
        409,
        'automation_step_closed',
        'Explicitly replace the missing Job draft.',
      );
    const revise = prior ? { revisesDraftId: prior.id } : {};
    if (!request.job_setup || !request.voice_draft_id) return { ...draft, ...revise };
    if (request.job_setup.combined) {
      if (
        !prior ||
        draft.kind !== 'shared' ||
        draft.triggers?.length ||
        draft.version.grantCeiling.triggerMember?.userId !== request.owner_id
      )
        throw invalid(
          'Revise the shared after-call plan with your own account and its reserved line.',
        );
      return { ...draft, ...revise, triggers: prior.proposed_triggers };
    }
    const voice = await voiceStep(tx, workspace, request);
    const versionId = voice?.published_version_id;
    const agentId = voice?.receipt?.savedId;
    if (!agentId || !versionId || voice.active_version_id !== versionId)
      throw new AppError(
        409,
        'voice_publication_required',
        'Publish the exact reviewed Voice proposal before preparing its Job.',
      );
    if (request.job_setup.direction === 'outbound') {
      const calls = draft.version.grantCeiling.calls;
      if (calls?.agentId !== agentId || calls.voiceVersionId !== versionId)
        throw invalid(
          'Select this setup’s published Voice version and an eligible outbound number from capabilities.',
        );
      return { ...draft, ...revise };
    }
    if (draft.kind !== 'shared')
      throw invalid('An inbound call follow-up requires a dedicated shared plan.');
    const lineId = input.lineId ?? inboundSource(prior?.proposed_triggers)?.lineId;
    if (!lineId) throw invalid('Select the assigned line ID from capabilities.');
    if (draft.triggers?.length)
      throw invalid('Retainer builds the dedicated inbound rule from the selected line.');
    const [binding] = await tx<{ event_id: string; contact_id: string }[]>`
      select o.id as event_id,w.workspace_bindings->'contact'->>'object' as contact_id
      from workspaces w join voice_agent_lines l on l.workspace_id=w.id and l.id=${lineId}
      join customer_numbers n on n.workspace_id=w.id and n.id=l.number_id
      join voice_agent_versions v on v.workspace_id=w.id and v.id=${versionId} and v.agent_id=l.agent_id
      join object_types o on o.workspace_id=w.id and
        (o.id::text=v.definition->>'event' or o.universal_id::text=v.definition->>'event')
      where w.id=${workspace} and l.agent_id=${agentId} and l.detached_at is null and n.unassigned_at is null
        and n.provider='twilio' and v.definition->'voice' is not null`;
    if (!binding?.contact_id)
      throw new AppError(
        409,
        'automation_line_unavailable',
        'An operator must assign an eligible line to this published Voice.',
      );
    return {
      ...draft,
      ...revise,
      triggers: [
        {
          mode: 'start',
          keyMode: 'record',
          source: {
            kind: 'inbound_call',
            agentId,
            voiceVersionId: versionId,
            lineId,
            objectTypeId: binding.event_id,
            focus: { objectTypeId: binding.contact_id },
          },
        },
      ],
    };
  }

  preview(caller: Caller, surface: BuildSurface, id: string, input: AutomationPreviewInput) {
    const workspace = caller.workspaceId;
    return this.mutate(
      caller,
      surface,
      'preview',
      input.idempotencyKey,
      { id, ...input },
      async (tx, owner) => {
        const row = await this.exactRequest(tx, workspace, owner, id, input.expectedRevision);
        const result = await this.previewStep(tx, caller, surface, row, input);
        return { row, result };
      },
    );
  }

  private async previewStep(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    row: RequestRow,
    input: AutomationPreviewInput,
  ): Promise<AutomationPreviewResult> {
    const component = input.component;
    const workspace = caller.workspaceId;
    if (input.callSample && component !== 'job') throw invalid('A synthetic call is a Job sample.');
    if (component === 'voice_agent') {
      const draft = row.voice_draft_id && (await voiceStep(tx, workspace, row));
      if (draft && !draft.withdrawn_at && draft.receipt) {
        const [ws] = await tx<
          { slug: string }[]
        >`select slug from workspaces where id=${workspace}`;
        return {
          component,
          state: 'available',
          explanation: 'Try the current Voice or proposal in its browser test session.',
          path: `/app/w/${encodeURIComponent(ws?.slug ?? '')}/voice-agents/${draft.receipt.savedId}`,
        };
      }
      return draft && !draft.expired && row.voice_draft_id
        ? {
            component,
            state: 'available',
            explanation:
              'Open the Voice review and try a browser test session. Preview actions are simulated.',
            path: buildPreviewLink(workspace, row.voice_draft_id, this.publicOrigin).previewPath,
          }
        : { component, state: 'unavailable', explanation: 'Prepare a current Voice review first.' };
    }
    const draft = row.job_draft_id && (await findJobDraft(tx, workspace, { id: row.job_draft_id }));
    if (!draft || !this.availability.jobs)
      return {
        component,
        state: 'unavailable',
        explanation: 'A current Job draft and the Jobs runtime are required.',
      };
    if (component === 'routing') {
      const rules = draft.proposed_triggers.length
        ? draft.proposed_triggers
        : (await currentRouting(tx, workspace, draft.plan_id)).triggers;
      const rule = rules[input.triggerIndex ?? 0];
      if (
        !rule ||
        rule.source.kind === 'inbound_call' ||
        (rule.source.kind === 'schedule' && !rule.source.records) ||
        rule.mode === 'wake'
      )
        return {
          component,
          state: 'skipped',
          explanation:
            'This rule has no record sample. Incoming calls qualify only after the reviewed boundary.',
        };
      const match = await this.jobs.previewTriggerInTransaction(
        tx,
        caller,
        draft.plan_id,
        rule.source,
        row.owner_id,
        draft.version_id,
      );
      return {
        component,
        state: 'available',
        explanation: 'Checked current matching records. No work was started.',
        match,
      };
    }
    if (input.callSample) {
      const followUp =
        inboundSource(draft.proposed_triggers) ??
        inboundSource((await currentRouting(tx, workspace, draft.plan_id)).triggers);
      if (!followUp) throw invalid('A synthetic call requires a call follow-up plan.');
      if (!input.callSample.identified || input.callSample.outcome !== 'answered')
        return {
          component,
          state: 'skipped',
          explanation:
            'The synthetic call did not meet the answered and identified caller requirements.',
        };
    }
    const sample = input.sample ?? {
      input: draft.start_input ?? {},
      ...(draft.focus_record_id && { focusRecordId: draft.focus_record_id }),
    };
    const preview = await this.jobs.previewInTransaction(
      tx,
      caller,
      draft.plan_id,
      draft.version_id,
      sample,
      surface,
      true,
      input.callSample,
    );
    return {
      component,
      state: 'queued',
      explanation: 'Jobs will check the sample in its sandbox. Read setup status for the result.',
      previewId: preview.id,
    };
  }
}
