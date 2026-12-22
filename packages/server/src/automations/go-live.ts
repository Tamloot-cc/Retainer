import { type Actor, type AutomationPreviewResult, WORKSPACE_ROLE_SCOPES } from '@retainer/shared';
import type { BuildSurface, FeatureBuilds } from '../builds/service.js';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { liveJobMember, lockJobMember } from '../job-runtime/authority.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import { inboundSource } from '../job-runtime/inbound-calls.js';
import { findJobDraft, type JobDraftRow, jobDraftState } from '../jobs/drafts.js';
import { currentRouting } from '../jobs/edit-routing.js';
import { readJobPreview } from '../jobs/previews.js';
import type { Jobs } from '../jobs/service.js';
import { log } from '../log.js';
import { readTrust, trustedCaller } from '../trust.js';
import { lockPhoneBudget } from '../voice-agent-runtime/phone-lock.js';
import { voiceAutomationImpact } from '../voice-agents/automation-impact.js';
import { attachNumber, workspaceNumbers } from '../voice-agents/numbers.js';
import type { VoiceAgents } from '../voice-agents/service.js';
import {
  loadRequest,
  type RequestProgress,
  type RequestRow,
  type VoiceUndo,
  voiceStep,
  voiceUndo,
} from './status.js';

/** What a person saw on the decision page. Their yes covers exactly this. */
type Reviewed = { voiceAccess: string; voiceImpact: string; jobAccess: string };

type Sample = Parameters<Jobs['previewInTransaction']>[4];

const MAX_ATTEMPTS = 8;
const refused = (error: unknown): error is AppError =>
  error instanceof AppError && error.status < 500 && error.status !== 429;

const working: RequestProgress = { state: 'working' };
const stopped = (code: string, message: string): RequestProgress => ({
  state: 'stopped',
  problem: { code, message },
});

/**
 * Takes a saved request live without anyone reading its status (agent-trust
 * spec 7): the voice agent, its phone number, the plan that uses it. Prepare,
 * a status read and the background checker all come through here, so trust is
 * read in the transaction that publishes and one refusal undoes every part.
 */
export class GoLive {
  constructor(
    private readonly sql: Sql,
    private readonly jobs: Jobs,
    private readonly voice: VoiceAgents,
    private readonly builds: FeatureBuilds,
  ) {}

  /** The checker's pass: takes one due request as far as it can go. */
  async advance(workspaceId: string): Promise<boolean> {
    const [due] = await inWorkspace(
      this.sql,
      workspaceId,
      (tx) => tx<
        {
          id: string;
          owner_id: string;
          job_draft_id: string | null;
          revision: string;
          due_at: string;
        }[]
      >`
        select id,owner_id,job_draft_id,revision,advance_at::text as due_at from automation_requests where workspace_id=${workspaceId}
          and advance_at<=clock_timestamp() and cancelled_at is null order by advance_at,id limit 1`,
    );
    if (!due) return false;
    try {
      await inWorkspace(this.sql, workspaceId, async (tx) => {
        await lockSchemaShared(tx, workspaceId);
        await lockJobMember(tx, workspaceId, due.owner_id);
        if (due.job_draft_id)
          await this.jobs.lockAutomationGrant(tx, workspaceId, due.job_draft_id);
        await lockJobConfiguration(tx, workspaceId, true);
        const row = await loadRequest(tx, workspaceId, due.owner_id, due.id);
        if (row.advance_at) await this.take(tx, workspaceId, row);
      });
    } catch (error) {
      // Nothing was published. Try later, and leave it to the agent if it keeps failing.
      // A request that was changed or taken forward since is no longer this pass's to mark.
      log.warn('automation could not go live', { requestId: due.id });
      await inWorkspace(
        this.sql,
        workspaceId,
        (tx) => tx`update automation_requests set advance_attempts=advance_attempts+1,
          advance_at=case when advance_attempts+1<${MAX_ATTEMPTS}
            then clock_timestamp()+least(power(2,advance_attempts),60)*interval '15 seconds' end,
          progress=case when advance_attempts+1<${MAX_ATTEMPTS} then progress else ${tx.json(
            stopped('go_live_failed', 'Retainer could not turn this on. Prepare it again.'),
          )} end
          where workspace_id=${workspaceId} and id=${due.id} and cancelled_at is null
            and revision=${due.revision} and advance_at=${due.due_at}::timestamptz`,
      );
      if (error instanceof AppError) return true;
      throw error;
    }
    return true;
  }

