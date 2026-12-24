import { randomUUID } from 'node:crypto';
import type {
  AutomationChangeDecision,
  AutomationChangeImpact,
  AutomationChangeInput,
  AutomationChangeReceipt,
  AutomationChangeReview,
  AutomationChannel,
  AutomationControlOption,
  AutomationOverview,
  AutomationRef,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import { agentPlan } from '../db/agent-work.js';
import type { Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { lockPlanRouting } from '../job-runtime/delivery.js';
import { setPlanPause } from '../job-runtime/pause.js';
import { jobRetryError } from '../job-runtime/review.js';
import { missedStart } from '../job-runtime/start-time.js';
import { closeJob, isLiveJob, jobClock, lockJob } from '../job-runtime/state.js';
import { type JobView, liveJobStates } from '../job-runtime/types.js';
import {
  discardPausedAutomationWork,
  jobControlWork,
  restorableRules,
  retireAutomationPlan,
} from '../jobs/automation-controls.js';
import { routingWork } from '../jobs/edit-routing.js';
import { planTarget } from '../jobs/plan-target.js';
import { inspectJobPlanPurge } from '../jobs/purge.js';
import type { Jobs } from '../jobs/service.js';
import { automationChannels } from '../reads/automation-overview.js';
import { voiceControlImpact } from '../voice-agents/automation-controls.js';
import { voiceAutomationImpact } from '../voice-agents/automation-impact.js';
import { loadAgent, type VoiceAgents } from '../voice-agents/service.js';
import { planDefinition } from './targets.js';

type Scope = Pick<AutomationChangeInput, 'action' | 'component' | 'target'>;
type Identity = { userId: string; role: string; caller?: Caller };
type Resources = { jobs: Jobs; voice: VoiceAgents };
type Preview = {
  title: string;
  revision: string;
  planId?: string;
  role: AutomationChangeReview['role'];
  impact: AutomationChangeImpact;
  configuration: string;
  /** `by` is who it is recorded as, when that is not who asked. */
  apply: (decision: Approval, by?: Caller) => Promise<{ state: string; stopped: number }>;
};
type Approval = Extract<AutomationChangeDecision, { decision: 'approve' }>;
export type SavedControl = {
  scope: Scope;
  configuration: string;
  impact: AutomationChangeImpact;
  digest: string;
  role: AutomationChangeReview['role'];
  receipt?: AutomationChangeReceipt;
};

const invalidScope = () =>
  new AppError(422, 'invalid_automation_scope', 'Select an exact component for this action.');
export const staleControl = () =>
  new AppError(
    409,
    'automation_impact_changed',
    'Read the current automation and prepare a fresh review.',
  );

function impact(state: string): AutomationChangeImpact {
  return {
    state,
    live: 0,
    scheduled: 0,
    held: 0,
    admitted: 0,
    lateCalls: 0,
    unread: false,
    lines: 0,
    channels: [],
    keepsAnswering: false,
    liveChoice: false,
    heldChoice: false,
    finishResumesLive: false,
    blockers: [],
  };
}

const block = (out: AutomationChangeImpact, code: string, message: string) =>
  out.blockers.push({ code, message });

export function requireControlChoices(
  preview: AutomationChangeImpact,
  action: Scope['action'],
  decision: Approval,
) {
  if (
    !!decision.live !== preview.liveChoice ||
    !!decision.held !== preview.heldChoice ||
    !!decision.resumeLive !== (decision.live === 'finish' && preview.finishResumesLive) ||
    !!decision.irreversible !== (action === 'delete') ||
    !!decision.rules !== !!preview.rules ||
    decision.rules?.some((id) => !preview.rules?.some((rule) => rule.id === id))
  ) {
    throw new AppError(
      422,
      'automation_choice_required',
      'Confirm each impact choice shown in this review.',
    );
  }
}

/** Whether a person must confirm the change: it can't be undone, or leaves them a choice. */
export function needsDecision(
  { action, component }: Pick<Scope, 'action' | 'component'>,
  impact: AutomationChangeImpact,
) {
  return (
    impact.blockers.length > 0 ||
    action === 'delete' ||
    ['run_now', 'send_again', 'close_missed_start'].includes(action) ||
    (action === 'retry' && component.kind === 'plan') ||
    !!impact.rules ||
    impact.finishResumesLive ||
    (action === 'stop' && component.kind === 'plan' && impact.live > 0) ||
    (action === 'remove_follow_up' && impact.live > 0) ||
    // Archiving an agent stops its assignments for good.
    (action === 'archive' && component.kind === 'voice_agent' && impact.live > 0) ||
    (['archive', 'disable', 'remove_follow_up'].includes(action) &&
      (impact.held > 0 || impact.unread || impact.lateCalls > 0))
  );
}

/** Choices the person has to make that this request leaves out, with what they are about. */
export function missingChoices(
  impact: AutomationChangeImpact,
  { action, live, held, rules }: Pick<AutomationChangeInput, 'action' | 'live' | 'held' | 'rules'>,
) {
  // Archiving a plan drops the starts still waiting, so that needs saying too.
  const drops =
    ['archive', 'disable', 'remove_follow_up'].includes(action) &&
    (impact.held > 0 || impact.lateCalls > 0);
  return [
    ...(impact.liveChoice && !live ? ['live' as const] : []),
    ...((impact.heldChoice && !held) || (drops && held !== 'discard') ? ['held' as const] : []),
    ...(impact.rules && !rules ? ['rules' as const] : []),
  ];
}

export function choiceRequired(
  impact: AutomationChangeImpact,
  action: Scope['action'],
  choices: ReturnType<typeof missingChoices>,
) {
  const drops = choices.includes('held') && !impact.heldChoice;
  const ask = [
    ...(choices.includes('live')
      ? [`${impact.live} jobs are still running: pass live "finish" or "stop".`]
      : []),
    ...(choices.includes('held')
      ? [
          `${impact.held + impact.lateCalls} starts are waiting: ${
            drops
              ? `${action} drops them, so pass held "discard", or wait until they have run.`
              : 'pass held "run" or "discard".'
          }`,
        ]
      : []),
    ...(choices.includes('rules') ? ['Pass rules: the start rules to turn back on.'] : []),
  ];
  return new AppError(
    409,
    'choice_required',
    `Nothing changed. ${ask.join(' ')} Use what your person said, or ask them in chat.`,
    { choices, impact },
  );
}

const growingCategories = ['live', 'scheduled', 'held', 'admitted', 'lateCalls'] as const;
export function controlChanged(saved: SavedControl, current: Preview) {
  return (
    saved.configuration !== current.configuration ||
    growingCategories.some((key) => saved.impact[key] === 0 && current.impact[key] > 0) ||
    // Stop all applies to whatever is live, so it never covers more than the person confirmed.
    (saved.scope.action === 'stop' && current.impact.live > saved.impact.live) ||
    (!saved.impact.unread && current.impact.unread)
  );
}

function asPerson(caller: Caller | undefined) {
  if (!caller) throw forbidden('A workspace member must make this change.');
  return caller;
}

/** Changes that only move work forward, so there is nothing to undo. */
export const isWorkAction = (action: Scope['action']) =>
  ['stop', 'retry', 'run_now', 'send_again', 'close_missed_start'].includes(action);

/** Inspect under the Jobs configuration lock; `apply` needs it exclusive. */
export async function inspectControl(
  tx: Tx,
  workspace: string,
  identity: Identity,
  scope: Scope,
  resources: Resources,
): Promise<Preview> {
  const { target, component, action } = scope;
  if (component.kind === 'channel' || action === 'turn_off' || action === 'turn_on')
    return inspectChannel(tx, workspace, identity, scope);
  if (target.kind === 'voice_agent' && component.kind === 'voice_agent')
    return inspectVoice(tx, workspace, identity, scope, resources);

  const follow = component.kind === 'follow_up' && target.kind === 'voice_agent';
  const single = target.kind === 'job' && ['job', 'job_action'].includes(component.kind);
  if ((component.kind === 'job_action') !== (action === 'send_again')) throw invalidScope();
  if (!follow && !single && !(target.kind === 'plan' && ['plan', 'rule'].includes(component.kind)))
    throw invalidScope();
  if (
    component.kind === 'rule'
      ? action !== 'disable'
      : follow
        ? !['pause', 'resume', 'remove_follow_up'].includes(action)
        : single
          ? !['stop', 'archive', 'delete', 'retry', 'send_again', 'close_missed_start'].includes(
              action,
            )
          : ![
              'pause',
              'resume',
              'stop',
              'archive',
              'restore_archive',
              'delete',
              'retry',
              'run_now',
            ].includes(action)
  )
    throw invalidScope();

  let planId = target.id;
  let job: JobView | undefined;
  if (single) {
    const [candidate] = await tx<
      JobView[]
    >`select * from jobs where workspace_id=${workspace} and id=${target.id}`;
    if (
      !candidate ||
      (candidate.authority.principalUserId !== identity.userId && identity.role !== 'admin')
    )
      throw notFound('automation job');
    planId = candidate.plan_id;
  }
  const triggerId = 'triggerId' in component ? component.triggerId : null;
  if (follow && component.kind === 'follow_up') {
    const [binding] = await tx<{ plan_id: string }[]>`select plan_id from job_triggers
      where workspace_id=${workspace} and id=${component.triggerId} and status<>'disabled'
        and source_kind='inbound_call' and source_spec->>'lineId'=${component.lineId}
        and source_spec->>'agentId'=${target.id}`;
    if (!binding) throw notFound('follow-up rule');
    planId = binding.plan_id;
  }

  await lockPlanRouting(tx, workspace, planId);
  if (single) {
    job = await lockJob(tx, workspace, target.id);
    if (!job) throw notFound('automation job');
  }
  const plan = await planTarget(tx, workspace, planId);
  if (!single && plan.kind === 'one_off' && plan.owner_user_id !== identity.userId)
    throw notFound('automation plan');
  const role =
    action === 'delete' ||
    (plan.kind === 'shared' &&
      ['archive', 'remove_follow_up', 'restore_archive', 'stop', 'retry'].includes(action) &&
      !single) ||
    (job && job.authority.principalUserId !== identity.userId)
      ? 'admin'
      : plan.kind === 'shared' && !single
        ? 'editor'
        : 'owner';
  if (role === 'admin' && identity.role !== 'admin')
    throw forbidden('A workspace admin must review this change.');

  const [name] = await tx<{ name: string | null }[]>`select name from job_plan_versions
    where workspace_id=${workspace} and plan_id=${planId}
    order by (id is not distinct from ${plan.active_version_id}) desc,number desc limit 1`;
  const title = name?.name ?? 'Job plan';
  const out = impact(action === 'stop' && job ? job.state : plan.status);
  const work = await jobControlWork(tx, workspace, planId, job?.id ?? null, triggerId);
  const feed = !single && (await routingWork(tx, workspace, planId, triggerId ?? undefined));
  out.live = work.live;
  out.scheduled = work.scheduled;
  out.admitted = work.admitted;
  out.held = single ? 0 : work.queued;
  out.unread = feed ? feed.unread : false;
  out.lateCalls = feed ? feed.lateCalls : 0;

  const trigger = plan.routing.triggers.find((rule) => rule.id === triggerId);
  if (triggerId && !trigger) throw notFound('current automation rule');
  const reception =
    trigger?.source.kind === 'inbound_call'
      ? await loadAgent(tx, trigger.source.agentId, true)
      : undefined;
  out.keepsAnswering = !!(
    trigger?.lineAssigned &&
    reception?.active_version_id &&
    !reception.pause_reason
  );
  if (trigger?.source.kind === 'inbound_call') {
    const [line] = await tx<{ number: string | null }[]>`select n.number from voice_agent_lines l
      left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
      where l.workspace_id=${workspace} and l.id=${trigger.source.lineId}`;
    if (line?.number) out.line = line.number;
  }
  if (follow) {
    const definition = await planDefinition(tx, workspace, plan.id);
    if (plan.routing.triggers.length !== 1 || definition?.recordAction)
      block(
        out,
        'plan_has_other_uses',
        'Other start rules or record actions use this plan. Review them before changing this follow-up.',
      );
  }
  if (action === 'archive' && plan.routing.triggers.some((r) => r.source.kind === 'inbound_call'))
    block(
      out,
      'follow_up_attached',
      'Remove the follow-up through its answering automation first.',
    );
  if (
    (action === 'pause' && plan.status !== 'active') ||
    (action === 'resume' && plan.status !== 'paused')
  )
    block(out, 'plan_state', 'This plan is no longer in the right state for this action.');
  if (action === 'restore_archive' && (plan.status !== 'archived' || !plan.active_version_id))
    block(out, 'plan_state', 'Only an archived published plan can be restored.');
  if (action === 'archive' && plan.status === 'archived')
    block(out, 'already_archived', 'This plan is already archived.');
  if (action === 'archive' && job && (plan.kind !== 'one_off' || isLiveJob(job.state)))
    block(out, 'job_cannot_archive', 'Archive an ended one-off job, or open the shared plan.');
  if (action === 'stop' && job && !isLiveJob(job.state))
    block(out, 'job_closed', 'This job has already ended.');
  let resend: Awaited<ReturnType<Jobs['unknownSend']>>;
  if (action === 'retry' && job) {
    const error = jobRetryError(job, await jobClock(tx));
    if (error) block(out, error.code, error.message);
  } else if (action === 'retry') {
    if (!(await resources.jobs.canRetryFailing(tx, workspace, planId)))
      block(out, 'job_not_failing', 'No job of this plan has an error to retry.');
  } else if (action === 'run_now') {
    if (plan.status !== 'active' || !(await resources.jobs.canRunNow(tx, workspace, planId)))
      block(out, 'job_no_schedule', 'Only an active plan with a schedule can run now.');
  } else if (action === 'close_missed_start' && job) {
    if (
      job.plan_kind !== 'one_off' ||
      (job.state_reason !== 'missed_start' && !missedStart(job, await jobClock(tx)))
    )
      block(out, 'job_start_not_missed', 'This job did not miss its start.');
  } else if (component.kind === 'job_action') {
    resend = await resources.jobs.unknownSend(tx, workspace, target.id, component.actionId);
    if (!resend || (job && !isLiveJob(job.state)))
      block(
        out,
        'job_action_not_retryable',
        'Only a send of a live job whose result is unknown can be sent again.',
      );
  }
  if (action === 'resume') {
    out.held += work.heldJobs;
    out.heldChoice = out.held > 0 || out.unread;
  }
  if (action === 'remove_follow_up' || action === 'archive') {
    out.liveChoice = out.live > 0;
    out.finishResumesLive = out.liveChoice && plan.status === 'paused';
  }
  let archived: { rules: string[] | null; status: string | null } | undefined;
  if (action === 'restore_archive' && plan.active_version_id) {
    [archived] = await tx<
      { rules: string[] | null; status: string | null }[]
    >`select undo->'rules' as rules,undo->>'beforeStatus' as status from automation_requests
      where workspace_id=${workspace} and control_plan_id=${planId}
        and control->'scope'->>'action' in ('archive','remove_follow_up')
        and control->'receipt'->>'decision'='approve' order by updated_at desc limit 1`;
    if (!archived?.rules) {
      const rules = await restorableRules(tx, workspace, planId, plan.active_version_id);
      if (rules) out.rules = rules;
    }
  }
  let purge: Awaited<ReturnType<typeof inspectJobPlanPurge>> | undefined;
  if (action === 'delete') {
    if (single && plan.kind !== 'one_off') {
      block(
        out,
        'shared_job_history',
        'A shared job belongs to its plan history and cannot be deleted on its own.',
      );
    } else {
      try {
        purge = await inspectJobPlanPurge(tx, workspace, planId);
        out.inventory = purge.contents;
      } catch (error) {
        if (!(error instanceof AppError) || error.status !== 409) throw error;
        block(out, error.code, error.message);
      }
    }
  }

  const revision = job ? requestHash([job.id, job.version_id]) : plan.revision;
  return {
    title,
    revision,
    planId,
    role,
    impact: out,
    configuration: requestHash([
      revision,
      plan.revision,
      planId,
      scope,
      reception?.pause_reason,
      purge?.digest,
      out.blockers,
      out.rules,
    ]),
    apply: async (decision, by = identity.caller) => {
      let stopped = 0;
      let state: string = out.state;
      if (action === 'stop' && job) {
        await closeJob(tx, job, 'stopped', 'person_stopped');
        stopped = 1;
        state = 'stopped';
      } else if (action === 'stop') {
        const live = await tx<
          JobView[]
        >`select * from jobs where workspace_id=${workspace} and plan_id=${planId} and state=any(${[...liveJobStates]}::text[]) order by id for update`;
        for (const item of live) await closeJob(tx, item, 'stopped', 'person_stopped');
        stopped = live.length;
      } else if (action === 'retry' && job) {
        state = (await resources.jobs.retryLockedJob(tx, workspace, job)).state;
      } else if (action === 'retry') {
        await resources.jobs.retryFailing(tx, workspace, planId);
      } else if (action === 'run_now' && plan.active_version_id) {
        await resources.jobs.runNowInTransaction(
          tx,
          asPerson(by),
          planId,
          { expectedVersionId: plan.active_version_id, input: {} },
          randomUUID(),
        );
        state = 'started';
      } else if (action === 'close_missed_start') {
        await resources.jobs.acknowledgeMissedStartInTransaction(tx, asPerson(by), target.id);
        state = 'closed';
      } else if (resend) {
        await resources.jobs.authorizeActionRetryInTransaction(
          tx,
          asPerson(by),
          target.id,
          resend.id,
          { acknowledgeUnknown: true, expectedRequestHash: resend.request_hash },
          randomUUID(),
        );
        state = 'sending';
      } else if (action === 'pause' || action === 'resume') {
        if (decision.held === 'discard')
          stopped = await discardPausedAutomationWork(tx, resources.jobs, workspace, planId);
        const status = action === 'pause' ? 'paused' : 'active';
        await setPlanPause(
          tx,
          workspace,
          { ...plan, status: plan.status as 'active' | 'paused' },
          status,
        );
        state = status;
      } else if (action === 'disable' && triggerId) {
        await resources.jobs.disableRule(tx, workspace, planId, triggerId);
        state = 'disabled';
      } else if (action === 'archive' || action === 'remove_follow_up') {
        stopped = await retireAutomationPlan(
          tx,
          resources.jobs,
          workspace,
          planId,
          decision.live === 'stop',
        );
        state = action === 'archive' ? 'archived' : 'removed';
      } else if (action === 'restore_archive' && plan.active_version_id) {
        if (!identity.caller) throw forbidden('A workspace member must restore this automation.');
        const status = archived?.status === 'paused' ? 'paused' : 'active';
        await resources.jobs.restoreArchivedAutomation(
          tx,
          identity.caller,
          planId,
          plan.active_version_id,
          archived?.rules ?? decision.rules ?? [],
          status,
        );
        state = status;
      } else if (purge) {
        await scrubDeletedPlan(tx, workspace, planId);
        await purge.remove();
        state = 'deleted';
      }
      return { state, stopped };
    },
  };
}

/**
 * One channel of an automation, on or off. A turned-off channel starts and
 * answers nothing; the automation goes on in its other channels.
 */
async function inspectChannel(
  tx: Tx,
  workspace: string,
  identity: Identity,
  { target, component, action }: Scope,
): Promise<Preview> {
  if (component.kind !== 'channel' || (action !== 'turn_off' && action !== 'turn_on'))
    throw invalidScope();
  if (target.kind !== 'voice_agent' && target.kind !== 'plan') throw invalidScope();
  if (identity.role === 'viewer') throw forbidden('An Editor or Admin must make this change.');
  const { channel } = component;
  const voice =
    target.kind === 'voice_agent'
      ? await voiceAutomationImpact(tx, workspace, target.id)
      : undefined;
  if (!voice) await lockPlanRouting(tx, workspace, target.id);
  const plan = voice ? undefined : await planTarget(tx, workspace, target.id);
  if (plan?.kind === 'one_off') throw notFound('automation plan');
  if (plan?.agent_id)
    throw new AppError(
      422,
      'invalid_automation_scope',
      `This plan belongs to an agent. Change the channel on voice_agent ${plan.agent_id}.`,
    );
  const off = (voice ?? plan)?.channels_off ?? [];
  const archived = voice ? voice.pause_reason === 'archived' : plan?.status === 'archived';
  const out = impact(off.includes(channel) ? 'off' : 'on');
  const [views = []] = await automationChannels(tx, workspace, [
    voice
      ? {
          agentId: target.id,
          planId: (await agentPlan(tx, workspace, target.id))?.id ?? null,
        }
      : { agentId: null, planId: target.id },
  ]);
  if (archived) block(out, 'already_archived', 'This automation is archived.');
  else if (action === 'turn_off' && !views.some(({ kind }) => kind === channel))
    block(out, 'channel_unused', `This automation does not use ${channel}.`);
  else if (off.includes(channel) === (action === 'turn_off'))
    block(out, 'channel_state', `This channel is already ${out.state}.`);
  const [name] = voice
    ? [voice]
    : await tx<{ name: string }[]>`select name from job_plan_versions
        where workspace_id=${workspace} and id=${plan?.active_version_id ?? null}`;
  const revision = (voice ?? plan)?.revision ?? '';
  return {
    title: name?.name ?? 'Job plan',
    revision,
    ...(plan && { planId: plan.id }),
    role: 'editor',
    impact: out,
    configuration: requestHash([revision, target, component, action, out.blockers]),
    apply: async () => {
      const next =
        action === 'turn_off' ? [...off, channel] : off.filter((kind) => kind !== channel);
      await setChannelsOff(tx, workspace, target, next);
      return { state: action === 'turn_off' ? 'off' : 'on', stopped: 0 };
    },
  };
}

/** Each channel can be turned off while it is on, and back on. */
export const channelControls = (
  { channels }: Pick<AutomationOverview, 'channels'>,
  expectedRevision: string,
): AutomationControlOption[] =>
  channels.map(({ kind, on }) => ({
    action: on ? 'turn_off' : 'turn_on',
    component: { kind: 'channel', channel: kind },
    expectedRevision,
  }));

export async function setChannelsOff(
  tx: Tx,
  workspace: string,
  { kind, id }: Pick<AutomationRef, 'kind' | 'id'>,
  channels: AutomationChannel[],
) {
  await tx`update ${kind === 'voice_agent' ? tx`voice_agents` : tx`job_plans`}
    set channels_off=${channels}::text[],updated_at=clock_timestamp()
    where workspace_id=${workspace} and id=${id} and channels_off<>${channels}::text[]`;
}

async function inspectVoice(
  tx: Tx,
  workspace: string,
  identity: Identity,
  scope: Scope,
  { voice: service, jobs }: Resources,
): Promise<Preview> {
  const {
    action,
    target: { id },
  } = scope;
  const role = action === 'pause' || action === 'resume' ? 'editor' : 'admin';
  if (role === 'admin' && identity.role !== 'admin')
    throw forbidden('A workspace admin must review this Voice change.');
  if (!['pause', 'resume', 'archive', 'delete'].includes(action)) throw invalidScope();
  // The agent's own plan follows it: the same action applies to both.
  const plans = await tx<{ id: string; status: string }[]>`select id,status from job_plans
    where workspace_id=${workspace} and agent_id=${id} order by id`;
  const own = plans.find(({ status }) => status !== 'archived');
  if (own) await lockPlanRouting(tx, workspace, own.id);
  let admitted = 0;
  const usage = await voiceControlImpact(tx, workspace, id, identity.userId);
  const { voice, references } = usage;
  const state = voice.pause_reason ?? (voice.active_version_id ? 'active' : 'draft');
  const out = impact(state);
  if (usage.hiddenImpact || (action === 'delete' && usage.hiddenHistory))
    block(
      out,
      'other_automation_dependency',
      'Another automation uses this Voice. Review its dependencies with the owner.',
    );
  out.live = references.active;
  out.admitted = references.unsettled;
  out.lines = voice.lines.length;
  if (voice.lines.some((line) => line.slug)) out.channels.push('web');
  if (
    voice.lines.some(
      (line) => line.number && (line.provider === 'twilio' || line.provider === 'imported'),
    )
  )
    out.channels.push('phone');
  if (references.whatsapp && service.options.text) out.channels.push('text');
  if (usage.dependent && !usage.hiddenImpact) out.channels.push('outbound');
  // Resuming turns on whatever is paused: the agent, its own plan, or both.
  const resumable =
    state === 'admin' ||
    (state === 'active' && own?.status === 'paused' && !!voice.active_version_id);
  if ((action === 'pause' && state !== 'active') || (action === 'resume' && !resumable))
    block(out, 'voice_state', 'This Voice is no longer in the right state for this action.');
  if (action === 'archive' || action === 'delete') {
    if (out.lines)
      block(
        out,
        'voice_lines_attached',
        'Detach phone numbers and web links before retiring this Voice.',
      );
    if (
      voice.bindings.some(({ planId }) => planId !== own?.id) ||
      (usage.dependent && !usage.hiddenImpact)
    )
      block(out, 'voice_used', 'Retire the rules and Jobs using this Voice first.');
    if (out.live || out.admitted)
      block(out, 'voice_in_flight', 'Wait until conversations and admitted actions finish.');
  }
  if (action === 'archive') {
    // Its assignments end with it, also those a plan archived earlier left to finish.
    for (const { id: plan } of plans) {
      const work = await jobControlWork(tx, workspace, plan, null, null);
      out.live += work.live;
      out.scheduled += work.scheduled;
      out.held += work.queued;
      admitted += work.admitted;
    }
    if (admitted)
      block(
        out,
        'voice_in_flight',
        'Wait until the actions already sent by its assignments finish.',
      );
  }
  if (action === 'archive' && state === 'archived')
    block(out, 'already_archived', 'This Voice is already archived.');
  if (action === 'delete') {
    if (references.conversations || (usage.hasPlanHistory && !usage.hiddenHistory))
      block(
        out,
        'voice_history_retained',
        'Retained history references this Voice. Archive it to keep that history.',
      );
    out.inventory = usage.inventory;
  }
  return {
    title: voice.name,
    revision: voice.revision,
    role,
    impact: out,
    configuration: requestHash([
      scope,
      usage.revision,
      own && [own.id, own.status],
      action === 'delete' && usage.inventoryDigest,
      out.blockers,
    ]),
    apply: async () => {
      if (action === 'pause' || action === 'resume') {
        await service.setPause(tx, workspace, id, action === 'pause');
        return { state: action === 'pause' ? 'paused' : 'active', stopped: 0 };
      }
      if (action === 'archive') {
        let stopped = 0;
        for (const plan of plans)
          stopped += await retireAutomationPlan(tx, jobs, workspace, plan.id, true);
        await tx`update voice_agents set active_version_id=null,pause_reason='archived',updated_at=clock_timestamp()
          where workspace_id=${workspace} and id=${id}`;
        await tx`update voice_agent_proposals set withdrawn_at=clock_timestamp()
          where workspace_id=${workspace} and agent_id=${id} and withdrawn_at is null and published_version_id is null`;
        return { state: 'archived', stopped };
      }
      await scrubDeletedVoice(tx, workspace, id, references.drafts);
      await tx`delete from voice_agents where workspace_id=${workspace} and id=${id}`;
      return { state: 'deleted', stopped: 0 };
    },
  };
}

// Keep request identifiers and idempotency digests. Remove private intent and
// any cached response that could return deleted content after a replay.
async function scrubRequests(tx: Tx, workspace: string, requestIds: string[]) {
  if (!requestIds.length) return;
  // Deleting either half of an undecided joint setup also closes its other
  // candidate before redacting the request that guards joint publication.
  await tx`update voice_agent_proposals p set withdrawn_at=coalesce(p.withdrawn_at,clock_timestamp())
    from automation_requests a where a.workspace_id=${workspace} and a.id=any(${requestIds}::uuid[])
      and a.job_setup->>'combined'='true' and p.workspace_id=a.workspace_id
      and p.id::text=a.voice_receipt->>'revision' and p.published_version_id is null`;
  await tx`update job_plan_versions v set withdrawn_at=coalesce(v.withdrawn_at,clock_timestamp())
    from automation_requests a join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
    where a.workspace_id=${workspace} and a.id=any(${requestIds}::uuid[])
      and a.job_setup->>'combined'='true' and v.workspace_id=d.workspace_id
      and v.id=d.version_id and v.approved_at is null`;
  await tx`update automation_requests set title='Deleted automation', job_setup=null,voice_draft_id=null,
    voice_receipt=null,job_draft_id=null,bulk_review_id=null,control=null,note=null,undo=null,chat_id=null,
    parts=null,progress='{}',advance_at=null,cancelled_at=clock_timestamp()
    where workspace_id=${workspace} and id=any(${requestIds}::uuid[])`;
  await tx`update automation_request_steps s set result=case when s.operation='preview'
    then jsonb_build_object('component',s.result->'component','state','unavailable','explanation','This automation was deleted.')
    else jsonb_build_object(
    'requestId',s.request_id,'revision',s.revision,'ownerId',s.owner_id,'title','Deleted automation',
    'intent',a.intent,'statusPath','/app/w/'||w.slug||'/automations/decide/'||s.request_id,
    'target',a.target,'next','This automation was deleted.','jobSetup',null,'complete',true,
    'steps','[]'::jsonb,'decisions','[]'::jsonb,'receipts','[]'::jsonb,'preview',null) end
    from automation_requests a join workspaces w on w.id=a.workspace_id
    where s.workspace_id=${workspace} and a.workspace_id=s.workspace_id and a.id=s.request_id
      and s.request_id=any(${requestIds}::uuid[]) and s.operation<>'change_decision'`;
}

async function scrubDeletedPlan(tx: Tx, workspace: string, plan: string) {
  const rows = await tx<{ id: string }[]>`select id from automation_requests a
    where a.workspace_id=${workspace} and (a.control_plan_id=${plan}
      or a.target=jsonb_build_object('kind','plan','id',${plan}::uuid)
      or a.job_draft_id in (select d.id from job_drafts d where d.workspace_id=${workspace} and d.plan_id=${plan})
      or a.bulk_review_id in (select b.id from job_bulk_reviews b where b.workspace_id=${workspace} and b.plan_id=${plan})
      or (a.target->>'kind'='job' and a.target->>'id' in
        (select id::text from jobs where workspace_id=${workspace} and plan_id=${plan})))`;
  await scrubRequests(
    tx,
    workspace,
    rows.map(({ id }) => id),
  );
}

async function scrubDeletedVoice(tx: Tx, workspace: string, voice: string, drafts: string[]) {
  const rows = await tx<{ id: string }[]>`select id from automation_requests
    where workspace_id=${workspace} and (target=jsonb_build_object('kind','voice_agent','id',${voice}::uuid)
      or voice_receipt->>'savedId'=${voice}
      or voice_draft_id=any(${drafts}::uuid[]))`;
  await scrubRequests(
    tx,
    workspace,
    rows.map(({ id }) => id),
  );
  await tx`delete from feature_build_drafts where workspace_id=${workspace} and id=any(${drafts}::uuid[])`;
}
