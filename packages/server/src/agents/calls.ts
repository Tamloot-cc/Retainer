import { randomUUID } from 'node:crypto';
import type {
  AgentDefinition,
  AgentPhone,
  CustomerFinish,
  CustomerModel,
  CustomerOutcome,
  CustomerTranscript,
} from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { readAction, resolveJobAction, submitJobAction } from '../job-runtime/actions.js';
import { lockJobAdmission } from '../job-runtime/authority.js';
import { endCallLease, openCallLease } from '../job-runtime/call-lease.js';
import {
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
  saveReceipt,
} from '../job-runtime/delivery.js';
import type { EngineOptions } from '../job-runtime/engine.js';
import { isLiveJob, isOnCall, lockJob } from '../job-runtime/state.js';
import type {
  JobAction,
  JobAuthority,
  JobInput,
  JobLease,
  JobVersion,
  JobView,
} from '../job-runtime/types.js';
import { jobRules } from '../jobs/rules.js';
import { lockJobFocus } from '../jobs/sources.js';
import { log } from '../log.js';
import { cutoffs, phoneBudgetLeft, type RuntimeLimits } from '../voice-agent-runtime/budget.js';
import { mintAdmission, phoneAdmission } from '../voice-agent-runtime/credentials.js';
import { lockPhoneBudget } from '../voice-agent-runtime/phone-lock.js';
import { type CallStatus, discardCallAudio, forgetMailbox } from '../voice-agents/outbound.js';
import { recordUsage } from '../voice-agents/row.js';
import { customerNumber } from '../voice-agents/scope.js';
import { type CustomerDialer, CustomerSendRefused } from '../voice-agents/service.js';
import {
  type Address,
  addressOwner,
  lockAddress,
  refuseOwned,
  refuseSend,
  releaseAddress,
  SendRefused,
  takeAddress,
} from './addresses.js';
import { logCall } from './call-log.js';
import { type AgentCallRow, isAgentCall } from './call-view.js';
import { answeringTrigger } from './inbound.js';
import type { OutsideService } from './mail.js';
import { callAddress, lostNumber, type PhoneEnvelope, phoneEnvelope } from './phone.js';
import { fitsCall, PHONE_SECONDS } from './speaker.js';
import {
  beginStart,
  type Fired,
  Moved,
  memberLost,
  startOrWake,
  triggerRow,
  untilStill,
} from './triggers.js';
import { agentNumber, personTargets } from './whatsapp.js';

/**
 * An agent's phone calls (agents-rebuild-step-3 §6). A call is one row of
 * `customer_conversations` and, while it lasts, one lease beside the
 * assignment's runs. Whatever says that it is over closes both in one
 * transaction and appends one `call` event.
 */

export const agentCallPath = '/agents/hooks/twilio/call';
export const agentCallStatusPath = '/agents/hooks/twilio/call-status';
export const agentCallDetectionPath = '/agents/hooks/twilio/call-detection';

export type AgentCallOptions = RuntimeLimits & {
  /** The voice runtime, which speaks. */
  voice: { secret: string; origin: string; model: CustomerModel; voices?: string[] | undefined };
  dialer: CustomerDialer;
  /** Signs the admissions of calls that come in, so a repeated webhook gets the same one. */
  authToken: string;
  publicOrigin: string;
  ringSeconds: number;
  /** Whether Twilio listens for a mailbox. */
  detection: boolean;
  /** What a claim binds a version to, asked again as a call is admitted. */
  bind: NonNullable<EngineOptions['bindMailbox']>;
};

const STATUS_OUTCOME: Record<CallStatus, CustomerOutcome> = {
  busy: 'busy',
  'no-answer': 'no_answer',
  canceled: 'canceled',
  failed: 'failed',
  // The phone was answered and no stream came.
  completed: 'failed',
};
/** Why Retainer hung up says more than what Twilio or the runtime report. */
const HANGUP_OUTCOME = { machine: 'voicemail', stopped: 'canceled' } as const;