  /**
   * Moves the request on for whoever decides it: its trusted connection, or
   * the person who already said yes. Anyone else keeps the decision link. The
   * caller holds the job configuration lock exclusively.
   */
  async take(tx: Tx, workspaceId: string, row: RequestRow): Promise<void> {
    if (row.cancelled_at || row.control || row.undone_at) return this.save(tx, row, null);
    const person = await this.decider(tx, workspaceId, row);
    if (!person) {
      const prepared = await this.prepareForReview(tx, workspaceId, row);
      return this.save(tx, row, prepared);
    }
    let progress: RequestProgress | null;
    try {
      progress = await tx.savepoint((sp) => this.publish(sp as unknown as Tx, person, row));
    } catch (error) {
      if (!refused(error)) throw error;
      progress = stopped(error.code, error.message);
    }
    // Refusals rolled back to the savepoint, so what the row says now is what is true.
    Object.assign(row, await loadRequest(tx, workspaceId, row.owner_id, row.id));
    await this.save(tx, row, progress);
  }

  /** A person's yes on the decision page. What they saw is what goes live, or nothing does. */
  async approve(tx: Tx, person: Caller, row: RequestRow, reviewed: Reviewed) {
    const progress = await this.publish(tx, person, row, reviewed);
    Object.assign(row, await loadRequest(tx, person.workspaceId, row.owner_id, row.id));
    await this.save(tx, row, progress);
  }

  /** Publishes every part that can go live. A refusal throws, and no part is left behind. */
  async publish(
    tx: Tx,
    person: Caller,
    row: RequestRow,
    reviewed?: Reviewed,
  ): Promise<RequestProgress | null> {
    const { workspaceId } = person;
    const combined = !!row.job_setup?.combined;
    const answers = combined || !!row.parts?.phone;
    // Before the voice agent's row, in the order an incoming call takes them.
    if (answers) await lockPhoneBudget(tx);
    let draft = row.job_draft_id
      ? await findJobDraft(tx, workspaceId, { id: row.job_draft_id })
      : undefined;
    // Nothing goes live while the plan is still being checked or tried.
    if (draft && jobDraftState(draft) === 'pending') {
      const { status } = draft.validation;
      if (status === 'pending') return working;
      if (status !== 'valid')
        return stopped('job_check_failed', 'Fix the problems in the plan and prepare it again.');
      if (!reviewed) {
        const dryRun = await this.dryRun(tx, person, row, draft);
        if (dryRun) return dryRun;
      }
    }
    // The checker applies a plan that adds no power by itself. That is going live too.
    const [applied] =
      draft && ['approved', 'started'].includes(jobDraftState(draft))
        ? await tx`select id from automation_requests where workspace_id=${workspaceId}
            and id=${row.id} and live_at is null`
        : [];
    let live = !!applied;
    let voiceLive = false;
    let moved: VoiceUndo['number'];

    if (row.voice_draft_id) {
      const voice = await this.publishVoice(tx, person, row, reviewed);
      if (voice === 'waiting') return { state: 'waiting', waitingFor: 'owner' };
      if (voice === 'live') {
        live = true;
        voiceLive = true;
      }
    }
    const voiceId = row.voice_receipt?.savedId;

    let phone: RequestProgress | null = null;
    if (answers && voiceId) {
      const attached = await this.answerNumber(tx, person, row, voiceId, draft);
      if (attached !== 'already' && 'state' in attached) phone = attached;
      else if (attached !== 'already') {
        live = true;
        voiceLive = true;
        moved = attached;
      }
    }

    let next: RequestProgress | null = phone;
    if (row.parts?.outbound && voiceId && !draft) {
      const prepared = await this.prepareOutbound(tx, person, row, voiceId);
      if (prepared) next = prepared;
    } else if (draft && jobDraftState(draft) === 'pending' && !(combined && phone)) {
      const plan = await this.jobs.publishForPerson(tx, person, draft, {
        ...(combined && { combinedRequestId: row.id }),
        ...(reviewed && { reviewed: reviewed.jobAccess }),
      });
      if (plan === 'waiting') next = { state: 'waiting', waitingFor: 'owner' };
      else live = true;
      draft = await findJobDraft(tx, workspaceId, { id: draft.id });
    }

    if (voiceId) await this.saveVoiceUndo(tx, workspaceId, row, voiceId, { voiceLive, moved });
    if (live)
      await tx`update automation_requests set live_at=clock_timestamp(),
        notified_at=case when ${!!reviewed} then clock_timestamp() end
        where workspace_id=${workspaceId} and id=${row.id}`;
    return next;
  }

