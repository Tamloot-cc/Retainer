import { randomUUID } from 'node:crypto';
import {
  type CustomerChannel,
  type CustomerFinish,
  sameActor,
  type VoiceAgentDefinition,
} from '@retainer/shared';
import { isRuntimeCredential } from '../agent-runtime/tokens.js';
import type { Caller } from '../caller.js';
import { agentGoal } from '../db/agent-work.js';
import { memberCanWrite } from '../db/member-write.js';
import { admitStaff } from '../db/platform-admin.js';
import {
  inWorkspace,
  inWorkspaceTransaction,
  jsonValue,
  lockSchemaShared,
  type Tx,
} from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { logCustomerEvent } from '../memory/customer-event.js';
import { lockPerson } from '../memory/profiles.js';
import { customerNumber } from '../records/phone-matches.js';
import { getSchema } from '../schema/compiled.js';
import { stableJson } from '../stable-json.js';
import { cutoffs, phoneBudgetLeft } from '../voice-agent-runtime/budget.js';
import {
  customerUnauthorized,
  mintAdmission,
  mintConversation,
  phoneAdmission,
  readAdmission,
  readConversation,
  verifyCustomerSecret,
} from '../voice-agent-runtime/credentials.js';
import { lockPhoneIngress } from '../voice-agent-runtime/phone-lock.js';
import { fitOutboundBrief } from '../voice-agent-runtime/prompt-budget.js';
import { voiceModel } from '../voice-agent-runtime/provider.js';
import { workspaceZone } from '../voice-agent-runtime/times.js';
import { recordUsage } from '../voice-agent-runtime/usage.js';
import { memberChoices, requireDefinition } from './definition.js';
import { closeLineConversation, lineJob, lineTranscript } from './lines.js';
import { tryLogMissedCustomerEvent } from './missed.js';
import { forgetMailbox, isUnanswered, jobStopped, unansweredSummary } from './outbound.js';
import {
  type ConversationRow,
  callRecordingLogsEvent,
  conversationVersion,
  customerActor,
  isLineText,
  lockConversation,
} from './row.js';
import { prepareBrief, previousTurns, resolveScope } from './scope.js';
import {
  loadAgent,
  loadCustomerVersion,
  requireCustomerWrite,
  type VoiceAgents,
} from './service.js';
import { compileCustomerSession } from './session.js';

export {
  type ConversationRow,
  callRecordingLogsEvent,
  conversationVersion,
  customerActor,
  lockConversation,
  type Slot,
} from './row.js';

export class CustomerConversations {
  constructor(readonly agents: VoiceAgents) {}

  private async admit(
    tx: Tx,
    workspace: string,
    channel: CustomerChannel,
    definition: VoiceAgentDefinition,
    inputs: {
      agent?: string;
      version?: string;
      tester?: Caller;
      phone?: { callSid: string; key: string };
      /** A public web link's line. */
      lineId?: string;
      number: string | null;
    },
  ) {
    const runtime = this.agents.options[channel];
    if (!runtime)
      throw new AppError(
        503,
        'customer_runtime_unavailable',
        'This customer runtime is unavailable',
      );
    const seconds = channel === 'voice' ? definition.voice.maxSeconds : 180;
    await cutoffs(tx, workspace, channel, seconds, this.agents.options);
    if (inputs.tester?.staff) await admitStaff(tx, inputs.tester);
    const id = randomUUID();
    const admission = inputs.phone
      ? phoneAdmission(workspace, id, inputs.phone.callSid, inputs.phone.key)
      : mintAdmission(workspace, id);
    const { voice } = this.agents.options;
    const model =
      channel === 'voice' && voice ? voiceModel(voice, definition.voice.voice) : runtime.model;
    await tx`insert into customer_conversations
      (id,workspace_id,agent_id,version_id,line_id,provider_call_sid,preview_by,preview_definition,tester_person_id,tester_staff,
       channel,caller_number,status,admission_hash,admission_expires_at,deadline,model,turns)
      values (${id},${workspace},${inputs.agent ?? null},${inputs.version ?? null},
       ${inputs.lineId ?? null},${inputs.phone?.callSid ?? null},
       ${inputs.tester ? tx.json(inputs.tester.actor) : null},
       ${inputs.tester ? tx.json(jsonValue(definition)) : null},${inputs.tester?.person?.id ?? null},
       ${inputs.tester?.staff ? tx.json(inputs.tester.staff) : null},
       ${channel},${inputs.number},'ringing',${admission.hash},now()+interval '60 seconds',
       now()+make_interval(secs=>${seconds}),${tx.json(model)},${Number(channel === 'text')})`;
    return {
      id,
      admission: admission.token,
      ...('origin' in runtime && { origin: runtime.origin }),
    };
  }

