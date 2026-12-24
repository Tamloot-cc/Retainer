import type {
  Actor,
  AutomationChannel,
  AutomationPreviewResult,
  AutomationRef,
  AutomationStatus,
  automationJobSetup,
  automationPrepareInput,
} from '@retainer/shared';
import type { z } from 'zod';
import { type BuildReceipt, buildPreviewLink } from '../builds/service.js';
import type { Caller } from '../caller.js';
import { headline, partsLeft, type SetupPart, type SetupProgress } from '../db/automation-parts.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { liveJobMember } from '../job-runtime/authority.js';
import { inboundSource } from '../job-runtime/inbound-calls.js';
import type { JobVersion } from '../job-runtime/types.js';
import { loadBulkReview } from '../jobs/bulk-reviews.js';
import {
  draftCanActivate,
  findJobDraft,
  jobDraftReference,
  jobDraftState,
  routingReviewStale,
} from '../jobs/drafts.js';
import type { planUndo } from '../jobs/plan-target.js';
import { readJobPreview } from '../jobs/previews.js';
import { setupMatches, setupSources } from '../reads/automations.js';
import { member } from '../reads/jobs.js';
import { getSchema } from '../schema/compiled.js';
import type { TrustConnection } from '../trust.js';
import { voiceAutomationImpact } from '../voice-agents/automation-impact.js';
import type { SavedControl } from './controls.js';

type VoiceCandidate = Extract<
  Extract<z.output<typeof automationPrepareInput>, { intent: 'create' }>['candidate'],
  { kind: 'voice_agent' }
>;
/** What a voice agent's request adds once the agent is live. */
export type RequestParts = {
  /** `answeredBy` is who answered the named number when it was asked for. */
  phone?: NonNullable<VoiceCandidate['phone']> & { answeredBy?: string | null };
  outbound?: NonNullable<VoiceCandidate['outbound']>;
  /** The `outbound` plan is the agent's own work, and need not place calls. */
  owned?: true;
};

type VoiceImpact = Awaited<ReturnType<typeof voiceAutomationImpact>>;
/** What undo restores, and the revision that must still be current when it runs. */
export const voiceUndo = (voiceId: string, before: VoiceImpact, after: VoiceImpact) => ({
  voiceId,
  beforeVersion: before.active_version_id,
  afterVersion: after.active_version_id,
  beforeStatus: before.pause_reason ?? 'active',
  channelsOff: before.channels_off,
  expectedRevision: after.revision,
});

export type VoiceUndo = Omit<ReturnType<typeof voiceUndo>, 'channelsOff'> & {
  /** The channels that were off before. A change made before they could be has none. */
  channelsOff?: AutomationChannel[];
  /** A number this request moved: undo gives it back to who answered it before. */
  number?: { id: string; number: string; from: { agentId: string; name: string } | null };
  /** The agent's own plan, changed with it: undo brings both back. */
  work?: ReturnType<typeof planUndo>;
};

export type RequestRow = {
  id: string;
  owner_id: string;
  origin?: Actor;
  title: string;
  intent: string;
  revision: string;
  target: AutomationRef | null;
  expected_revision: string | null;
  job_setup: z.infer<typeof automationJobSetup> | null;
  voice_draft_id: string | null;
  voice_receipt: BuildReceipt | null;
  job_draft_id: string | null;
  bulk_review_id: string | null;
  cancelled_at: Date | null;
  control?: SavedControl | null;
  note?: string | null;
  chat_id?: string | null;
  unattended_window_id?: string | null;
  journey?: boolean;
  undo?:
    | VoiceUndo
    | {
        planId: string;
        beforeVersion: string | null;
        afterVersion: string | null;
        beforeStatus: string;
        beforeFailureStreak?: number;
        channelsOff?: AutomationChannel[];
        expectedRevision: string;
        rules?: string[];
        jobs?: string[];
        /** The voice agent the same request turned on, undone with the plan. */
        voice?: VoiceUndo;
      }
    | null;
  undone_at?: Date | null;
  connection?: TrustConnection | null;
  parts?: RequestParts | null;
  decision?: { revision: string; actor: Actor } | null;
  progress: SetupProgress;
  advance_at?: Date | null;
  control_plan_id?: string | null;
};