  /**
   * What undo does to the voice agent. It stands alone, or beside the undo of
   * a plan the same request turned on. Publishing the plan and an Admin
   * attaching the number both change the agent's revision, so it is read again.
   */
  private async saveVoiceUndo(
    tx: Tx,
    workspaceId: string,
    row: RequestRow,
    voiceId: string,
    { voiceLive, moved }: { voiceLive: boolean; moved: VoiceUndo['number'] },
  ) {
    const [saved] = await tx<Pick<RequestRow, 'undo'>[]>`select undo from automation_requests
      where workspace_id=${workspaceId} and id=${row.id}`;
    const plan = saved?.undo && 'planId' in saved.undo ? saved.undo : undefined;
    const known = row.undo && 'voiceId' in row.undo ? row.undo : plan?.voice;
    const after = await voiceAutomationImpact(tx, workspaceId, voiceId);
    // Someone else's later edit or pause is not this request's to undo.
    if (!voiceLive && (known?.afterVersion !== after.active_version_id || after.pause_reason))
      return;
    const number = moved ?? known?.number;
    const voice: VoiceUndo = {
      ...(known && known.beforeVersion !== after.active_version_id
        ? {
            ...known,
            afterVersion: after.active_version_id,
            expectedRevision: after.revision,
          }
        : { ...voiceUndo(voiceId, after, after), beforeStatus: 'admin' }),
      ...(number && { number }),
    };
    // A call that already started can still deliver its follow-up, so undo stops the plan too.
    const undo = plan ? { ...plan, voice } : voice;
    await tx`update automation_requests set undo=${tx.json(jsonValue(undo))}
      where workspace_id=${workspaceId} and id=${row.id}`;
  }

  /** Who the request goes live for, with today's role. Reading trust locks its switch until commit. */
  private async decider(tx: Tx, workspaceId: string, row: RequestRow): Promise<Caller | undefined> {
    const base = (name: string, actor: Actor): Caller => ({
      workspaceId,
      actor,
      userId: row.owner_id,
      person: { id: row.owner_id, name, check: { kind: 'agent', userId: row.owner_id } },
      scopes: [],
    });
    if (row.decision?.revision === row.revision) {
      const member = await liveJobMember(tx, workspaceId, row.owner_id);
      if (!member || member.role === 'viewer') return undefined;
      return {
        ...base(member.user_name, row.decision.actor),
        scopes: WORKSPACE_ROLE_SCOPES[member.role],
        trusted: true,
      };
    }
    if (!row.connection || row.connection.userId !== row.owner_id) return undefined;
    const trust = await readTrust(tx, row.connection);
    return trust && trustedCaller(base(trust.name, row.origin ?? { type: 'agent', id: '' }), trust);
  }

  private async save(tx: Tx, row: RequestRow, progress: RequestProgress | null) {
    row.progress = progress;
    row.advance_at = null;
    await tx`update automation_requests set progress=${progress ? tx.json(progress) : null},
      advance_at=null,advance_attempts=0 where id=${row.id}`;
  }

