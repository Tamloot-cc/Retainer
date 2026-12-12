import { randomUUID } from 'node:crypto';
import {
  CUSTOMER_UNANSWERED,
  type CustomerOutcome,
  JOB_CALL_OPERATION,
  type JobActionResult,
  type JobEffectRequest,
  jobCallRequestSchema,
} from '@retainer/shared';
import { mintAdmission } from '../customer-agent-runtime/credentials.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import { reserveJobAction, resolveJobAction, submitJobAction } from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import { confirmJobCall } from '../job-runtime/calls.js';
import type { JobAction, JobLease, JobRules } from '../job-runtime/types.js';
import { log } from '../log.js';
import { logCustomerEvent } from '../memory/customer-event.js';
import { move } from '../recordings/moves.js';
import { findLiveRecord } from '../records/read.js';
import { requireObject } from '../records/service.js';
import { getSchema } from '../schema/compiled.js';
import { type ConversationRow, conversationVersion, customerActor, cutoffs } from './row.js';
import { callableNumbers, customerNumber, scopeOfCall } from './scope.js';
import {
  type CustomerAgents,
  type CustomerDialer,
  CustomerSendRefused,
  loadAgent,
  loadCustomerVersion,
} from './service.js';

/** Twilio's terminal call statuses (spec §6). */
export type CallStatus = 'completed' | 'busy' | 'no-answer' | 'failed' | 'canceled';

export const callStatusPath = '/customer-agents/hooks/twilio/status';
export const callDetectionPath = '/customer-agents/hooks/twilio/detection';

const statusOutcome: Record<CallStatus, CustomerOutcome> = {
  busy: 'busy',
  'no-answer': 'no_answer',
  canceled: 'canceled',
  failed: 'failed',
  // The phone was answered and no stream came.
  completed: 'failed',
};
const unansweredText: Partial<Record<CustomerOutcome, string>> = {
  no_answer: 'No answer.',
  busy: 'The line was busy.',
  voicemail: 'A mailbox answered.',
  canceled: 'The call was stopped before anyone answered.',
  failed: 'The call failed.',
};
/** An unanswered call has no conversation to summarize, so its event says what it was for. */
export const unansweredSummary = (outcome: CustomerOutcome, goal: string) =>
  `${unansweredText[outcome] ?? 'The call failed.'} The call was for: ${goal.slice(0, 300)}`;

export const isUnanswered = (outcome: CustomerOutcome) =>
  CUSTOMER_UNANSWERED.some((value) => value === outcome);

/** Audio of a mailbox is not kept. Maintenance then clears the discarded recording's parts. */
export async function discardCallAudio(tx: Tx, id: string) {
  await move(tx, id, ['open', 'sealed'], 'discarded');
}

/** Retainer's own reason for hanging up says more than Twilio's status. */
const hangupOutcome = { machine: 'voicemail', stopped: 'canceled' } as const;

/**
 * Ends a call no runtime is in: nobody answered, or its runtime was lost. The
 * caller holds the conversation row. Logs the event, which wakes the job.
 */
export async function endOutboundCall(tx: Tx, row: ConversationRow, reported: CustomerOutcome) {
  const outcome = row.hangup_reason ? hangupOutcome[row.hangup_reason] : reported;
  const finish = {
    outcome,
    summary: unansweredSummary(outcome, row.goal ?? ''),
    transcript: [],
  };
  const [ended] = await tx<ConversationRow[]>`update customer_conversations
    set status='ended',outcome=${outcome},finish=${tx.json(jsonValue(finish))},
      admission_hash=null,token_hash=null,ended_at=now()
    where id=${row.id} and status=${row.status} returning *`;
  if (!ended) return;
  const { definition } = await conversationVersion(tx, ended);
  await logCustomerEvent(tx, ended, definition, customerActor(ended, definition.name));
}

/** Stop commits before its hang-up, so a call that is only now known checks the job itself. */
export async function jobStopped(tx: Tx, jobId: string) {
  const [stopped] = await tx`select 1 from jobs where id=${jobId} and state='stopped'`;
  return !!stopped;
}