/** Calls one person may make to a workspace's agents within an hour. */
const CALLS_PER_HOUR = 6;
/** How long an answered call may go unclaimed by the voice runtime. */
const ADMISSION_SECONDS = 60;

export const phoneVoice = (options: Pick<AgentCallOptions, 'voice'>, phone: AgentPhone) => {
  const { model, voices } = options.voice;
  return phone.voice && voices?.includes(phone.voice) ? { ...model, voice: phone.voice } : model;
};

/** The call under its own lock, which comes before the assignment's everywhere. */
export async function lockCall(tx: Tx, workspaceId: string, id: string) {
  const [row] = await tx<AgentCallRow[]>`select * from customer_conversations
    where workspace_id=${workspaceId} and id=${id} and ${isAgentCall(tx)} for no key update`;
  return row;
}

type Ending = {
  outcome: CustomerOutcome;
  reason?: string;
  finish?: CustomerFinish;
};

/** The minutes and the places of the installation and the workspace. Taken last of all locks. */
async function takePlace(
  tx: Tx,
  workspaceId: string,
  seconds: number,
  options: RuntimeLimits,
  direction: 'inbound' | 'outbound',
) {
  await lockPhoneBudget(tx);
  if (!(await phoneBudgetLeft(tx, seconds, options))) return false;
  try {
    await cutoffs(tx, workspaceId, 'voice', seconds, options, direction);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'customer_call_limit') return false;
    throw error;
  }
}

export class AgentCalls implements OutsideService {
  constructor(
    private readonly sql: Sql,
    readonly options: AgentCallOptions,
  ) {}

  /** Places a call, once (§6.2). The call is live from the grant on, before anybody is dialed. */
  dispatch = async (lease: JobLease, action: JobAction): Promise<JobAction> => {
    const envelope = phoneEnvelope.parse(action.resolved_input);
    const ws = lease.workspaceId;
    try {
      const granted = await inWorkspace(this.sql, ws, (tx) =>
        this.grant(tx, lease, action, envelope),
      );
      return granted.refused ?? (await this.dial(ws, action.id, granted.call));
    } catch (error) {
      if (!(error instanceof SendRefused)) throw error;
      return refuseSend(this.sql, lease, action.id, error);
    }
  };