  private async publishVoice(tx: Tx, person: Caller, row: RequestRow, reviewed?: Reviewed) {
    const { workspaceId } = person;
    const step = await voiceStep(tx, workspaceId, row);
    if (step?.published_version_id) return 'already';
    if (!step || step.withdrawn_at || !row.voice_draft_id)
      throw new AppError(409, 'automation_step_closed', 'Prepare the voice agent again.');
    const receipt =
      row.voice_receipt ??
      (await this.builds.stageAutomationVoice(tx, person, row.voice_draft_id, row.owner_id));
    if (!row.voice_receipt) {
      row.voice_receipt = receipt;
      await tx`update automation_requests set voice_receipt=${tx.json(jsonValue(receipt))}
        where workspace_id=${workspaceId} and id=${row.id}`;
    }
    const before = await voiceAutomationImpact(tx, workspaceId, receipt.savedId);
    const result = await this.voice.publishForPerson(
      tx,
      person,
      receipt.savedId,
      receipt.revision,
      {
        note: row.note,
        ...(row.job_setup?.combined && { combinedRequestId: row.id }),
        ...(reviewed && {
          reviewed: { access: reviewed.voiceAccess, impact: reviewed.voiceImpact },
        }),
      },
    );
    if (result === 'live' && before.active_version_id)
      row.undo = voiceUndo(receipt.savedId, before, before);
    return result;
  }

  /** Gives the voice agent its number: the one the request names, or a free one. */
  private async answerNumber(
    tx: Tx,
    person: Caller,
    row: RequestRow,
    agentId: string,
    draft: JobDraftRow | undefined,
  ): Promise<NonNullable<VoiceUndo['number']> | 'already' | RequestProgress> {
    const { workspaceId } = person;
    const lineId = inboundSource(draft?.proposed_triggers)?.lineId;
    const [line] = await tx<{ live: boolean }[]>`select l.detached_at is null as live
      from voice_agent_lines l where l.workspace_id=${workspaceId} and l.agent_id=${agentId}
        and l.number_id is not null and (${!lineId} or l.id=${lineId ?? null})
      order by live desc limit 1`;
    if (line?.live) return 'already';
    if (line && lineId)
      throw new AppError(
        409,
        'line_detached',
        'The number this setup used was removed. Prepare the setup again.',
      );
    const numbers = await workspaceNumbers(tx, workspaceId);
    const named = row.parts?.phone?.numberId;
    const number = named
      ? numbers.find(({ id }) => id === named)
      : numbers.find(({ answeredBy }) => !answeredBy);
    const wait = (message: string): RequestProgress => ({
      state: 'waiting',
      waitingFor: 'phone_number',
      message,
    });
    if (!number) {
      const busy = numbers.map(({ number: n, answeredBy }) => `${n} (${answeredBy?.name})`);
      return wait(
        busy.length
          ? `Every number already answers for another voice agent: ${busy.join(', ')}. Ask your person before moving one with set_voice_line. Otherwise this finishes by itself when a number is added.`
          : 'The workspace has no phone number yet. This finishes by itself when the operator adds one.',
      );
    }
    // Named while someone else answered it, or nobody did: a move since then was not asked for.
    if (
      named &&
      number.answeredBy &&
      number.answeredBy.agentId !== (row.parts?.phone?.answeredBy ?? null)
    )
      return wait(
        `${number.number} now answers for ${number.answeredBy.name}. Ask your person before moving it with set_voice_line.`,
      );
    if (!person.scopes.includes('admin'))
      return {
        state: 'waiting',
        waitingFor: 'admin',
        message: `A workspace Admin chooses who answers ${number.number}. Once this voice agent does, the rest finishes by itself.`,
      };
    const { previous } = await attachNumber(tx, {
      workspaceId,
      agentId,
      numberId: number.id,
      actor: person.actor,
      ...(person.userId && { memberId: person.userId }),
    });
    return { id: number.id, number: number.number, from: previous };
  }