/** How long an unanswered call keeps another call to that number waiting. */
const RETRY_MINUTES = 60;
/** Minutes of the day's budget outbound calls leave to people calling in. */
const INBOUND_MINUTES = 30;

const callOperation = { kind: 'call', operation: JOB_CALL_OPERATION } as const;

export class OutboundCalls {
  constructor(
    private readonly sql: Sql,
    private readonly agents: CustomerAgents,
    private readonly deps: {
      dialer: CustomerDialer;
      /** The public origin Twilio calls back. */
      publicOrigin: string;
      rules: JobRules;
    },
  ) {}

  private get outbound() {
    return this.agents.options.outbound ?? { ringSeconds: 30, detection: true };
  }

  /** Reserves the action and stores the conversation, or refuses (spec §5). Dials nothing. */
  async enqueue(
    tx: Tx,
    lease: JobLease,
    request: JobEffectRequest,
    guard?: (tx: Tx) => Promise<void>,
  ): Promise<JobAction> {
    if (request.operation !== JOB_CALL_OPERATION)
      throw new AppError(403, 'job_tool_unavailable', 'this job operation has no approved adapter');
    const input = await this.callable(tx, lease, request.input);
    await guard?.(tx);
    let store: ((actionId: string) => Promise<unknown>) | undefined;
    const action = await reserveJobAction(tx, lease, {
      rules: this.deps.rules,
      intent: request.intent,
      operation: callOperation,
      input: request.input,
      refuse: async () => {
        const admitted = await this.room(tx, lease, input);
        if (typeof admitted === 'string') return admitted;
        store = admitted;
        return null;
      },
    });
    await store?.(action.id);
    return action;
  }

  /** A person authorized another attempt at a call whose outcome is Unknown. */
  async retry(tx: Tx, lease: JobLease, action: JobAction): Promise<JobAction> {
    const input = await this.callable(tx, lease, (action.request as { input: unknown }).input);
    if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;
    // Read without a lock: this transaction holds the job, which is locked after a conversation.
    const [stored] =
      await tx`select 1 from customer_conversations where job_action_id=${action.id}`;
    if (stored) return action;
    const admitted = await this.room(tx, lease, input);
    if (typeof admitted !== 'string') {
      await admitted(action.id);
      return action;
    }
    await tx`update jobs set send_count=greatest(send_count-1,0) where id=${lease.jobId}`;
    const [refused] = await tx<JobAction[]>`update job_actions set status='failed',
      error_code=${admitted},finished_at=clock_timestamp() where id=${action.id} returning *`;
    return refused ?? action;
  }

  /** The record a call names, checked against the job's live grant. */
  private async callable(tx: Tx, lease: JobLease, request: unknown) {
    const input = jobCallRequestSchema.parse(request);
    await lockJobAdmission(tx, lease);
    const schema = await getSchema(tx, lease.workspaceId);
    const object = requireObject(schema, input.object);
    const { authority } = await admitJob(tx, lease, callOperation);
    const grant = authority.calls;
    if (
      !grant ||
      object.isEvent ||
      !authority.records.some(
        (entry) => entry.operation === 'records.get' && entry.objectTypeId === object.id,
      )
    )
      throw forbidden('the plan may not read the record it calls');
    const record = await findLiveRecord(tx, lease.workspaceId, schema, input.id);
    if (record.object_type_id !== object.id)
      throw new AppError(404, 'not_found', `no ${object.name} has this ID`);
    return { ...input, schema, grant, record };
  }