  preview(
    caller: Caller,
    definition: VoiceAgentDefinition,
    channel: CustomerChannel,
    input: {
      number?: string;
      conversationId?: string;
    },
  ) {
    requireCustomerWrite(caller);
    // An agent may try the typed test for the member it works for. Only a person can speak.
    if (caller.actor.type !== 'user' && (channel === 'voice' || !caller.person || caller.apiKey))
      throw forbidden('A person must start the preview');
    return inWorkspace(
      this.agents.sql,
      caller.workspaceId,
      async (tx) => {
        await lockSchemaShared(tx, caller.workspaceId);
        if (!caller.staff && this.agents.options.accounts) await lockPerson(tx, caller);
        requireDefinition(await this.agents.checkInTransaction(tx, caller.workspaceId, definition));
        const number = customerNumber(input.number);
        if (input.number && !number)
          throw new AppError(422, 'invalid_phone', 'Enter an international phone number');
        if (channel === 'text' && input.conversationId) {
          const resumed = await this.continuePreview(
            tx,
            caller,
            definition,
            input.conversationId,
            number,
          );
          if (resumed) return resumed;
        }
        const schema = await getSchema(tx, caller.workspaceId);
        const scope = await resolveScope(tx, caller.workspaceId, schema, definition, number);
        if (number && !scope.some((record) => record.matched))
          throw notFound('matching visible customer');
        const admission = await this.admit(tx, caller.workspaceId, channel, definition, {
          tester: caller,
          number,
        });
        await tx`update customer_conversations set scope = ${tx.json(jsonValue(scope))} where id = ${admission.id}`;
        return admission;
      },
      caller.person?.id,
    );
  }

  private async continuePreview(
    tx: Tx,
    caller: Caller,
    definition: VoiceAgentDefinition,
    id: string,
    number: string | null,
  ) {
    const runtime = this.agents.options.text;
    if (!runtime)
      throw new AppError(503, 'customer_runtime_unavailable', 'The text runtime is unavailable');
    await cutoffs(tx, caller.workspaceId, 'text', 0, this.agents.options);
    const [prior] = await tx<
      ConversationRow[]
    >`select * from customer_conversations where id = ${id}
      and preview_by is not null and channel = 'text' for no key update`;
    if (
      !prior?.preview_by ||
      !sameActor(prior.preview_by, caller.actor) ||
      stableJson(prior.tester_staff) !== stableJson(caller.staff ?? null) ||
      prior.caller_number !== number ||
      stableJson(prior.preview_definition) !== stableJson(definition)
    )
      throw notFound('customer preview');
    if (caller.staff) await admitStaff(tx, caller);
    if (prior.status !== 'ended')
      throw new AppError(409, 'customer_reply_pending', 'A preview reply is still running');
    if (
      !prior.ended_at ||
      Date.now() - +prior.ended_at > 3_600_000 ||
      prior.created_at.toISOString().slice(0, 10) !== new Date().toISOString().slice(0, 10)
    )
      return;
    const admission = mintAdmission(caller.workspaceId, id);
    await tx`update customer_conversations set status = 'ringing', admission_hash = ${admission.hash},
      admission_expires_at = now() + interval '60 seconds', deadline = now() + interval '180 seconds',
      token_hash = null, finish = null, brief = null, ended_at = null, outcome = null, turns = turns + 1
      where id = ${id} and status = 'ended'`;
    return {
      id,
      admission: admission.token,
      ...('origin' in runtime && { origin: runtime.origin }),
    };
  }