  /** Prepares the plan that calls with this request's voice agent, now that the agent is live. */
  private async prepareOutbound(
    tx: Tx,
    person: Caller,
    row: RequestRow,
    agentId: string,
  ): Promise<RequestProgress | null> {
    const { workspaceId } = person;
    const outbound = row.parts?.outbound;
    const [agent] = await tx<{ active_version_id: string | null }[]>`
      select active_version_id from voice_agents where workspace_id=${workspaceId} and id=${agentId}`;
    if (!outbound || !agent?.active_version_id) return null;
    const numbers = await workspaceNumbers(tx, workspaceId);
    const number =
      numbers.find(({ id }) => id === row.parts?.phone?.numberId) ??
      numbers.find(({ answeredBy }) => answeredBy?.agentId === agentId) ??
      numbers.find(({ answeredBy }) => !answeredBy) ??
      numbers[0];
    if (!number)
      return {
        state: 'waiting',
        waitingFor: 'phone_number',
        message:
          'The workspace has no phone number to call from yet. This finishes by itself when the operator adds one.',
      };
    const calls = {
      agentId,
      numberId: number.id,
      voiceVersionId: agent.active_version_id,
    };
    const saved = await this.jobs.proposeDraftInTransaction(
      tx,
      person,
      'rest',
      {
        ...outbound,
        version: {
          ...outbound.version,
          grantCeiling: { ...outbound.version.grantCeiling, calls },
        },
      },
      { portable: true },
    );
    const { draftId, planId, versionId } = saved.reference;
    row.job_draft_id = draftId;
    await tx`update automation_requests set job_draft_id=${draftId}
      where workspace_id=${workspaceId} and id=${row.id}`;
    if (row.note)
      await tx`update job_plan_versions set note=${row.note}
        where workspace_id=${workspaceId} and id=${versionId}`;
    if (row.chat_id) await attachChat(tx, workspaceId, planId, row.chat_id);
    return working;
  }

  /**
   * Without trust, a person's publication of the voice agent still leaves its
   * number to choose and its calling plan to write down for their next
   * decision. Nothing goes live here.
   */
  private async prepareForReview(tx: Tx, workspaceId: string, row: RequestRow) {
    const outbound = !!row.parts?.outbound && !row.job_draft_id;
    if ((!outbound && !row.parts?.phone) || !row.voice_receipt) return null;
    const step = await voiceStep(tx, workspaceId, row);
    if (!step?.published_version_id || step.published_version_id !== step.active_version_id)
      return null;
    const member = await liveJobMember(tx, workspaceId, row.owner_id);
    if (!member || member.role === 'viewer') return null;
    const author: Caller = {
      workspaceId,
      actor: row.origin ?? { type: 'user', id: row.owner_id, name: member.user_name },
      userId: row.owner_id,
      person: {
        id: row.owner_id,
        name: member.user_name,
        check: { kind: 'agent', userId: row.owner_id },
      },
      scopes: ['read', 'write'],
      trusted: true,
    };
    const agentId = row.voice_receipt.savedId;
    if (row.parts?.phone) {
      // Without the Admin scope this only says what is missing, and attaches nothing.
      const number = await this.answerNumber(tx, author, row, agentId, undefined);
      if (number !== 'already' && 'state' in number) return number;
    }
    if (!outbound) return null;
    try {
      const progress = await tx.savepoint((sp) =>
        this.prepareOutbound(sp as unknown as Tx, author, row, agentId),
      );
      return progress?.state === 'waiting' ? progress : null;
    } catch (error) {
      if (!refused(error)) throw error;
      row.job_draft_id = null;
      return stopped(error.code, error.message);
    }
  }

  /** Runs the plan on a few eligible records first. Null when nothing holds it back. */
  private async dryRun(
    tx: Tx,
    person: Caller,
    row: RequestRow,
    draft: JobDraftRow,
  ): Promise<RequestProgress | null> {
    await this.automaticPreview(tx, person, 'rest', row, draft);
    // A sample that finishes now wakes the request after this pass has saved it, never before.
    await tx`select id from automation_requests
      where workspace_id=${person.workspaceId} and id=${row.id} for update`;
    const previews = await tx<{ result: AutomationPreviewResult }[]>`select result
      from automation_request_steps where workspace_id=${person.workspaceId} and request_id=${row.id}
        and revision=${row.revision} and operation='preview'`;
    const ids = previews.flatMap(({ result }) => [
      ...(result.previewIds ?? []),
      ...(result.previewId ? [result.previewId] : []),
    ]);
    const untried = previews.find(
      ({ result }) => result.component === 'job' && result.state === 'unavailable',
    );
    if (!ids.length && untried)
      return stopped(
        'dry_run_unavailable',
        `Nothing was turned on, because the plan could not be tried. ${untried.result.explanation}`,
      );
    const reports = await Promise.all(
      ids.map((id) =>
        readJobPreview(tx, person.workspaceId, row.owner_id, draft.plan_id, draft.version_id, id),
      ),
    );
    if (reports.some(({ status }) => status === 'queued' || status === 'running')) return working;
    const failed = reports.find(({ status }) => status === 'failed');
    if (!failed) return null;
    const reason = failed.problems.join(' ') || 'The dry run did not finish.';
    return stopped('dry_run_failed', `The dry run failed, so nothing was turned on. ${reason}`);
  }