  private async grant(tx: Tx, lease: JobLease, action: JobAction, envelope: PhoneEnvelope) {
    const ws = lease.workspaceId;
    await lockJobAdmission(tx, lease);
    const number = await agentNumber(tx, ws, envelope.numberId);
    if (!number) throw lostNumber(envelope.numberId);
    const [version] = await tx<
      { name: string; definition: AgentDefinition; now: string | null }[]
    >`select v.name,v.definition,
        live.definition#>>'{channels,phone,numberId}' as now from jobs j
      join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
      join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
      left join job_plan_versions live on live.workspace_id=p.workspace_id
        and live.id=p.active_version_id
      where j.workspace_id=${ws} and j.id=${lease.jobId}`;
    const phone = version?.definition.channels.phone;
    // A new version may have left the number since this run began. A call back would reach nobody.
    if (!phone || version.now !== envelope.numberId)
      throw new SendRefused(
        'channel_unavailable',
        `The agent no longer uses ${envelope.from}. Its next run has the channels it uses now.`,
        { numberId: envelope.numberId },
      );
    if (!(await fitsCall(version.name, phone, envelope)))
      throw new SendRefused(
        'call_prompt_too_long',
        'The brief does not fit beside the agent’s instructions for a call. Make it shorter.',
      );
    const address = callAddress(envelope);
    await lockAddress(tx, ws, address);
    await refuseOwned(tx, ws, address, lease.jobId);
    const granted = await submitJobAction(tx, lease, action.id, {}, jobRules);
    if (!granted.dispatchGranted || !granted.dispatch_nonce) return { refused: granted };
    const job = await lockJob(tx, ws, lease.jobId);
    if (!job) throw new AppError(409, 'stale_lease', 'the assignment is gone');
    const [run] = await tx<{ cause: string[]; cause_depth: number }[]>`
      select cause,cause_depth from job_runs where workspace_id=${ws} and id=${lease.runId}`;
    await takeAddress(tx, ws, address, lease.jobId, action.id);
    const maxSeconds = phone.maxSeconds ?? PHONE_SECONDS;
    // Twilio's own ring time, and what it takes to connect.
    const ring = this.options.ringSeconds + 30;
    // Thrown after the grant, it undoes it: the call is refused in a transaction of its own.
    if (!(await takePlace(tx, ws, ring + maxSeconds, this.options, 'outbound')))
      throw new SendRefused('calls_busy', 'No more calls can be placed now.');
    const until = new Date(Date.now() + (ring + maxSeconds) * 1000);
    const line = await openCallLease(tx, job, {
      versionId: job.version_id,
      authority: job.authority,
      targets: action.targets,
      until,
      cause: run?.cause ?? [],
      causeDepth: run?.cause_depth ?? 0,
    });
    const id = randomUUID();
    const admission = mintAdmission(ws, id);
    await tx`insert into customer_conversations(id,workspace_id,plan_id,plan_version_id,run_id,
        channel,direction,caller_number,from_number_id,status,admission_hash,admission_expires_at,
        deadline,model,goal,job_id,job_action_id)
      values(${id},${ws},${job.plan_id},${job.version_id},${line.runId},'voice','outbound',
        ${envelope.to},${envelope.numberId},'ringing',${admission.hash},
        now()+make_interval(secs=>${ring}),${until},
        ${tx.json(jsonValue(phoneVoice(this.options, phone)))},${envelope.brief},${job.id},${action.id})`;
    return {
      call: {
        id,
        nonce: granted.dispatch_nonce,
        admission: admission.token,
        maxSeconds,
        envelope,
        jobId: job.id,
      },
    };
  }

  private async dial(
    ws: string,
    actionId: string,
    call: {
      id: string;
      nonce: string;
      admission: string;
      maxSeconds: number;
      envelope: PhoneEnvelope;
      jobId: string;
    },
  ): Promise<JobAction> {
    const stream = new URL('/twilio', this.options.voice.origin);
    stream.protocol = 'wss:';
    let answer: { callSid: string } | CustomerSendRefused | undefined;
    try {
      answer = await this.options.dialer.place({
        from: call.envelope.from,
        to: call.envelope.to,
        stream: { url: stream.href, id: call.id, admission: call.admission },
        callbacks: {
          status: this.callback(agentCallStatusPath, ws, call.id),
          ...(this.options.detection && {
            detection: this.callback(agentCallDetectionPath, ws, call.id),
          }),
        },
        ringSeconds: this.options.ringSeconds,
        maxSeconds: call.maxSeconds,
      });
    } catch (error) {
      if (error instanceof CustomerSendRefused) answer = error;
      // Else the phone may be ringing. Only its stream, its callback or its deadline says.
    }
    if (answer instanceof CustomerSendRefused)
      return this.neverRang(ws, actionId, call, answer.code);
    const { action, hangUp } = await inWorkspace(this.sql, ws, async (tx) => {
      await lockSchemaShared(tx, ws);
      await lockJobConfiguration(tx, ws);
      const row = await lockCall(tx, ws, call.id);
      if (answer && row) {
        await tx`update customer_conversations
          set provider_call_sid=coalesce(provider_call_sid,${answer.callSid}) where id=${call.id}`;
        await this.settle(tx, { ...row, provider_call_sid: answer.callSid });
      } else if (row) await this.settle(tx, row);
      const [job] = await tx<{ state: string }[]>`select state from jobs
        where workspace_id=${ws} and id=${call.jobId}`;
      return {
        action: await readAction(tx, ws, call.jobId, actionId),
        // It may have been stopped, or a mailbox heard, while Twilio was answering.
        hangUp: answer && (row?.hangup_reason || job?.state === 'stopped') && answer.callSid,
      };
    });
    if (hangUp) await this.end(hangUp);
    return action;
  }