  /**
   * Why a call cannot be placed now, or how to store its conversation once its
   * action exists (spec §5). Both happen under the lock this takes.
   */
  private async room(
    tx: Tx,
    lease: JobLease,
    input: Awaited<ReturnType<OutboundCalls['callable']>>,
  ): Promise<string | ((actionId: string) => Promise<unknown>)> {
    const { schema, grant, record } = input;
    // Calls in and out take their places under one lock. Inbound calls wait
    // for it at most a second, so nothing slow runs while it is held.
    await tx`select pg_advisory_xact_lock(17236, 0)`;
    const voice = this.agents.options.voice;
    const agent = await loadAgent(tx, grant.agentId, true).catch((error: unknown) => {
      if (error instanceof AppError && error.status === 404) return undefined;
      throw error;
    });
    if (!voice || !agent?.active_version_id || agent.pause_reason) return 'call_agent_unavailable';
    const version = await loadCustomerVersion(tx, agent.active_version_id);
    const { definition } = version;
    if (
      !definition.voice.outboundGreeting ||
      (await this.agents.invalidVersion(tx, lease.workspaceId, version))
    )
      return 'call_agent_unavailable';
    // The operator assigns and removes numbers under the lock held here.
    const [from] = await tx`select id from customer_numbers where id=${grant.numberId}
      and provider='twilio' and unassigned_at is null`;
    if (!from) return 'call_number_unavailable';

    const numbers = await callableNumbers(tx, lease.workspaceId, schema, definition, record.id);
    const asked = input.number === undefined ? null : customerNumber(input.number);
    const to =
      input.number === undefined
        ? numbers.length === 1
          ? numbers[0]
          : undefined
        : numbers.find((number) => number === asked);
    if (!to)
      return numbers.length > 1 && input.number === undefined
        ? 'call_number_ambiguous'
        : 'call_no_number';

    const [recent] = await tx`select 1 from customer_conversations
      where workspace_id=${lease.workspaceId} and caller_number=${to} and channel='voice' and (
        (status='open' and deadline>now())
        or (status='ringing' and least(deadline,admission_expires_at)>now())
        or (direction='outbound' and provider_call_sid is not null
          and outcome in ('no_answer','busy','voicemail','failed')
          and ended_at>now()-${RETRY_MINUTES}*interval '1 minute')) limit 1`;
    if (recent) return 'call_too_soon';

    const ring = this.outbound.ringSeconds + 30;
    const seconds = ring + definition.voice.maxSeconds;
    const limits = this.agents.options.limits;
    const [used] = await tx<{ seconds: string }[]>`
      select retainer_customer_phone_seconds()::text as seconds`;
    if (Number(used?.seconds ?? 0) + seconds > (limits?.deploymentCallMinutes ?? 1200) * 60)
      return 'calls_busy';
    const minutes = limits?.callMinutes ?? 120;
    const places = limits?.simultaneousCalls ?? 3;
    try {
      // One place and part of the day stay free for people calling in.
      await cutoffs(tx, lease.workspaceId, 'voice', seconds, {
        limits: {
          ...limits,
          simultaneousCalls: Math.max(1, places - 1),
          callMinutes: minutes - Math.min(INBOUND_MINUTES, minutes / 4),
        },
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'customer_call_limit') return 'calls_busy';
      throw error;
    }
    const [job] = await tx<{ focus: string | null }[]>`
      select focus_record_id as focus from jobs where id=${lease.jobId}`;
    const scope = await scopeOfCall(
      tx,
      lease.workspaceId,
      schema,
      definition,
      record.id,
      job?.focus ?? null,
    );
    const voiceName = definition.voice.voice;
    const model =
      voiceName && voice.voices?.includes(voiceName)
        ? { ...voice.model, voice: voiceName }
        : voice.model;
    return (actionId: string) => tx`insert into customer_conversations
      (id,workspace_id,agent_id,version_id,channel,direction,caller_number,status,
       admission_expires_at,deadline,model,scope,called_record_id,from_number_id,goal,job_id,job_action_id)
      values(${randomUUID()},${lease.workspaceId},${agent.id},${version.id},'voice','outbound',${to},'ringing',
        now()+make_interval(secs=>${ring}),now()+make_interval(secs=>${seconds}),
        ${tx.json(model)},${tx.json(jsonValue(scope))},${record.id},${grant.numberId},
        ${input.goal},${lease.jobId},${actionId})`;
  }

  /**
   * Hands a reserved call to the provider, once (spec §6). The submission
   * commits before the request leaves, so a lost answer leaves the action
   * Unknown and never dials again.
   */
  async dispatch(lease: JobLease, actionId: string): Promise<JobActionResult['status']> {
    const ring = this.outbound.ringSeconds + 30;
    const voice = this.agents.options.voice;
    const prepared = await inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      await lockSchemaShared(tx, lease.workspaceId);
      // The conversation is locked before the job, as the end of a call locks them.
      const row = await this.lockCall(tx, actionId);
      const action = await submitJobAction(tx, lease, actionId);
      if (!action.dispatchGranted || !action.dispatch_nonce) return action.status;
      // A reservation left too long gave up its place, and another call may have it.
      const [number] = await tx<{ number: string }[]>`select n.number from customer_numbers n
        join customer_conversations c on c.workspace_id=n.workspace_id and c.from_number_id=n.id
        where c.id=${row?.id ?? null} and c.status='ringing' and c.admission_expires_at>clock_timestamp()
          and n.unassigned_at is null`;
      if (!voice || !number || !row?.caller_number) {
        await tx`update customer_conversations set status='ended',outcome='failed',ended_at=now()
          where id=${row?.id ?? null} and status='ringing'`;
        await resolveJobAction(tx, lease.workspaceId, actionId, action.dispatch_nonce, {
          status: 'failed',
          errorCode: 'call_expired',
        });
        return 'failed';
      }
      const admission = mintAdmission(lease.workspaceId, row.id);
      const { definition } = await conversationVersion(tx, row);
      await tx`update customer_conversations set admission_hash=${admission.hash},
        admission_expires_at=now()+make_interval(secs=>${ring}),
        deadline=now()+make_interval(secs=>${ring + definition.voice.maxSeconds}) where id=${row.id}`;
      return {
        row,
        nonce: action.dispatch_nonce,
        from: number.number,
        to: row.caller_number,
        admission: admission.token,
        maxSeconds: definition.voice.maxSeconds,
        origin: voice.origin,
      };
    });
    if (typeof prepared === 'string') return prepared;
    const { row, nonce } = prepared;
    const stream = new URL('/twilio', prepared.origin);
    stream.protocol = 'wss:';
    let answer: { callSid: string } | CustomerSendRefused | undefined;
    try {
      answer = await this.deps.dialer.place({
        from: prepared.from,
        to: prepared.to,
        stream: { url: stream.href, id: row.id, admission: prepared.admission },
        callbacks: {
          status: this.callback(callStatusPath, row),
          ...(this.outbound.detection && { detection: this.callback(callDetectionPath, row) }),
        },
        ringSeconds: this.outbound.ringSeconds,
        maxSeconds: prepared.maxSeconds,
      });
    } catch (error) {
      if (error instanceof CustomerSendRefused) answer = error;
    }
    const settled = await inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      await lockSchemaShared(tx, lease.workspaceId);
      const current = await this.lockCall(tx, actionId);
      if (answer instanceof CustomerSendRefused) {
        // No phone rang, so there is no event and the run hears of it now.
        await tx`update customer_conversations set status='ended',outcome='failed',ended_at=now(),
          admission_hash=null where id=${row.id} and status='ringing'`;
        const action = await resolveJobAction(tx, lease.workspaceId, actionId, nonce, {
          status: 'failed',
          errorCode: answer.code ? `twilio_${answer.code}` : 'call_refused',
        });
        return { status: action.status, hangUp: undefined };
      }
      if (!answer) {
        const action = await resolveJobAction(tx, lease.workspaceId, actionId, nonce, {
          status: 'unknown',
          errorCode: 'dispatch_unconfirmed',
        });
        return { status: action.status, hangUp: undefined };
      }
      await tx`update customer_conversations set provider_call_sid=coalesce(provider_call_sid,${answer.callSid})
        where id=${row.id}`;
      if (current) await confirmJobCall(tx, { ...current, provider_call_sid: answer.callSid });
      // The job may have been stopped while Twilio was answering.
      return {
        status: 'done' as const,
        hangUp:
          current?.hangup_reason || (await jobStopped(tx, lease.jobId))
            ? answer.callSid
            : undefined,
      };
    });
    if (settled.hangUp) await this.end(settled.hangUp);
    return settled.status;
  }

  private async lockCall(tx: Tx, actionId: string) {
    const [row] = await tx<ConversationRow[]>`select * from customer_conversations
      where job_action_id=${actionId} for no key update`;
    return row;
  }

  private callback(path: string, row: Pick<ConversationRow, 'id' | 'workspace_id'>) {
    const url = new URL(path, this.deps.publicOrigin);
    url.searchParams.set('workspace', row.workspace_id);
    url.searchParams.set('conversation', row.id);
    return url.href;
  }

  /** Tries twice. A call Twilio would not end still ends at its time limit. */
  private async end(callSid: string) {
    await this.deps.dialer
      .end(callSid)
      .catch(() => this.deps.dialer.end(callSid))
      .catch((error: unknown) =>
        log.error(`Hanging up a job's call failed: ${(error as Error).message}`),
      );
  }

  /** Ends the live calls of jobs a person stopped. Their status callbacks settle them. */
  async hangUp(workspace: string, jobs: { jobId: string } | { planId: string }) {
    const calls = await inWorkspace(
      this.sql,
      workspace,
      (tx) => tx<{ provider_call_sid: string | null }[]>`
        update customer_conversations c set hangup_reason=coalesce(c.hangup_reason,'stopped')
        from jobs j where j.workspace_id=c.workspace_id and j.id=c.job_id and j.state='stopped'
          and c.workspace_id=${workspace} and c.status in ('ringing','open')
          and ${'jobId' in jobs ? tx`j.id=${jobs.jobId}` : tx`j.plan_id=${jobs.planId}`}
        returning c.provider_call_sid`,
    );
    await Promise.all(
      calls.flatMap((call) => (call.provider_call_sid ? [this.end(call.provider_call_sid)] : [])),
    );
  }

  /** Twilio's signed report that a call is over. An open call is finished by its runtime. */
  status(workspace: string, id: string, callSid: string, status: CallStatus) {
    return inWorkspace(this.sql, workspace, async (tx) => {
      const row = await this.callbackCall(tx, workspace, id, callSid);
      if (!row) return;
      // Ending the call confirms its action too, under the locks a delivery takes first.
      if (row.status === 'ringing') await endOutboundCall(tx, row, statusOutcome[status]);
      else await confirmJobCall(tx, row);
    });
  }

  /** Twilio heard a mailbox or a fax: hang up. The call then ends as `voicemail`. */
  async machine(workspace: string, id: string, callSid: string) {
    const live = await inWorkspace(this.sql, workspace, async (tx) => {
      const row = await this.callbackCall(tx, workspace, id, callSid);
      if (!row || !['ringing', 'open'].includes(row.status)) return false;
      await confirmJobCall(tx, row);
      await tx`update customer_conversations set hangup_reason=coalesce(hangup_reason,'machine')
        where id=${id}`;
      await discardCallAudio(tx, id);
      return true;
    });
    if (live) await this.end(callSid);
  }

  /** The conversation a callback names, with its call SID stored if the dial's answer was lost. */
  private async callbackCall(tx: Tx, workspace: string, id: string, callSid: string) {
    await lockSchemaShared(tx, workspace);
    const [row] = await tx<ConversationRow[]>`select * from customer_conversations
      where id=${id} and direction='outbound' for no key update`;
    if (!row || (row.provider_call_sid && row.provider_call_sid !== callSid)) return;
    if (!row.provider_call_sid)
      await tx`update customer_conversations set provider_call_sid=${callSid} where id=${id}`;
    return { ...row, provider_call_sid: callSid };
  }
}