  /** Queues the dry run of a request's current revision, once. */
  async automaticPreview(
    tx: Tx,
    caller: Caller,
    surface: BuildSurface,
    row: RequestRow,
    draft: JobDraftRow,
  ) {
    const workspace = caller.workspaceId;
    const [previous] =
      await tx`select 1 from automation_request_steps where workspace_id=${workspace} and request_id=${row.id} and revision=${row.revision} and operation='preview'
        and (key=${`automatic:${row.revision}`} or result ? 'previewId' or result ? 'previewIds') limit 1`;
    if (previous) return;
    let result: AutomationPreviewResult;
    try {
      result = await tx.savepoint(async (sp) => {
        const scope = sp as unknown as Tx;
        const samples = await this.samples(scope, caller, row, draft);
        if (!samples.length)
          return {
            component: 'job',
            state: 'skipped',
            explanation: 'No eligible records for a dry run.',
          } as const;
        const previewIds: string[] = [];
        for (const sample of samples) {
          const preview = await this.jobs.previewInTransaction(
            scope,
            caller,
            draft.plan_id,
            draft.version_id,
            sample,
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

  private async samples(
    tx: Tx,
    caller: Caller,
    row: RequestRow,
    draft: JobDraftRow,
  ): Promise<{ input: Sample['input']; focusRecordId?: string }[]> {
    const workspace = caller.workspaceId;
    if (draft.start_request_id)
      return [
        {
          input: (draft.start_input ?? {}) as Sample['input'],
          ...(draft.focus_record_id && { focusRecordId: draft.focus_record_id }),
        },
      ];
    const on = (ids: string[]) => ids.map((id) => ({ input: {}, focusRecordId: id }));
    const retained =
      draft.routing_review?.kind !== 'replace'
        ? (await currentRouting(tx, workspace, draft.plan_id)).triggers
        : [];
    const starts = [...draft.proposed_triggers, ...retained].filter((r) => r.mode === 'start');
    const rule = starts.find(
      (r) => r.source.kind !== 'inbound_call' && (r.source.kind !== 'schedule' || r.source.records),
    );
    if (rule) {
      const match = await this.jobs.previewTriggerInTransaction(
        tx,
        caller,
        draft.plan_id,
        rule.source,
        row.owner_id,
        draft.version_id,
        true,
      );
      return on(match.sample.slice(0, Math.min(3, match.wouldStart)).map((record) => record.id));
    }
    // A call follow-up has nothing to run on until someone calls.
    if (starts.length && starts.every((r) => r.source.kind === 'inbound_call')) return [];
    const [version] = await tx<{ record_action: { objectTypeId: string } | null }[]>`
      select record_action from job_plan_versions
      where workspace_id=${workspace} and id=${draft.version_id}`;
    if (!version?.record_action) return [{ input: {} }];
    const records = await tx<{ id: string }[]>`select id from records
      where workspace_id=${workspace} and object_type_id=${version.record_action.objectTypeId}
        and deleted_at is null and merged_into_id is null and private_to_user is null
      order by id limit 3`;
    return on(records.map((record) => record.id));
  }
}

export async function attachChat(tx: Tx, workspace: string, planId: string, chatId: string) {
  await tx`update job_plans set chat_id=${chatId} where workspace_id=${workspace} and id=${planId} and
    (chat_id is null or not exists(select 1 from agent_sessions where workspace_id=${workspace} and id=job_plans.chat_id and status='open'))`;
  await tx`update agent_sessions set automation_plan_ids=array_append(automation_plan_ids,${planId}::uuid)
    where workspace_id=${workspace} and id=${chatId} and not (${planId}::uuid=any(automation_plan_ids))`;
}