  /** Twilio said no: no phone rang, so the call is as if it had not been, and the model is told. */
  private neverRang(
    ws: string,
    actionId: string,
    call: { id: string; nonce: string; envelope: PhoneEnvelope; jobId: string },
    code: number | undefined,
  ) {
    return inWorkspace(this.sql, ws, async (tx) => {
      await lockSchemaShared(tx, ws);
      await lockJobConfiguration(tx, ws);
      const row = await lockCall(tx, ws, call.id);
      const address = callAddress(call.envelope);
      await lockAddress(tx, ws, address);
      if (row?.plan_id) await lockPlanRouting(tx, ws, row.plan_id);
      const job = await lockJob(tx, ws, call.jobId);
      if (job && row?.run_id) await endCallLease(tx, job, row.run_id);
      await tx`delete from customer_conversations where workspace_id=${ws} and id=${call.id}`;
      const action = await resolveJobAction(
        tx,
        ws,
        actionId,
        call.nonce,
        { status: 'failed', errorCode: code ? `twilio_${code}` : 'call_refused' },
        false,
      );
      if (action.status === 'failed')
        await releaseAddress(tx, ws, address, { jobId: call.jobId, actionId });
      return action;
    });
  }

  private callback(path: string, workspace: string, conversation: string) {
    const url = new URL(path, this.options.publicOrigin);
    url.search = new URLSearchParams({ workspace, conversation }).toString();
    return url.href;
  }

  /** Tries twice. A call Twilio would not end still ends at its time limit. */
  private async end(callSid: string) {
    const { dialer } = this.options;
    await dialer
      .end(callSid)
      .catch(() => dialer.end(callSid))
      .catch((error: unknown) =>
        log.error(`Hanging up an agent's call failed: ${(error as Error).message}`),
      );
  }

  /**
   * What is known of the dial, on its action: that Twilio took it, or that
   * nobody knows. The caller holds the call. Its own event tells the assignment.
   */
  private async settle(
    tx: Tx,
    call: Pick<
      AgentCallRow,
      'id' | 'workspace_id' | 'job_action_id' | 'provider_call_sid' | 'started_at'
    >,
  ) {
    if (!call.job_action_id) return;
    const [action] = await tx<
      Pick<JobAction, 'dispatch_nonce' | 'dispatch_state' | 'status'>[]
    >`select dispatch_nonce,dispatch_state,status from job_actions
      where workspace_id=${call.workspace_id} and id=${call.job_action_id}`;
    const rang = !!(call.provider_call_sid || call.started_at);
    if (
      !action?.dispatch_nonce ||
      action.dispatch_state !== 'submitted' ||
      !(action.status === 'pending' || (rang && action.status === 'unknown'))
    )
      return;
    await resolveJobAction(
      tx,
      call.workspace_id,
      call.job_action_id,
      action.dispatch_nonce,
      rang
        ? {
            status: 'done',
            result: { callId: call.id },
            ...(call.provider_call_sid && { providerMessageId: call.provider_call_sid }),
          }
        : { status: 'unknown', errorCode: 'dispatch_unconfirmed' },
      false,
    );
  }