  /** Called by trusted ingress. Publication and admission serialize on the agent row. */
  async admitPublished(
    workspace: string,
    agentId: string,
    channel: CustomerChannel,
    rawNumber?: string,
    lineId?: string,
  ) {
    const result = await inWorkspace(this.agents.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      const agent = await loadAgent(tx, agentId, true);
      if (lineId) {
        // Detaching serializes with admission on the line row.
        const [line] = await tx`select id from voice_agent_lines where id = ${lineId}
          and agent_id = ${agentId} and detached_at is null for share`;
        if (!line) return { paused: true } as const;
      }
      if (
        !agent.active_version_id ||
        agent.pause_reason ||
        agent.channels_off.includes(channel === 'voice' ? 'phone' : 'whatsapp')
      )
        return { paused: true } as const;
      const version = await loadCustomerVersion(tx, agent.active_version_id);
      const invalid = await this.agents.invalidVersion(tx, workspace, version);
      if (invalid) {
        await tx`update voice_agents set pause_reason = ${invalid}, updated_at = now() where id = ${agentId}`;
        return { paused: true } as const;
      }
      return this.admit(tx, workspace, channel, version.definition, {
        agent: agentId,
        version: version.id,
        number: customerNumber(rawNumber),
        ...(lineId && { lineId }),
      });
    });
    if ('paused' in result)
      throw new AppError(409, 'voice_agent_paused', 'The voice agent is paused or unpublished');
    return result;
  }

  /** Only the verified Twilio webhook calls this. A retry keeps the original workspace. */
  async admitPhone(call: {
    to: string;
    from?: string | undefined;
    callSid: string;
    key: string;
    /** A WhatsApp call reaches only a number the operator registered as a WhatsApp sender. */
    whatsapp?: boolean;
  }) {
    const admitted = this.agents.sql.begin(async (transaction) => {
      const tx = transaction as unknown as Tx;
      const destination = async () => {
        const [route] = await tx<{ workspace: string | null }[]>`
          select retainer_customer_phone_workspace(${call.to}, ${call.callSid}) as workspace`;
        return route?.workspace;
      };
      const workspace = await destination();
      if (!workspace) return null;
      await lockPhoneIngress(tx, workspace);
      // Assignment might have changed while we waited for the workspace.
      if ((await destination()) !== workspace) return null;
      return inWorkspaceTransaction(tx, workspace, async () => {
        const runtime = this.agents.options.voice;
        const [prior] = await tx<(ConversationRow & { dialed: string; retired: boolean })[]>`
          select c.*, n.number as dialed,
            (n.unassigned_at is not null or l.detached_at is not null) as retired
          from customer_conversations c
          join voice_agent_lines l on l.workspace_id = c.workspace_id and l.id = c.line_id
          join customer_numbers n on n.workspace_id = l.workspace_id and n.id = l.number_id
          where c.provider_call_sid = ${call.callSid}`;
        if (prior) {
          if (
            prior.dialed !== call.to ||
            prior.retired ||
            !runtime ||
            prior.status !== 'ringing' ||
            Math.min(+prior.deadline, +prior.admission_expires_at) <= Date.now()
          )
            return null;
          const admission = phoneAdmission(workspace, prior.id, call.callSid, call.key);
          return admission.hash === prior.admission_hash
            ? { id: prior.id, admission: admission.token, origin: runtime.origin }
            : null;
        }

        const [line] = await tx<{ id: string; agent_id: string }[]>`
          select l.id, l.agent_id from customer_numbers n
          join voice_agent_lines l on l.workspace_id = n.workspace_id and l.number_id = n.id
          where n.number = ${call.to} and n.provider = 'twilio' and n.unassigned_at is null
            and l.detached_at is null and (n.whatsapp or ${!call.whatsapp})`;
        if (!line) return null;
        const agent = await loadAgent(tx, line.agent_id, true);
        if (!agent.active_version_id) return null;
        const version = await loadCustomerVersion(tx, agent.active_version_id);
        const number = customerNumber(call.from);
        const invalid =
          agent.pause_reason ?? (await this.agents.invalidVersion(tx, workspace, version));
        if (invalid && !agent.pause_reason) {
          await tx`update voice_agents set pause_reason = ${invalid}, updated_at = now()
            where id = ${agent.id}`;
        }
        if (
          !invalid &&
          !agent.channels_off.includes('phone') &&
          runtime?.origin.startsWith('https://')
        ) {
          const [usage] = await tx<{ recent: number }[]>`
            select count(*)::int as recent from customer_conversations
              where provider_call_sid is not null and direction = 'inbound' and caller_number is not distinct from ${number}::text
                and created_at >= now() - interval '1 hour'`;
          if (
            usage &&
            usage.recent < 6 &&
            (await phoneBudgetLeft(tx, version.definition.voice.maxSeconds, this.agents.options))
          ) {
            try {
              return await this.admit(tx, workspace, 'voice', version.definition, {
                agent: agent.id,
                version: version.id,
                number,
                lineId: line.id,
                phone: { callSid: call.callSid, key: call.key },
              });
            } catch (error) {
              if (!(error instanceof AppError) || error.code !== 'customer_call_limit') throw error;
            }
          }
        }
        const finish: CustomerFinish = { outcome: 'missed', summary: '', transcript: [] };
        const [missed] = await tx<{ id: string }[]>`insert into customer_conversations
          (workspace_id, agent_id, version_id, line_id, provider_call_sid, channel, caller_number,
           status, admission_expires_at, deadline, ended_at, model, outcome, finish)
          values (${workspace}, ${agent.id}, ${version.id}, ${line.id}, ${call.callSid}, 'voice',
            ${number}, 'ended', now(), now(), now(), '{}', 'missed', ${tx.json(jsonValue(finish))})
          returning id`;
        if (!missed) throw new Error('Missed call insertion returned no row');
        return { missed: { workspace, id: missed.id } };
      });
    });
    const result = await admitted.catch((error: unknown) => {
      // A lock timeout rolls back the admission. The caller can retry.
      if ((error as { code?: string }).code === '55P03') return null;
      throw error;
    });
    if (result && 'missed' in result && result.missed) {
      const { workspace, id } = result.missed;
      await tryLogMissedCustomerEvent(this.agents.sql, workspace, id);
      return null;
    }
    return result && 'admission' in result ? result : null;
  }

  async claim(
    id: string,
    admission: string,
    runtimeCredential: string | undefined,
    signal?: AbortSignal,
    /** The call Twilio's signed stream names. */
    callSid?: string,
  ) {
    const voice = isRuntimeCredential(this.agents.options.voice?.secret, runtimeCredential);
    const text = isRuntimeCredential(this.agents.options.text?.secret, runtimeCredential);
    if (!voice && !text) throw customerUnauthorized();
    const credential = readAdmission(admission, id);
    // Leave time for the response on the voice runtime's one-second budget.
    const voiceDeadline = Date.now() + 800;
    return inWorkspace(this.agents.sql, credential.workspaceId, async (tx) => {
      if (voice && !text) await tx`set local statement_timeout = '800ms'`;
      await lockSchemaShared(tx, credential.workspaceId);
      const row = await lockConversation(tx, id);
      verifyCustomerSecret(row.admission_hash, credential.secret);
      if (
        row.status !== 'ringing' ||
        row.hangup_reason ||
        (row.job_id && (await jobStopped(tx, row.job_id))) ||
        (callSid && row.provider_call_sid && row.provider_call_sid !== callSid) ||
        row.admission_expires_at <= new Date() ||
        row.deadline <= new Date() ||
        !(row.channel === 'voice' ? voice : text)
      )
        throw customerUnauthorized();
      await this.admitTester(tx, row);
      const { definition, contracts } = await conversationVersion(tx, row);
      // A call that rang is given its full length from the moment it is answered.
      if (row.direction === 'outbound')
        row.deadline = new Date(Date.now() + definition.voice.maxSeconds * 1000);
      const [called] = row.called_record_id
        ? await tx<{ label: string | null; opening: string | null }[]>`
            select r.label, a.request #>> '{input,opening}' as opening
            from job_actions a left join records r on r.id = ${row.called_record_id} and r.deleted_at is null
            where a.id = ${row.job_action_id} and a.workspace_id = ${row.workspace_id}`
        : [];
      const schema = await getSchema(tx, row.workspace_id);
      const timeZone = await workspaceZone(tx, row.workspace_id);
      if (row.tester_person_id)
        await tx`select set_config('app.user_id', ${row.tester_person_id}, true)`;
      let scope = row.scope;
      const prepared = await tx
        .savepoint(async (savepoint) => {
          const bounded = savepoint as unknown as Tx;
          if (row.channel === 'voice') await bounded`set local statement_timeout = '250ms'`;
          scope ??= await resolveScope(
            bounded,
            row.workspace_id,
            schema,
            definition,
            row.caller_number,
          );
          const brief = await prepareBrief(
            bounded,
            schema,
            definition,
            scope,
            // A call is for one person. Others may share the number, so only the history
            // on that call's own records is given to it.
            row.direction === 'outbound' ? null : row.caller_number,
            row.agent_id,
            timeZone,
          );
          if (row.channel === 'voice') {
            if (text) await bounded`set local statement_timeout = default`;
            else await bounded`set local statement_timeout = '800ms'`;
          }
          return { brief, matches: scope.filter(({ matched }) => matched).length };
        })
        .catch((error: unknown) => {
          if (row.channel !== 'voice' || (error as { code?: string }).code !== '57014') throw error;
          return { brief: '[]', matches: null };
        });
      const line = isLineText(row) ? await lineJob(tx, row) : undefined;
      const history =
        row.channel !== 'text'
          ? []
          : line?.task === 'close'
            ? (await lineTranscript(tx, row.id, undefined, 250)).slice(-250)
            : [
                ...(await previousTurns(tx, row.agent_id, row.caller_number)),
                ...(line?.task === 'reply'
                  ? (await lineTranscript(tx, row.id, line.message.id, 24)).slice(-24)
                  : row.text_history),
              ];
      const tools = row.preview_by
        ? (await this.agents.checkInTransaction(tx, row.workspace_id, definition)).contracts
        : contracts.tools;
      const [members, work] = await Promise.all([
        memberChoices(tx, schema, definition),
        agentGoal(tx, row.workspace_id, row.agent_id),
      ]);
      const compile = (brief: string) =>
        compileCustomerSession(
          definition,
          tools,
          members,
          row.channel,
          { number: row.caller_number, matches: prepared.matches },
          brief,
          history,
          row.deadline,
          row.model,
          row.channel === 'voice' &&
            !row.preview_by &&
            definition.voice.record &&
            !!this.agents.options.speechAvailable,
          !!row.preview_by,
          timeZone,
          work,
          row.goal === null
            ? undefined
            : {
                goal: row.goal,
                opening: called?.opening?.trim(),
                person: called?.label ?? null,
              },
        );
      if (row.channel === 'voice')
        prepared.brief = await fitOutboundBrief(
          compile,
          prepared.brief,
          row.direction === 'inbound',
        );
      const session = compile(prepared.brief);
      const ensureTime = () => {
        if (signal?.aborted || (row.channel === 'voice' && Date.now() >= voiceDeadline))
          throw new AppError(503, 'customer_claim_timeout', 'The runtime could not start in time');
      };
      ensureTime();
      const token = mintConversation(credential.workspaceId, id);
      const [claimed] = await tx<{ id: string }[]>`update customer_conversations
        set status = 'open', admission_hash = null, deadline = ${row.deadline},
          provider_call_sid = coalesce(provider_call_sid, ${callSid ?? null}),
          started_at = ${line ? tx`coalesce(started_at, clock_timestamp())` : tx`clock_timestamp()`},
          token_hash = ${token.hash}, scope = ${scope && tx.json(jsonValue(scope))},
          brief = ${line?.task === 'close' ? tx`brief` : tx.json(JSON.parse(prepared.brief))}
        where id = ${id} and status = 'ringing' and least(deadline,admission_expires_at) > clock_timestamp()
        returning id`;
      if (!claimed) throw customerUnauthorized();
      // Recovery tells a job the runtime received from one it never saw.
      if (line?.task === 'reply')
        await tx`update customer_messages set claimed_at = clock_timestamp()
          where id = ${line.message.id} and status = 'processing'`;
      ensureTime();
      return { token: token.token, turn: row.turns, session, ...(line && { line }) };
    });
  }

  async admitTester(tx: Tx, row: ConversationRow) {
    if (!row.preview_by) return;
    if (row.tester_staff) {
      await admitStaff(tx, { workspaceId: row.workspace_id, staff: row.tester_staff });
    } else if (row.tester_person_id) {
      if (!(await memberCanWrite(tx, row.workspace_id, row.tester_person_id)))
        throw customerUnauthorized();
    } else if (row.preview_by.type === 'user') {
      const [writer] = await tx<{ live: boolean }[]>`select retainer_recording_writer(
        ${row.workspace_id}, ${`key:${row.preview_by.id}`}) as live`;
      if (!writer?.live) throw customerUnauthorized();
    }
  }

  withToken<T>(
    id: string,
    token: string,
    operation: (tx: Tx, row: ConversationRow) => Promise<T>,
    finish = false,
    beforeConversationLock?: (tx: Tx, workspace: string) => Promise<void>,
  ) {
    const credential = readConversation(token, id);
    return inWorkspace(this.agents.sql, credential.workspaceId, async (tx) => {
      await lockSchemaShared(tx, credential.workspaceId);
      await beforeConversationLock?.(tx, credential.workspaceId);
      const row = await lockConversation(tx, id);
      verifyCustomerSecret(row.token_hash, credential.secret);
      if (
        row.deadline.getTime() + (finish ? 60_000 : 0) <= Date.now() ||
        (!finish && row.status !== 'open')
      )
        throw customerUnauthorized();
      await this.admitTester(tx, row);
      if (row.tester_person_id)
        await tx`select set_config('app.user_id', ${row.tester_person_id}, true)`;
      const result = await operation(tx, row);
      if (!finish && row.deadline.getTime() <= Date.now()) throw customerUnauthorized();
      return result;
    });
  }

  finish(id: string, token: string, result: CustomerFinish, channel?: CustomerChannel) {
    return this.withToken(
      id,
      token,
      async (tx, row) => {
        if (channel && row.channel !== channel) throw customerUnauthorized();
        if (row.finish) return { outcome: row.finish.outcome, eventId: row.event_id };
        if (row.status !== 'open') throw customerUnauthorized();
        if (isLineText(row)) {
          // A message job answers through its reply route; only a close finishes.
          if ((await lineJob(tx, row)).task !== 'close') throw customerUnauthorized();
          // Each message's usage was recorded with its reply; this is the summary's.
          await recordUsage(tx, row, result.usage, { partial: result.outcome === 'failed' });
          const eventId = await closeLineConversation(tx, row, result);
          return { outcome: result.outcome, eventId };
        }
        // Twilio heard a mailbox, whatever the runtime made of it. No audio is kept.
        if (row.direction === 'outbound') {
          if (row.hangup_reason === 'machine') result = { ...result, outcome: 'voicemail' };
          if (result.outcome === 'voicemail') await forgetMailbox(tx, id);
          if (isUnanswered(result.outcome) || (result.outcome === 'failed' && !result.summary))
            result = {
              ...result,
              summary: unansweredSummary(result.outcome, row.goal ?? ''),
            };
          if (result.outcome === 'voicemail')
            result = {
              ...result,
              transcript: [],
              // The backend model may have repeated what it heard.
              ...(result.trace && {
                trace: result.trace.map((entry) =>
                  entry.type === 'handoff' ? { ...entry, text: '' } : entry,
                ),
              }),
            };
        }
        const { definition } = await conversationVersion(tx, row);
        // The lookup was too slow for the greeting. The event still finds its person.
        const scope =
          row.scope ??
          (row.preview_by || row.direction === 'outbound'
            ? null
            : await resolveScope(
                tx,
                row.workspace_id,
                await getSchema(tx, row.workspace_id),
                definition,
                row.caller_number,
              ));
        const textHistory =
          row.preview_by && row.channel === 'text'
            ? [...row.text_history, ...result.transcript].slice(-24)
            : row.text_history;
        const [ended] = await tx<ConversationRow[]>`update customer_conversations
        set status = 'ended', ended_at = now(), text_history = ${tx.json(jsonValue(textHistory))}, finish = ${tx.json(jsonValue(result))}, outcome = ${result.outcome},
          scope = ${scope && tx.json(jsonValue(scope))}
        where id = ${id} and status = 'open' returning *`;
        if (!ended) throw customerUnauthorized();
        await recordUsage(tx, row, result.usage, {
          partial: result.outcome === 'failed',
          ...(row.channel === 'voice'
            ? {
                seconds: Math.max(
                  0,
                  Math.round(
                    (+(ended.ended_at ?? ended.deadline) - +(row.started_at ?? row.created_at)) /
                      1000,
                  ),
                ),
              }
            : { replies: 1 }),
        });
        const eventId =
          ended.preview_by ||
          (result.outcome !== 'voicemail' && (await callRecordingLogsEvent(tx, id)))
            ? null
            : await logCustomerEvent(tx, ended, definition, customerActor(ended, definition.name));
        return { outcome: result.outcome, eventId };
      },
      true,
    );
  }
}