/** The voice agent's undo, alone or beside the plan's. */
export const savedVoiceUndo = ({ undo }: RequestRow) =>
  undo && 'voiceId' in undo ? undo : undo?.voice;

/**
 * What a new revision has to do. A part that is live stays so, unless the
 * revision replaces it: an Admin's later choice of number is not taken back.
 */
export function openParts(row: RequestRow, previousDraft: string | null): SetupProgress {
  const part = (exists: unknown, live: boolean) =>
    exists ? { state: live ? ('live' as const) : ('open' as const) } : undefined;
  const was = (kind: SetupPart) => row.progress[kind]?.state === 'live';
  const parts = {
    voice: part(row.voice_draft_id, was('voice') || row.voice_receipt?.action === 'publish'),
    phone: part(row.parts?.phone || row.job_setup?.combined, was('phone')),
    plan: part(
      row.job_draft_id || row.parts?.outbound || row.job_setup,
      was('plan') && row.job_draft_id === previousDraft,
    ),
  };
  return Object.fromEntries(Object.entries(parts).filter(([, state]) => state));
}

export async function loadRequest(tx: Tx, workspaceId: string, ownerId: string, id: string) {
  const [row] = await tx<RequestRow[]>`
    select * from automation_requests where workspace_id=${workspaceId} and owner_id=${ownerId} and id=${id} and journey`;
  if (!row) throw notFound('automation request');
  return row;
}

export async function voiceStep(tx: Tx, workspaceId: string, row: RequestRow) {
  const [step] = await tx<
    {
      expired: boolean;
      expected_impact: string | null;
      receipt: BuildReceipt | null;
      proposal_id: string | null;
      proposal_current: boolean;
      withdrawn_at: Date | null;
      active_version_id: string | null;
      published_version_id: string | null;
      published_by: Actor | null;
      published_at: Date | null;
      pause_reason: string | null;
    }[]
  >`
    select coalesce(d.expires_at<=clock_timestamp(),true) as expired,
      coalesce(r.voice_receipt,d.receipt) as receipt,p.id as proposal_id,p.expected_impact,
      p.base_version_id is not distinct from a.active_version_id as proposal_current,p.withdrawn_at,
      a.active_version_id,p.published_version_id,v.published_by,v.created_at as published_at,a.pause_reason
    from automation_requests r left join feature_build_drafts d
      on d.workspace_id=r.workspace_id and d.id=r.voice_draft_id
    left join voice_agent_proposals p on p.workspace_id=r.workspace_id and p.id::text=coalesce(r.voice_receipt,d.receipt)->>'revision'
    left join voice_agents a on a.workspace_id=p.workspace_id and a.id=p.agent_id
    left join voice_agent_versions v on v.workspace_id=p.workspace_id and v.id=p.published_version_id
    where r.workspace_id=${workspaceId} and r.id=${row.id} and r.voice_draft_id is not null`;
  return step;
}

