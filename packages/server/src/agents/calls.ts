import { randomUUID } from 'node:crypto';
import type { AgentDefinition, CustomerModel, CustomerOutcome } from '@retainer/shared';
import { readAction, resolveJobAction, submitJobAction } from '../assignment-runtime/actions.js';
import { checkLiveAuthority, lockJobAdmission } from '../assignment-runtime/authority.js';
import { endCallLease, openCallLease } from '../assignment-runtime/call-lease.js';
import { lockJobConfiguration, lockPlanRouting } from '../assignment-runtime/delivery.js';
import { assignmentAuthority, type EngineOptions } from '../assignment-runtime/engine.js';
import { answeringVersion, isLiveJob, isOnCall, lockJob } from '../assignment-runtime/state.js';
import type {
  AgentVersionRow,
  AssignmentLease,
  JobAction,
  JobAuthority,
  JobInput,
  JobView,
} from '../assignment-runtime/types.js';
import { cutoffs, phoneBudgetLeft, type RuntimeLimits } from '../channel-runtime/budget.js';
import { mintAdmission, phoneAdmission } from '../channel-runtime/credentials.js';
import { lockPhoneBudget } from '../channel-runtime/phone-lock.js';
import {
  type CallStatus,
  type CustomerDialer,
  CustomerSendRefused,
  voiceModel,
} from '../channel-runtime/provider.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { log } from '../log.js';
import { discardCallAudio } from '../recordings/service.js';
import { customerNumber } from '../records/phone-matches.js';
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
import { closeCall, expireCall, lockCall, settleDial } from './call-end.js';
import { answeringTrigger, startAnswering } from './inbound.js';
import type { HoldGrant, OutsideService } from './mail.js';
import { callAddress, lostNumber, type PhoneEnvelope, phoneEnvelope } from './phone.js';
import { jobRules } from './rules.js';
import { fitsCall, PHONE_SECONDS } from './speaker.js';
import { beginStart, Moved, untilStill } from './triggers.js';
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
/** Calls one person may make to a workspace's agents within an hour. */
const CALLS_PER_HOUR = 6;
/** How long an answered call may go unclaimed by the voice runtime. */
const ADMISSION_SECONDS = 60;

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
    await cutoffs(tx, workspaceId, seconds, options, direction);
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
  dispatch = async (
    lease: AssignmentLease,
    action: JobAction,
    _until?: number,
    hold?: HoldGrant,
  ): Promise<JobAction> => {
    const envelope = phoneEnvelope.parse(action.resolved_input);
    const ws = lease.workspaceId;
    try {
      if (hold)
        return await inWorkspace(this.sql, ws, (tx) =>
          hold(tx, async (inner) => {
            const { refused } = await this.grant(inner, lease, action, envelope);
            return refused ?? action;
          }),
        );
      const granted = await inWorkspace(this.sql, ws, (tx) =>
        this.grant(tx, lease, action, envelope),
      );
      return granted.refused ?? (await this.dial(ws, action.id, granted.call));
    } catch (error) {
      if (!(error instanceof SendRefused)) throw error;
      return refuseSend(this.sql, lease, action.id, error);
    }
  };

  private async grant(tx: Tx, lease: AssignmentLease, action: JobAction, envelope: PhoneEnvelope) {
    const ws = lease.workspaceId;
    await lockJobAdmission(tx, lease);
    const number = await agentNumber(tx, ws, envelope.numberId);
    if (!number) throw lostNumber(envelope.numberId);
    const [version] = await tx<
      { name: string; definition: AgentDefinition; now: string | null }[]
    >`select v.name,v.definition,
        live.definition#>>'{channels,phone,numberId}' as now from assignments j
      join agent_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
      join agents p on p.workspace_id=j.workspace_id and p.id=j.agent_id
      left join agent_versions live on live.workspace_id=p.workspace_id
        and live.id=${answeringVersion(tx)}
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
      select cause,cause_depth from assignment_runs where workspace_id=${ws} and id=${lease.runId}`;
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
    await tx`insert into customer_conversations(id,workspace_id,agent_id,agent_version_id,run_id, direction,caller_number,from_number_id,status,admission_hash,admission_expires_at,
        deadline,model,goal,assignment_id,assignment_action_id)
      values(${id},${ws},${job.agent_id},${job.version_id},${line.runId},'outbound',
        ${envelope.to},${envelope.numberId},'ringing',${admission.hash},
        now()+make_interval(secs=>${ring}),${until},
        ${tx.json(jsonValue(voiceModel(this.options.voice, phone.voice)))},${envelope.brief},${job.id},${action.id})`;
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
      const row = answer
        ? await this.called(tx, ws, call.id, answer.callSid)
        : await this.locked(tx, ws, call.id);
      if (row) await settleDial(tx, row);
      const [job] = await tx<{ state: string }[]>`select state from assignments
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
      const row = await this.locked(tx, ws, call.id);
      const address = callAddress(call.envelope);
      await lockAddress(tx, ws, address);
      if (row?.agent_id) await lockPlanRouting(tx, ws, row.agent_id);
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

  private async locked(tx: Tx, ws: string, id: string) {
    await lockSchemaShared(tx, ws);
    await lockJobConfiguration(tx, ws);
    return lockCall(tx, ws, id);
  }

  /** The call a callback names, with its SID kept if the dial's answer was lost. */
  private async called(tx: Tx, ws: string, id: string, callSid: string) {
    const row = await this.locked(tx, ws, id);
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
        await closeCall(tx, row, {
          outcome: STATUS_OUTCOME[status],
          ...(status === 'completed' && { reason: 'stream_lost' }),
        });
      else await settleDial(tx, row);
    });
  }

  /** Twilio heard a mailbox or a fax: hang up. The call then ends as `voicemail`. */
  async machine(ws: string, id: string, callSid: string) {
    const live = await inWorkspace(this.sql, ws, async (tx) => {
      const row = await this.called(tx, ws, id, callSid);
      if (!row || row.status === 'ended') return false;
      await settleDial(tx, row);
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
        set hangup_reason=coalesce(c.hangup_reason,'stopped') from assignments j
        where j.workspace_id=c.workspace_id and j.id=c.assignment_id and j.state='stopped'
          and c.workspace_id=${ws} and c.agent_id is not null and c.status in ('ringing','open')
          and ${'jobId' in stopped ? tx`j.id=${stopped.jobId}` : tx`j.agent_id=${stopped.planId}`}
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
      await expireCall(this.sql, ws, row.missed).catch((error: unknown) =>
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
    const planId = expected?.planId ?? answering?.agent_id ?? null;
    const [planned] = planId
      ? await tx<AgentVersionRow[]>`select v.* from agents p join agent_versions v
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
      await tx`insert into customer_conversations(id,workspace_id,agent_id,agent_version_id,assignment_id, direction,caller_number,from_number_id,provider_call_sid,status,
          admission_expires_at,deadline,model)
        values(${id},${ws},${jobId && planId},${jobId && (version?.id ?? null)},${jobId},
          'inbound',${person},${number.id},${call.callSid},'ringing',now(),now(),'{}')`;
      return { missed: id };
    };
    if (!version || !planId) return missed();
    const { phone: channel } = (version.definition as unknown as AgentDefinition).channels;
    // Without it the agent is paused, or has left the number.
    const phone =
      version.status === 'active' && channel?.numberId === number.id ? channel : undefined;

    let job: JobView | undefined;
    if (expected) {
      await lockPlanRouting(tx, ws, planId);
      job = await lockJob(tx, ws, expected.jobId);
      if (!job || !isLiveJob(job.state)) throw new Moved();
    } else if (answering) {
      const started = await startAnswering(tx, ws, {
        answering,
        version,
        sourceKind: 'phone',
        sourceId: call.callSid,
        at: new Date(),
        records,
        // Without a channel: what was said, if anything was, is what the call's own event tells.
        said: jsonValue({ callId: id, from: person, records, targets }) as JobInput,
        address,
      });
      if (!started) return missed();
      job = await lockJob(tx, ws, started.id);
    }
    if (!job) return missed();
    // It is on the line with somebody else, or its agent is paused.
    if (!phone || !bound || (await isOnCall(tx, job.id))) return missed(job.id);
    const maxSeconds = phone.maxSeconds ?? PHONE_SECONDS;
    if (!(await takePlace(tx, ws, maxSeconds, this.options, 'inbound'))) return missed(job.id);
    // Counted under the same lock, since they may call two of the numbers at once.
    const [recent] = await tx<{ calls: number }[]>`select count(*)::int as calls
      from customer_conversations where workspace_id=${ws} and direction='inbound'
        and provider_call_sid is not null and caller_number is not distinct from ${person}::text
        and created_at>=now()-interval '1 hour'`;
    if ((recent?.calls ?? 0) >= CALLS_PER_HOUR) return missed(job.id);
    const until = new Date(Date.now() + maxSeconds * 1000);
    // The member the version acts for, who may not be the one of the last run.
    const authority: JobAuthority = { ...assignmentAuthority(job, version), ...bound };
    // Its voice would tell what the member may no longer read.
    const able = await checkLiveAuthority(tx, ws, {
      ...job,
      version_id: version.id,
      authority,
    }).catch((error: unknown) => {
      if (error instanceof AppError && error.code === 'job_authority_lost') return null;
      throw error;
    });
    if (!able) return missed(job.id);
    const line = await openCallLease(tx, job, {
      versionId: version.id,
      authority,
      targets,
      until,
    });
    const admission = phoneAdmission(ws, id, call.callSid, this.options.authToken);
    await tx`insert into customer_conversations(id,workspace_id,agent_id,agent_version_id,run_id,assignment_id, direction,caller_number,from_number_id,provider_call_sid,status,admission_hash,
        admission_expires_at,deadline,model)
      values(${id},${ws},${planId},${version.id},${line.runId},${job.id},'inbound',${person},
        ${number.id},${call.callSid},'ringing',${admission.hash},
        now()+make_interval(secs=>${ADMISSION_SECONDS}),${until},
        ${tx.json(jsonValue(voiceModel(this.options.voice, phone.voice)))})`;
    return { id };
  }
}