  /**
   * The one way a call ends (§6.5): its row, its lease, its action, its place on
   * the timeline and its event, together. The caller holds the row. Whoever
   * comes second finds it ended.
   */
  async close(tx: Tx, row: AgentCallRow, ending: Ending): Promise<AgentCallRow | undefined> {
    if (row.status === 'ended') return;
    const ws = row.workspace_id;
    let { outcome } = ending;
    if (row.hangup_reason && !(row.hangup_reason === 'stopped' && outcome === 'answered'))
      outcome = HANGUP_OUTCOME[row.hangup_reason];
    const heard = outcome !== 'voicemail';
    if (!heard) await forgetMailbox(tx, row.id);
    const finish: CustomerFinish = {
      ...ending.finish,
      outcome,
      summary: heard ? (ending.finish?.summary ?? '') : '',
      transcript: heard ? (ending.finish?.transcript ?? []) : [],
    };
    // The voice's model may have repeated what it heard of the mailbox.
    if (!heard) delete finish.trace;
    const [ended] = await tx<AgentCallRow[]>`update customer_conversations
      set status='ended',outcome=${outcome},finish=${tx.json(jsonValue(finish))},admission_hash=null,
        ended_at=clock_timestamp()
      where workspace_id=${ws} and id=${row.id} and status<>'ended' returning *`;
    if (!ended) return;
    await recordUsage(tx, ended, ending.finish?.usage, {
      partial: outcome === 'failed',
      seconds: seconds(ended),
    });
    // Before the assignment's locks, and by itself: what the agent hears does not depend on it.
    ended.event_id = await tx
      .savepoint((sp) => logCall(sp as unknown as Tx, ended))
      .catch((error: unknown) => {
        log.warn('Could not log a call on the timeline.', { call: row.id, error: String(error) });
        return null;
      });
    if (ended.event_id)
      await tx`update customer_conversations set event_id=${ended.event_id} where id=${row.id}`;
    if (!row.job_id || !row.plan_id) return ended;
    await lockPlanRouting(tx, ws, row.plan_id);
    const job = await lockJob(tx, ws, row.job_id);
    if (!job) return ended;
    if (row.run_id) await endCallLease(tx, job, row.run_id);
    await this.settle(tx, ended);
    await routeJobDelivery(tx, ws, {
      planId: row.plan_id,
      sourceKind: 'customer_call',
      sourceScope: 'agent',
      sourceId: row.id,
      kind: 'call',
      payload: await this.event(tx, ended, finish, ending.reason),
      jobIds: [row.job_id],
    });
    return ended;
  }

  private async event(
    tx: Tx,
    row: AgentCallRow,
    { outcome, summary, transcript }: CustomerFinish,
    reason: string | undefined,
  ): Promise<JobInput> {
    const [number] = await tx<{ number: string }[]>`select number from customer_numbers
      where workspace_id=${row.workspace_id} and id=${row.from_number_id}`;
    const ours = number?.number ?? '';
    const actions = row.run_id
      ? await tx<{ actionId: string; tool: string; status: string }[]>`
          select id as "actionId",coalesce(tool,operation) as tool,status from job_actions
          where workspace_id=${row.workspace_id} and job_id=${row.job_id}
            and first_run_id=${row.run_id} and decision_id is not null order by id`
      : [];
    const said = bounded(transcript);
    return jsonValue({
      channel: 'phone',
      callId: row.id,
      actionId: row.job_action_id,
      direction: row.direction,
      from: row.direction === 'inbound' ? row.caller_number : ours,
      to: row.direction === 'inbound' ? ours : row.caller_number,
      outcome,
      reason: reason ?? null,
      startedAt: row.started_at?.toISOString() ?? null,
      endedAt: (row.ended_at ?? new Date()).toISOString(),
      summary: summary || null,
      transcript: said,
      truncated: said.length < transcript.length,
      actions: actions.map((action) => ({ ...action })),
      eventId: row.event_id,
    }) as JobInput;
  }

  /** The call a callback names, with its SID kept if the dial's answer was lost. */
  private async called(tx: Tx, ws: string, id: string, callSid: string) {
    await lockSchemaShared(tx, ws);
    await lockJobConfiguration(tx, ws);
    const row = await lockCall(tx, ws, id);
    if (row?.direction !== 'outbound') return;
    if (row.provider_call_sid && row.provider_call_sid !== callSid) return;
    if (!row.provider_call_sid)
      await tx`update customer_conversations set provider_call_sid=${callSid} where id=${id}`;
    return { ...row, provider_call_sid: callSid };
  }

