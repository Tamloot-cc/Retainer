import { randomUUID } from 'node:crypto';
import {
  CUSTOMER_UNANSWERED,
  type CustomerOutcome,
  JOB_CALL_OPERATION,
  type JobActionResult,
  type JobEffectRequest,
  jobCallRequestSchema,
  type VoiceAgentDefinition,
} from '@retainer/shared';
import { agentGoal } from '../db/agent-work.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import {
  refuseReservedSend,
  reserveJobAction,
  resolveJobAction,
  submitJobAction,
} from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import { confirmJobCall } from '../job-runtime/calls.js';
import { familyScope, requireFamilyRecord } from '../job-runtime/family-fence.js';
import type { JobAction, JobLease, JobRules, SendRefusal } from '../job-runtime/types.js';
import { log } from '../log.js';
import { logCustomerEvent } from '../memory/customer-event.js';
import { discardRow } from '../recordings/service.js';
import type { RecordingRow } from '../recordings/types.js';
import { findLiveRecord } from '../records/read.js';
import { requireObject } from '../records/service.js';
import { getSchema } from '../schema/compiled.js';
import { cutoffs, phoneBudgetLeft } from '../voice-agent-runtime/budget.js';
import { mintAdmission } from '../voice-agent-runtime/credentials.js';
import { lockPhoneBudget } from '../voice-agent-runtime/phone-lock.js';
import { memberChoices } from './definition.js';
import { fitsOutboundPrompt } from './prompt-budget.js';
import { sameVoiceAccountUse } from './publication-scope.js';
import { type ConversationRow, conversationVersion, customerActor, voiceModel } from './row.js';
import { callableNumbers, customerNumber, scopeOfCall } from './scope.js';
import {
  type CustomerDialer,
  CustomerSendRefused,
  loadAgent,
  loadCustomerVersion,
  type VoiceAgents,
} from './service.js';
import { compileCustomerSession } from './session.js';