export async function requestStatus(
  tx: Tx,
  workspaceId: string,
  row: RequestRow,
  publicOrigin?: string,
): Promise<AutomationStatus> {
  const [workspace] = await tx<
    { slug: string }[]
  >`select slug from workspaces where id=${workspaceId}`;
  if (!workspace) throw notFound('workspace');
  const base = `/app/w/${encodeURIComponent(workspace.slug)}`;
  const steps: AutomationStatus['steps'] = [];
  const decisions: AutomationStatus['decisions'] = [];
  const receipts: AutomationStatus['receipts'] = [];
  let target = row.target;
  const closed = !!row.cancelled_at || !!row.undone_at;
  const parts = closed ? {} : row.progress;
  const open = (part: SetupPart) => parts[part]?.state === 'open';
  let next: string | undefined;
  let startOpen = false;
  let voiceWaiting: { userId: string; name: string } | undefined;
  const requireStep = (message: string) => {
    next ??= message;
  };
  const decide = (
    kind: AutomationStatus['decisions'][number]['kind'],
    role: AutomationStatus['decisions'][number]['role'],
    path: string,
  ) => {
    // Only an open part asks its person; Retainer moves the others, or they wait for someone.
    const part = kind === 'propose_voice' || kind === 'publish_voice' ? 'voice' : 'plan';
    if (parts[part] && !open(part)) return;
    if (kind !== 'start' || row.job_draft_id) path = `${base}/automations/decide/${row.id}`;
    decisions.push({
      kind,
      role,
      path,
      ...(publicOrigin && { url: new URL(path, publicOrigin).href }),
    });
  };
  const receipt = (
    kind: AutomationStatus['receipts'][number]['kind'],
    id: string,
    actor: Actor | null,
    at: Date | string | null,
  ) => {
    receipts.push({ kind, id, actor, at: at instanceof Date ? at.toISOString() : at });
  };

  if (row.voice_draft_id) {
    const draftId = row.voice_draft_id;
    const voice = await voiceStep(tx, workspaceId, row);
    let state: AutomationStatus['steps'][number]['state'] = 'unavailable';
    const ref = voice?.receipt && {
      kind: 'voice_agent' as const,
      id: voice.receipt.savedId,
    };
    if (ref && !target) target = ref;
    const kept = voice?.receipt;
    if (kept) receipt('propose_voice', kept.revision, kept.reviewer, kept.keptAt);
    if (voice?.published_version_id)
      receipt('publish_voice', voice.published_version_id, voice.published_by, voice.published_at);
    const changedImpact = !!(
      voice?.expected_impact &&
      kept &&
      !voice.published_version_id &&
      voice.proposal_id &&
      !voice.withdrawn_at &&
      voice.expected_impact !==
        (await voiceAutomationImpact(tx, workspaceId, kept.savedId)).revision
    );
    if (voice?.published_version_id && voice.published_version_id === voice.active_version_id) {
      state = voice.pause_reason ? 'paused' : 'active';
    } else if (row.cancelled_at) {
      state = 'cancelled';
    } else if (!voice) {
      requireStep('The Voice draft is unavailable. Explicitly replace it.');
    } else if (voice.published_version_id) {
      state = 'superseded';
      if (row.job_setup && !row.job_draft_id)
        requireStep(
          'The reviewed Voice changed before the Job was prepared. Read the current Voice before starting a fresh review.',
        );
    } else if (
      kept &&
      (!voice.proposal_current || !voice.proposal_id || voice.withdrawn_at || changedImpact)
    ) {
      state = 'superseded';
      requireStep(
        'The reviewed Voice or its uses changed. Read the current Voice and prepare a fresh review.',
      );
    } else if (kept && ref) {
      state = 'waiting_for_publication';
      const [pending] = await tx<
        { owner_id: string }[]
      >`select owner_id from voice_agent_proposals p cross join lateral jsonb_array_elements(p.definition->'actions') action cross join lateral (select action->>'accountOwner' as owner_id where action ? 'accountOwner' union select member->>'member' from jsonb_array_elements(coalesce(action->'members','[]'::jsonb)) member where member->>'calendar'='true') owners where p.workspace_id=${workspaceId} and p.id=${kept.revision} and p.access_requested_by is not null and not (p.account_decisions ? owner_id) limit 1`;
      if (pending) {
        const owner = await liveJobMember(tx, workspaceId, pending.owner_id);
        if (owner) voiceWaiting = { userId: pending.owner_id, name: owner.user_name };
      }
      requireStep(
        voiceWaiting
          ? `Waiting for ${voiceWaiting.name} to decide.`
          : 'Review and publish the Voice draft or decide the outstanding access request.',
      );
      decide('publish_voice', 'editor', `${base}/voice-agents/${ref.id}?proposal=${kept.revision}`);
    } else if (voice.expired) {
      state = 'expired';
      requireStep('The Voice review expired. Explicitly replace it.');
    } else {
      state = 'waiting_for_review';
      requireStep('Review the Voice draft.');
      decide(
        'propose_voice',
        'owner',
        buildPreviewLink(workspaceId, draftId, publicOrigin, false).previewPath,
      );
    }
    steps.push({
      kind: 'voice_agent',
      state,
      draftId,
      ...(ref && { ref }),
      ...(voice?.published_version_id && { revisionId: voice.published_version_id }),
      ...(voice?.proposal_id && { proposalId: voice.proposal_id }),
    });

    if (
      !row.job_draft_id &&
      row.job_setup &&
      !row.cancelled_at &&
      (state === 'active' || state === 'paused')
    ) {
      const [line] =
        row.job_setup.direction === 'inbound'
          ? await tx`select 1 from voice_agent_lines l join customer_numbers n
            on n.workspace_id=l.workspace_id and n.id=l.number_id
            where l.workspace_id=${workspaceId} and l.agent_id=${ref?.id ?? null}
              and l.detached_at is null and n.unassigned_at is null and n.provider='twilio' limit 1`
          : await tx`select 1 from customer_numbers where workspace_id=${workspaceId}
            and provider='twilio' and unassigned_at is null limit 1`;
      steps.push({ kind: 'job', state: line ? 'ready_to_prepare' : 'waiting_for_line' });
      requireStep(
        line
          ? 'Refresh capabilities and prepare the saved Job step.'
          : 'An operator must make a telephone number available before the Job step.',
      );
    }
  }

  if (row.parts?.outbound && !row.job_draft_id && !row.cancelled_at) {
    steps.push({ kind: 'job', state: 'ready_to_prepare' });
    requireStep('Retainer prepares the plan once the voice agent is live.');
  }

  const draft = row.job_draft_id
    ? await findJobDraft(tx, workspaceId, { id: row.job_draft_id })
    : undefined;
  if (row.job_draft_id) {
    if (!draft) {
      steps.push({ kind: 'job', state: 'unavailable', draftId: row.job_draft_id });
      if (!row.cancelled_at) requireStep('The Job draft is unavailable.');
    } else {
      const [version] = await tx<
        {
          approved_at: Date | null;
          approved_by: Actor | null;
          consented_at: Date | null;
          consented_by: string | null;
          consent_withdrawn_at: Date | null;
          active_version_id: string | null;
          status: string;
          started_by: Actor | null;
          started_at: Date | null;
          job_state: string | null;
          named: boolean;
        }[]
      >`
        select v.approved_at,v.approved_by,v.consented_at,v.consented_by,v.consent_withdrawn_at,
          p.active_version_id,p.status,j.started_by,j.started_at,j.state as job_state,
          v.grant_ceiling ? 'triggerMember' as named
        from job_plan_versions v join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
        left join jobs j on j.workspace_id=v.workspace_id and j.id=${draft.started_job_id}
        where v.workspace_id=${workspaceId} and v.id=${draft.version_id}`;
      if (!version) throw new Error('job draft version query returned no row');
      const live = version.active_version_id === draft.version_id;
      const ref: AutomationRef = draft.started_job_id
        ? { kind: 'job', id: draft.started_job_id }
        : { kind: 'plan', id: draft.plan_id };
      if (!target || (target.id === draft.plan_id && draft.started_job_id)) target = ref;
      const triggerIds = Object.values(draft.applied_triggers);
      const rules = await tx<
        {
          id: string;
          status: string;
          blocker: string | null;
          created_at: Date;
          created_by: Actor;
        }[]
      >`select id,status,blocked_code as blocker,created_at,created_by from job_triggers
        where workspace_id=${workspaceId} and plan_id=${draft.plan_id}
          and (status<>'disabled' or id=any(${triggerIds}::uuid[])) order by created_at,id`;
      if (version.consented_by)
        receipt(
          'consent',
          draft.version_id,
          {
            type: 'user',
            id: version.consented_by,
          },
          version.consented_at,
        );
      if (version.approved_at)
        receipt('approve', draft.version_id, version.approved_by, version.approved_at);
      for (const rule of rules)
        if (triggerIds.includes(rule.id))
          receipt('enable', rule.id, rule.created_by, rule.created_at);
      if (draft.started_job_id)
        receipt('start', draft.started_job_id, version.started_by, version.started_at);
      const domainState = jobDraftState(draft);
      const review = jobDraftReference(draft, publicOrigin);
      const staleRouting = await routingReviewStale(
        tx,
        workspaceId,
        draft,
        version.active_version_id,
      );
      let state: AutomationStatus['steps'][number]['state'] = 'approved';
      if (domainState === 'started') {
        state =
          version.job_state === 'expired'
            ? 'expired'
            : version.job_state === 'done' || version.job_state === 'stopped'
              ? 'finished'
              : draft.start_at && draft.start_at.getTime() > Date.now()
                ? 'scheduled'
                : 'active';
      } else if (row.cancelled_at) {
        state = !live ? 'cancelled' : version.status === 'paused' ? 'paused' : 'active';
      } else if (domainState === 'superseded' || domainState === 'withdrawn') {
        state = domainState;
        requireStep('The Job draft closed. Read the current setup before replacing it.');
      } else if (
        staleRouting &&
        (domainState === 'pending' ||
          draft.proposed_triggers.some((_, index) => !draft.applied_triggers[index]))
      ) {
        state = 'superseded';
        requireStep(
          'The routing, schema or Voice changed. Read the current automation and prepare a fresh edit.',
        );
      } else if (domainState === 'approved') {
        const allApplied = draft.proposed_triggers.every(
          (_, index) => !!draft.applied_triggers[index],
        );
        if (!allApplied && draftCanActivate(draft, version.active_version_id)) {
          state = 'needs_activation';
          requireStep('Review the start rules and publish.');
          decide('enable', 'editor', review.reviewPath);
        } else if (!live) {
          state = 'superseded';
          if (!allApplied)
            requireStep('The active plan changed before activation. Prepare a fresh edit.');
        } else if (version.status === 'paused') {
          state = 'paused';
        } else if (rules.some((rule) => rule.status === 'blocked')) {
          state = 'blocked';
        } else if (rules.some((rule) => rule.status === 'enabled')) {
          state = 'enabled';
        } else if (triggerIds.length) {
          state = 'removed';
        }
      } else if (draft.base_version_id !== version.active_version_id && !draft.start_request_id) {
        state = 'superseded';
        requireStep('The active plan changed. Prepare a fresh edit from its detail.');
      } else if (review.validation.status !== 'valid') {
        state = review.validation.status === 'pending' ? 'checking' : 'invalid';
        requireStep(
          state === 'checking'
            ? 'Wait for Jobs to check the draft.'
            : 'Fix the Job validation issues.',
        );
      } else if (draft.start_request_id) {
        const [focus] = draft.focus_record_id
          ? await tx<{ object_type_id: string }[]>`select object_type_id from records
            where workspace_id=${workspaceId} and id=${draft.focus_record_id}
              and deleted_at is null and merged_into_id is null and private_to_user is null`
          : [];
        if (
          draft.focus_record_id &&
          (!focus ||
            !(await getSchema(tx, workspaceId)).visibleObjectIds.includes(focus.object_type_id))
        ) {
          state = 'unavailable';
          requireStep('The focus record is unavailable. Prepare a fresh one-off.');
        } else {
          state = 'needs_start';
          requireStep('The owner must review the exact Start.');
          decide('start', 'owner', review.reviewPath);
        }
      } else {
        const [candidate] =
          version.named && !version.consented_by
            ? await tx<
                JobVersion[]
              >`select * from job_plan_versions where workspace_id=${workspaceId} and id=${draft.version_id}`
            : [];
        const member = candidate?.grant_ceiling.triggerMember?.userId;
        const requested = candidate?.consent_requested_by && !candidate.consent_declined_at;
        if (member && requested && candidate) {
          state = 'needs_consent';
          requireStep('Waiting for the account owner to decide.');
          decide('consent', 'member', review.reviewPath);
        }
        if (state !== 'needs_consent') {
          state = 'needs_approval';
          requireStep(
            candidate?.consent_declined_at
              ? 'The account owner declined access.'
              : 'Review the Job draft.',
          );
          decide('approve', 'editor', review.reviewPath);
        }
      }
      steps.push({
        kind: 'job',
        state,
        ref,
        draftId: draft.id,
        revisionId: draft.version_id,
        triggers: rules.map(({ id, status, blocker }) => ({ id, status, blocker })),
        ...(review.validation.problems && { problems: review.validation.problems }),
      });
    }
  }

  if (row.bulk_review_id && target?.kind === 'plan') {
    try {
      const review = await loadBulkReview(
        tx,
        workspaceId,
        row.owner_id,
        target.id,
        row.bulk_review_id,
      );
      let state: AutomationStatus['steps'][number]['state'] = 'needs_start';
      if (review.receipt) {
        state = 'active';
        const ids = review.receipt.items.map(({ jobId }) => jobId);
        const jobs = await tx<{ id: string; started_by: Actor; started_at: Date }[]>`
          select id,started_by,started_at from jobs
          where workspace_id=${workspaceId} and id=any(${ids}::uuid[])`;
        const started = new Map(jobs.map((job) => [job.id, job]));
        for (const id of ids) {
          const job = started.get(id);
          receipt('start', id, job?.started_by ?? null, job?.started_at ?? null);
        }
      } else if (row.cancelled_at) {
        state = 'cancelled';
      } else if (review.status === 'expired') {
        state = 'expired';
        startOpen = true;
        requireStep('The Start review expired. Prepare a fresh review.');
      } else {
        startOpen = true;
        decide('start', 'owner', review.path);
        requireStep('Review the exact records and confirm Start.');
      }
      steps.push({ kind: 'job', ref: target, revisionId: review.versionId, state });
    } catch (error) {
      if (!(error instanceof AppError) || error.status !== 404) throw error;
      steps.push({ kind: 'job', ref: target, state: 'unavailable' });
      startOpen = true;
      requireStep('The Start review is unavailable.');
    }
  }

  const [previous] = await tx<{ result: AutomationPreviewResult }[]>`select result
    from automation_request_steps where workspace_id=${workspaceId} and request_id=${row.id} and owner_id=${row.owner_id}
      and revision=${row.revision} and operation='preview' order by created_at desc,id desc limit 1`;
  const preview = previous?.result ?? null;
  if (preview?.previewIds && draft) {
    preview.reports = await Promise.all(
      preview.previewIds.map((id) =>
        readJobPreview(tx, workspaceId, row.owner_id, draft.plan_id, draft.version_id, id),
      ),
    );
    if (
      preview.reports.every((report) => report.status !== 'queued' && report.status !== 'running')
    )
      preview.state = 'available';
  }
  if (preview?.previewId && draft) {
    preview.report = await readJobPreview(
      tx,
      workspaceId,
      row.owner_id,
      draft.plan_id,
      draft.version_id,
      preview.previewId,
    );
    if (preview.report.status !== 'queued' && preview.report.status !== 'running')
      preview.state = 'available';
  }
  // Once the voice agent is live, what is left of a combined setup is decided on its own.
  const combined = !!row.job_setup?.combined && parts.voice?.state !== 'live';
  const voice = steps.find(({ kind }) => kind === 'voice_agent');
  const job = steps.find(({ kind }) => kind === 'job');
  let jointReady = false;
  const left = partsLeft(parts);
  const progress = headline(parts);
  const complete = closed || (!left.length && !startOpen);
  if (combined && !row.cancelled_at && voice?.state === 'waiting_for_publication' && draft && job) {
    const [removed] = await tx`select 1 from voice_agent_lines where workspace_id=${workspaceId}
      and id=${inboundSource(draft.proposed_triggers)?.lineId ?? null} and detached_at is not null`;
    if (removed && job.state === 'needs_approval') job.state = 'unavailable';
    jointReady = job.state === 'needs_approval';
    if (removed)
      next = 'The reserved number was removed. Decline this setup and prepare both parts again.';
    else if (job.state === 'checking') next = 'Wait for Jobs to check the after-call plan.';
    else if (jointReady) next = 'Turn on the phone agent and its checked after-call plan together.';
    else next = 'Fix or prepare the after-call plan again before deciding both parts.';
  }
  // One decision for a complete, checked setup, even if one component is stale.
  if (combined) {
    decisions.length = 0;
    if (jointReady && !progress) decide('approve', 'owner', '');
  }
  if (progress) {
    if (progress.state === 'working')
      next = 'Retainer is checking this and turns it on by itself. Nobody has to decide.';
    else if (progress.state === 'stopped') next = progress.problem.message;
    else if (progress.message) next = progress.message;
  }
  const publication =
    draft && steps.some(({ state }) => state === 'needs_approval' || state === 'needs_consent');
  const decisionPath = `${base}/automations/decide/${row.id}`;
  const [definition] = draft
    ? await tx<
        {
          description: string | null;
          goal: string;
          limits: JobVersion['limits'];
          pending_owner: string | null;
        }[]
      >`select description,goal,limits,
          case when consent_requested_by is not null and consented_by is null and consent_declined_at is null
            then grant_ceiling->'triggerMember'->>'userId' end as pending_owner
        from job_plan_versions where workspace_id=${workspaceId} and id=${draft.version_id}`
    : [];
  const summary = definition
    ? `${combined ? `${row.title} answers calls. After a call: ` : ''}${definition.description ?? definition.goal} · Up to ${definition.limits.maxSends} sends and ${definition.limits.maxRuns} runs per job.`
    : (row.note ?? row.title);
  const pendingOwner = publication ? definition?.pending_owner : undefined;
  const waiting = pendingOwner && (await liveJobMember(tx, workspaceId, pendingOwner));
  // A plan can ask its person while the number still waits for an Admin.
  const undecided = combined
    ? jointReady && !progress
    : steps.some(({ kind, state }) =>
        kind === 'voice_agent'
          ? open('voice') && (state === 'waiting_for_review' || state === 'waiting_for_publication')
          : open('plan') &&
            // The work after calls needs its number first.
            !(row.job_setup?.combined && parts.phone?.state !== 'live') &&
            (state === 'needs_approval' ||
              state === 'needs_consent' ||
              (!!draft?.start_request_id && state === 'needs_start')),
      );
  const published = receipts.some(
    (receipt) => receipt.kind === 'approve' || receipt.kind === 'publish_voice',
  );
  const moved = savedVoiceUndo(row)?.number;
  const owner =
    voiceWaiting ??
    (waiting && pendingOwner ? { userId: pendingOwner, name: waiting.user_name } : undefined);
  return {
    requestId: row.id,
    revision: row.revision,
    statusPath: decisionPath,
    summary,
    ...(row.note && { note: row.note }),
    ...(row.chat_id && { chatId: row.chat_id }),
    // A live voice agent whose other parts are still to come can be undone, but is not done.
    ...(complete && (published || row.undo) && { applied: true as const }),
    ...(row.undone_at && { undone: true as const, applied: true as const }),
    ...(row.undo && !row.undone_at && { undo: { id: row.id } }),
    ...(moved?.from &&
      !row.undone_at && { movedNumber: { number: moved.number, from: moved.from } }),
    ...(progress?.state === 'working' && { goingLive: true as const }),
    ...(progress?.state === 'stopped' && { problem: progress.problem }),
    ...(progress?.state === 'waiting' && progress.waitingFor !== 'owner'
      ? { waitingFor: progress.waitingFor }
      : owner && { waitingFor: owner }),
    ...(!owner &&
      undecided && {
        needsDecision: {
          path: decisionPath,
          ...(publicOrigin && { url: new URL(decisionPath, publicOrigin).href }),
          summary,
        },
      }),
    title: row.title,
    ownerId: row.owner_id,
    target,
    intent: row.intent,
    jobSetup: row.job_setup,
    complete,
    next: row.cancelled_at
      ? 'Setup cancelled. Live work remains available.'
      : (next ??
        (complete
          ? 'Setup complete.'
          : 'Choose which phone number this voice agent answers with set_voice_line.')),
    steps,
    decisions,
    receipts,
    preview,
  };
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