  /** Twilio's signed report that a call is over. One a runtime speaks on is that runtime's to end. */
  status(ws: string, id: string, callSid: string, status: CallStatus) {
    return inWorkspace(this.sql, ws, async (tx) => {
      const row = await this.called(tx, ws, id, callSid);
      if (!row) return;
      if (row.status === 'ringing')
        await this.close(tx, row, {
          outcome: STATUS_OUTCOME[status],
          ...(status === 'completed' && { reason: 'stream_lost' }),
        });
      else await this.settle(tx, row);
    });
  }

  /** Twilio heard a mailbox or a fax: hang up. The call then ends as `voicemail`. */
  async machine(ws: string, id: string, callSid: string) {
    const live = await inWorkspace(this.sql, ws, async (tx) => {
      const row = await this.called(tx, ws, id, callSid);
      if (!row || row.status === 'ended') return false;
      await this.settle(tx, row);
      await tx`update customer_conversations set hangup_reason=coalesce(hangup_reason,'machine')
        where id=${id}`;
      await discardCallAudio(tx, id);
      return true;
    });
    if (live) await this.end(callSid);
  }

  /** Hangs up on the calls of assignments somebody stopped. The end of each call settles it. */
  async hangUp(ws: string, stopped: { jobId: string } | { planId: string }) {
    const calls = await inWorkspace(
      this.sql,
      ws,
      (tx) => tx<{ sid: string | null }[]>`update customer_conversations c
        set hangup_reason=coalesce(c.hangup_reason,'stopped') from jobs j
        where j.workspace_id=c.workspace_id and j.id=c.job_id and j.state='stopped'
          and c.workspace_id=${ws} and c.plan_id is not null and c.status in ('ringing','open')
          and ${'jobId' in stopped ? tx`j.id=${stopped.jobId}` : tx`j.plan_id=${stopped.planId}`}
        returning c.provider_call_sid as sid`,
    );
    await Promise.all(calls.flatMap(({ sid }) => (sid ? [this.end(sid)] : [])));
  }

  /**
   * A call to one of the workspace's numbers (§6.3): on the line with whoever
   * owns its address, or with a new assignment a trigger starts. Null when
   * nobody can answer now, which is kept as a missed call. Twilio asks again
   * with the same SID, and is told the same.
   */
  async admit(call: {
    to: string;
    from: string | undefined;
    callSid: string;
    whatsapp: boolean;
  }): Promise<{ id: string; admission: string; origin: string } | null> {
    const [route] = await this.sql<{ workspace: string | null }[]>`
      select retainer_customer_phone_workspace(${call.to},${call.callSid}) as workspace`;
    const ws = route?.workspace;
    if (!ws) return null;
    const admitted = await untilStill(this.sql, ws, async (tx) => {
      // Twilio gives up before a long wait ends, and the caller can try again.
      await tx`set local lock_timeout to '1s'`;
      return { call: await this.route(tx, ws, call) };
    }).catch((error: unknown) => {
      if ((error as { code?: string }).code === '55P03') return undefined;
      throw error;
    });
    const row = admitted?.call;
    if (!row) return null;
    if ('missed' in row) {
      // The sweep closes it if this process dies here.
      await this.expire(ws, row.missed).catch((error: unknown) =>
        log.warn('A missed call is closed later.', { call: row.missed, error: String(error) }),
      );
      return null;
    }
    const { token } = phoneAdmission(ws, row.id, call.callSid, this.options.authToken);
    return { id: row.id, admission: token, origin: this.options.voice.origin };
  }