/** Twilio's terminal call statuses (spec §6). */
export const CALL_STATUSES = ['completed', 'busy', 'no-answer', 'failed', 'canceled'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

export const callStatusPath = '/voice-agents/hooks/twilio/status';
export const callDetectionPath = '/voice-agents/hooks/twilio/detection';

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

/** Audio of a mailbox is not kept: its recording is discarded and its stored parts are erased. */
export async function discardCallAudio(tx: Tx, id: string) {
  const [recording] = await tx<RecordingRow[]>`select * from recordings
    where id=${id} and source='call' and status in ('open','sealed') for update`;
  if (recording) await discardRow(tx, recording);
}

/**
 * A call that ended in a mailbox keeps nothing it heard: no audio, and no action
 * input or output, where the agent may have written it. Its brief goes as well.
 * An action still running is settled here, so its answer is never written.
 */
export async function forgetMailbox(tx: Tx, id: string) {
  await discardCallAudio(tx, id);
  await tx`update customer_action_calls set input='{}',
    result=jsonb_build_object('outcome',coalesce(result->>'outcome','unknown'))
    where conversation_id=${id}`;
  await tx`update customer_conversations set brief=null where id=${id}`;
}

/** Retainer's own reason for hanging up says more than Twilio's status. */
const hangupOutcome = { machine: 'voicemail', stopped: 'canceled' } as const;

/** Gives up the place of a call that never left Retainer. No phone rang, so nothing is logged. */
const releaseCall = (tx: Tx, id: string | null) =>
  tx`update customer_conversations set status='ended',outcome='failed',ended_at=now(),admission_hash=null
    where id=${id} and status='ringing'`;

/**
 * Ends a call no runtime is in: nobody answered, or its runtime was lost. The
 * caller holds the conversation row. Logs the event, which wakes the job.
 */
export async function endOutboundCall(tx: Tx, row: ConversationRow, reported: CustomerOutcome) {
  const [undialed] = await tx`select 1 from job_actions
    where id=${row.job_action_id} and dispatch_state='reserved'`;
  if (undialed) {
    await releaseCall(tx, row.id);
    return;
  }
  const outcome = row.hangup_reason ? hangupOutcome[row.hangup_reason] : reported;
  if (outcome === 'voicemail') await forgetMailbox(tx, row.id);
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

const callOperation = { kind: 'call', operation: JOB_CALL_OPERATION } as const;

export class OutboundCalls {
  constructor(
    private readonly sql: Sql,
    private readonly agents: VoiceAgents,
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
    return refuseReservedSend(tx, action, admitted);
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
    const family = await familyScope(tx, lease);
    if (family) requireFamilyRecord(family, input.id, true);
    const record = await findLiveRecord(tx, lease.workspaceId, schema, input.id);
    if (record.object_type_id !== object.id)
      throw new AppError(404, 'not_found', `no ${object.name} has this ID`);
    return { ...input, schema, grant, record, principal: authority.principalUserId };
  }

  /**
   * Why a call cannot be placed now, or how to store its conversation once its
   * action exists (spec §5). Both happen under the lock this takes.
   */
  private async room(
    tx: Tx,
    lease: JobLease,
    input: Awaited<ReturnType<OutboundCalls['callable']>>,
  ): Promise<SendRefusal | ((actionId: string) => Promise<unknown>)> {
    const { schema, grant, record } = input;
    const workspace = lease.workspaceId;
    const voice = this.agents.options.voice;
    const callable = async (locked: boolean) => {
      const agent = await loadAgent(tx, grant.agentId, locked).catch((error: unknown) => {
        if (error instanceof AppError && error.status === 404) return undefined;
        throw error;
      });
      return agent?.pause_reason ? undefined : agent?.active_version_id;
    };
    const versionId = await callable(false);
    if (!voice || !versionId) return 'call_agent_unavailable';
    const version = await loadCustomerVersion(tx, versionId);
    const { definition } = version;
    if (Object.values(version.contracts.owners).some(({ id }) => id !== input.principal))
      return 'call_agent_unavailable';
    if (
      Object.keys(version.contracts.owners).length &&
      versionId !== grant.voiceVersionId &&
      grant.voiceVersionId
    ) {
      const reviewed = await loadCustomerVersion(tx, grant.voiceVersionId);
      if (!sameVoiceAccountUse(reviewed, version)) return 'call_agent_unavailable';
    }
    if (
      !definition.voice.outboundGreeting ||
      (await this.agents.invalidVersion(tx, workspace, version))
    )
      return 'call_agent_unavailable';

    const numbers = await callableNumbers(tx, workspace, schema, definition, record.id);
    const asked = input.number === undefined ? undefined : customerNumber(input.number);
    const matches =
      input.number === undefined ? numbers : numbers.filter((number) => number === asked);
    if (matches.length > 1) return 'call_number_ambiguous';
    const [to] = matches;
    if (!to) return 'call_no_number';
    // Check before charging a send or dialing. The CRM brief is fitted when the person answers.
    const prompt = compileCustomerSession(
      definition,
      version.contracts.tools,
      await memberChoices(tx, schema, definition),
      'voice',
      { number: to, matches: 1 },
      '[]',
      [],
      new Date(),
      voiceModel(voice, definition),
      false,
      false,
      'UTC',
      await agentGoal(tx, workspace, grant.agentId),
      { goal: input.goal, opening: input.opening, person: record.label },
    );
    if (!(await fitsOutboundPrompt(prompt))) return 'call_prompt_too_long';
    const [job] = await tx<{ focus: string | null }[]>`
      select focus_record_id as focus from jobs where id=${lease.jobId}`;
    const focus = job?.focus ?? null;
    const scope = await scopeOfCall(tx, workspace, schema, definition, record.id, focus);

    // Calls in and out take their places under one lock. Inbound calls wait for it
    // at most a second, so the slow checks come first and only what may have changed
    // is read again under it.
    await lockPhoneBudget(tx);
    if ((await callable(true)) !== versionId) return 'call_agent_unavailable';
    // The operator assigns and removes numbers under the lock held here.
    const [from] = await tx`select id from customer_numbers where id=${grant.numberId}
      and provider='twilio' and unassigned_at is null`;
    if (!from) return 'call_number_unavailable';

    // A call lasts minutes, so a day covers every live one and the wait after a miss.
    const [recent] = await tx`select 1 from customer_conversations
      where workspace_id=${workspace} and caller_number=${to} and channel='voice'
        and created_at>now()-interval '1 day' and (
        (status='open' and deadline>now())
        or (status='ringing' and least(deadline,admission_expires_at)>now())
        or (direction='outbound' and provider_call_sid is not null
          and outcome in ('no_answer','busy','voicemail','failed')
          and ended_at>now()-${RETRY_MINUTES}*interval '1 minute')) limit 1`;
    if (recent) return 'call_too_soon';

    const ring = this.outbound.ringSeconds + 30;
    const seconds = ring + definition.voice.maxSeconds;
    const { options } = this.agents;
    if (!(await phoneBudgetLeft(tx, seconds, options))) return 'calls_busy';
    try {
      await cutoffs(tx, workspace, 'voice', seconds, options, 'outbound');
    } catch (error) {
      if (error instanceof AppError && error.code === 'customer_call_limit') return 'calls_busy';
      throw error;
    }
    return (actionId: string) => tx`insert into customer_conversations
      (id,workspace_id,agent_id,version_id,channel,direction,caller_number,status,
       admission_expires_at,deadline,model,scope,called_record_id,from_number_id,goal,job_id,job_action_id)
      values(${randomUUID()},${workspace},${grant.agentId},${version.id},'voice','outbound',${to},'ringing',
        now()+make_interval(secs=>${ring}),now()+make_interval(secs=>${seconds}),
        ${tx.json(voiceModel(voice, definition))},${tx.json(jsonValue(scope))},${record.id},${grant.numberId},
        ${input.goal},${lease.jobId},${actionId})`;
  }

  /** The number or the family may have been corrected since the call was reserved. */
  private async stillCallable(
    tx: Tx,
    lease: JobLease,
    row: ConversationRow,
    definition: VoiceAgentDefinition,
  ) {
    if (!row.called_record_id) return false;
    const [live] = await tx`select 1 from records where workspace_id=${lease.workspaceId}
      and id=${row.called_record_id} and deleted_at is null and merged_into_id is null`;
    if (!live) return false;
    try {
      const family = await familyScope(tx, lease);
      if (family) requireFamilyRecord(family, row.called_record_id, true);
    } catch (error) {
      if (error instanceof AppError && error.status === 403) return false;
      throw error;
    }
    const schema = await getSchema(tx, lease.workspaceId);
    const numbers = await callableNumbers(
      tx,
      lease.workspaceId,
      schema,
      definition,
      row.called_record_id,
    );
    return numbers.some((number) => number === row.caller_number);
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
      if (!action.dispatchGranted || !action.dispatch_nonce) {
        // The action was canceled first, as when the call it replaces turned out to have rung.
        if (action.status === 'failed' && action.dispatch_state === 'reserved')
          await releaseCall(tx, row?.id ?? null);
        return action.status;
      }
      // A reservation left too long gave up its place, and another call may have it.
      const [number] = await tx<{ number: string }[]>`select n.number from customer_numbers n
        join customer_conversations c on c.workspace_id=n.workspace_id and c.from_number_id=n.id
        where c.id=${row?.id ?? null} and c.status='ringing' and c.admission_expires_at>clock_timestamp()
          and n.unassigned_at is null`;
      const version =
        voice && number && row?.caller_number ? await conversationVersion(tx, row) : undefined;
      if (
        !version ||
        !voice ||
        !number ||
        !row?.caller_number ||
        !(await this.stillCallable(tx, lease, row, version.definition))
      ) {
        await releaseCall(tx, row?.id ?? null);
        await resolveJobAction(tx, lease.workspaceId, actionId, action.dispatch_nonce, {
          status: 'failed',
          errorCode: version ? 'call_recipient_changed' : 'call_expired',
        });
        return 'failed';
      }
      const admission = mintAdmission(lease.workspaceId, row.id);
      const { definition } = version;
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
        await releaseCall(tx, row.id);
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