  private async route(
    tx: Tx,
    ws: string,
    call: { to: string; from: string | undefined; callSid: string; whatsapp: boolean },
  ): Promise<{ id: string } | { missed: string } | null> {
    // Before every other lock: the same call, asked about twice, is one call.
    await tx`select pg_advisory_xact_lock(17240,hashtext(${call.callSid}))`;
    const [prior] = await tx<{ id: string; live: boolean; same: boolean }[]>`
      select c.id,c.status='ringing' and least(c.admission_expires_at,c.deadline)>clock_timestamp() as live,
        n.number=${call.to} and n.unassigned_at is null as same
      from customer_conversations c join customer_numbers n on n.id=c.from_number_id
      where c.workspace_id=${ws} and c.provider_call_sid=${call.callSid}`;
    if (prior) return prior.live && prior.same ? { id: prior.id } : null;
    const receiving = async () =>
      (
        await tx<{ id: string; number: string }[]>`select id,number from customer_numbers
          where workspace_id=${ws} and number=${call.to} and provider='twilio'
            and unassigned_at is null and (whatsapp or ${!call.whatsapp})`
      )[0];
    const number = await receiving();
    if (!number) return null;
    // Nobody can call back someone who hides their number, so they have no address.
    const person = customerNumber(call.from);
    const address: Address | null = person
      ? { channel: 'phone', numberId: number.id, number: number.number, person }
      : null;
    const expected = address ? await addressOwner(tx, ws, address) : undefined;
    const answering = expected ? undefined : await answeringTrigger(tx, ws, 'phone', number.id);
    const planId = expected?.planId ?? answering?.plan_id ?? null;
    const [planned] = planId
      ? await tx<JobVersion[]>`select v.* from job_plans p join job_plan_versions v
          on v.workspace_id=p.workspace_id and v.id=p.active_version_id
          where p.workspace_id=${ws} and p.id=${planId}`
      : [];
    const bound = planned && (await this.options.bind(tx, ws, planned));
    const version = await beginStart(tx, ws, planId, bound?.accounts ?? []);
    if (version?.id !== planned?.id || (await receiving())?.id !== number.id) throw new Moved();
    if (address) {
      await lockAddress(tx, ws, address);
      if ((await addressOwner(tx, ws, address))?.jobId !== expected?.jobId) throw new Moved();
    }
    const { records, targets } = person
      ? await personTargets(tx, ws, person)
      : { records: [], targets: [] };
    const id = randomUUID();
    const missed = async (jobId: string | null = null) => {
      // One nobody is asked to answer: due at once, it is closed like a ring nobody took.
      await tx`insert into customer_conversations(id,workspace_id,plan_id,plan_version_id,job_id,
          channel,direction,caller_number,from_number_id,provider_call_sid,status,
          admission_expires_at,deadline,model)
        values(${id},${ws},${jobId && planId},${jobId && (version?.id ?? null)},${jobId},'voice',
          'inbound',${person},${number.id},${call.callSid},'ringing',now(),now(),'{}')`;
      return { missed: id };
    };
    if (!version || !planId) return missed();
    const phone = (version.definition as unknown as AgentDefinition).channels.phone;
    const usable = !!bound && version.status === 'active' && phone?.numberId === number.id;

    let job: JobView | undefined;
    if (expected) {
      await lockPlanRouting(tx, ws, planId);
      job = await lockJob(tx, ws, expected.jobId);
      if (!job || !isLiveJob(job.state)) throw new Moved();
    } else if (answering) {
      const [only, another] = records;
      const record = await lockJobFocus(tx, ws, (!another && only?.id) || null);
      await lockPlanRouting(tx, ws, planId);
      const trigger = await triggerRow(tx, ws, answering.id);
      if (trigger.status !== 'enabled') throw new Moved();
      const key = { planId, sourceKind: 'phone', sourceScope: trigger.id, sourceId: call.callSid };
      const hash = requestHash({ trigger: trigger.id });
      const fired: Fired = {
        trigger,
        version,
        at: new Date(),
        record,
        // Without a channel: what was said, if anything was, is what the call's own event tells.
        said: jsonValue({ callId: id, from: person, records, targets }) as JobInput,
      };
      const started = (await memberLost(tx, ws, fired))
        ? 'member_access_lost'
        : await startOrWake(tx, ws, fired, key, hash, undefined);
      if (typeof started === 'string') {
        await saveReceipt(tx, ws, key, hash, 'ignored', null, null, null, started);
        return missed();
      }
      if (address) await takeAddress(tx, ws, address, started.id);
      job = await lockJob(tx, ws, started.id);
    }
    if (!job) return missed();
    // It is on the line with somebody else, or its agent is paused.
    if (!phone || !usable || !bound || (await isOnCall(tx, job.id))) return missed(job.id);
    const [recent] = await tx<{ calls: number }[]>`select count(*)::int as calls
      from customer_conversations where workspace_id=${ws} and direction='inbound'
        and provider_call_sid is not null and caller_number is not distinct from ${person}::text
        and created_at>=now()-interval '1 hour'`;
    const maxSeconds = phone.maxSeconds ?? PHONE_SECONDS;
    if (
      (recent?.calls ?? 0) >= CALLS_PER_HOUR ||
      !(await takePlace(tx, ws, maxSeconds, this.options, 'inbound'))
    )
      return missed(job.id);
    const until = new Date(Date.now() + maxSeconds * 1000);
    const authority: JobAuthority = { ...job.authority, ...bound };
    const line = await openCallLease(tx, job, {
      versionId: version.id,
      authority,
      targets,
      until,
    });
    const admission = phoneAdmission(ws, id, call.callSid, this.options.authToken);
    await tx`insert into customer_conversations(id,workspace_id,plan_id,plan_version_id,run_id,job_id,
        channel,direction,caller_number,from_number_id,provider_call_sid,status,admission_hash,
        admission_expires_at,deadline,model)
      values(${id},${ws},${planId},${version.id},${line.runId},${job.id},'voice','inbound',${person},
        ${number.id},${call.callSid},'ringing',${admission.hash},
        now()+make_interval(secs=>${ADMISSION_SECONDS}),${until},
        ${tx.json(jsonValue(phoneVoice(this.options, phone)))})`;
    return { id };
  }

  /** Ends a call whose time is up: a ring nobody took, or a stream that was lost. */
  expire(ws: string, id: string) {
    return inWorkspace(this.sql, ws, async (tx) => {
      await lockSchemaShared(tx, ws);
      await lockJobConfiguration(tx, ws);
      const row = await lockCall(tx, ws, id);
      if (!row) return;
      const [due] = await tx`select 1 from customer_conversations where id=${id}
        and ((status='ringing' and admission_expires_at<=now())
          or (status='open' and deadline+interval '1 minute'<=now()))`;
      if (!due) return;
      if (row.status === 'open')
        await this.close(tx, row, { outcome: 'failed', reason: 'stream_lost' });
      else if (row.direction === 'inbound') await this.close(tx, row, { outcome: 'missed' });
      else
        await this.close(tx, row, {
          outcome: 'failed',
          reason: row.provider_call_sid ? 'stream_lost' : 'dispatch_unconfirmed',
        });
    });
  }
}

const seconds = (row: AgentCallRow) =>
  row.started_at && row.ended_at
    ? Math.max(0, Math.round((+row.ended_at - +row.started_at) / 1000))
    : 0;

/** What an event keeps of a transcript. The call itself keeps all of it, for `history_read`. */
const EVENT_TRANSCRIPT_CHARS = 200_000;
function bounded(transcript: CustomerTranscript) {
  let left = EVENT_TRANSCRIPT_CHARS;
  const kept: { role: string; text: string; at: string }[] = [];
  for (const { role, text, at } of transcript.toReversed()) {
    left -= text.length;
    if (left < 0) break;
    kept.unshift({ role, text, at });
  }
  return kept;
}
