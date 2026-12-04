import { randomUUID } from 'node:crypto';
import {
  type Actor,
  type CustomerAgentDefinition,
  type CustomerChannel,
  type CustomerFinish,
  type CustomerModel,
  type CustomerTranscript,
  sameActor,
} from '@retainer/shared';
import { isRuntimeCredential } from '../agent-runtime/tokens.js';
import type { Caller } from '../caller.js';
import {
  customerUnauthorized,
  mintAdmission,
  mintConversation,
  phoneAdmission,
  readAdmission,
  readConversation,
  verifyCustomerSecret,
} from '../customer-agent-runtime/credentials.js';
import { lockPhoneIngress } from '../customer-agent-runtime/phone-lock.js';
import { admitStaff, type StaffBinding } from '../db/platform-admin.js';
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
import { memberCanWrite } from '../routine-runtime/admission.js';
import { getSchema } from '../schema/compiled.js';
import { stableJson } from '../stable-json.js';
import { requireDefinition } from './definition.js';
import {
  type CustomerScope,
  customerNumber,
  prepareBrief,
  previousTurns,
  resolveScope,
} from './scope.js';
import {
  type CustomerAgents,
  type CustomerAuthority,
  loadAgent,
  loadCustomerVersion,
  requireCustomerWrite,
} from './service.js';
import { compileCustomerSession } from './session.js';

export type Slot = { start: string; end: string; accountOwner: string };
export type ConversationRow = {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  version_id: string | null;
  preview_by: Actor | null;
  preview_definition: CustomerAgentDefinition | null;
  tester_person_id: string | null;
  tester_staff: StaffBinding | null;
  channel: CustomerChannel;
  caller_number: string | null;
  status: 'ringing' | 'open' | 'ended' | 'logged' | 'log_failed' | 'missed';
  admission_hash: string | null;
  token_hash: string | null;
  admission_expires_at: Date;
  deadline: Date;
  model: CustomerModel;
  scope: CustomerScope | null;
  slots: Record<string, Slot>;
  text_history: CustomerTranscript;
  turns: number;
  started_at: Date | null;
  ended_at: Date | null;
  finish: CustomerFinish | null;
  event_id: string | null;
  created_at: Date;
};

export async function lockConversation(tx: Tx, id: string) {
  const [row] = await tx<
    ConversationRow[]
  >`select * from customer_conversations where id = ${id} for no key update`;
  if (!row) throw customerUnauthorized();
  return row;
}

export function conversationVersion(tx: Tx, row: ConversationRow) {
  if (row.preview_definition)
    return Promise.resolve({
      definition: row.preview_definition,
      contracts: { tools: {}, owners: {} } satisfies CustomerAuthority,
    });
  if (!row.version_id) throw new Error('Conversation has no version');
  return loadCustomerVersion(tx, row.version_id);
}

/** Whether recording maintenance owns the call's event logging. */
export async function callRecordingLogsEvent(tx: Tx, id: string) {
  const [recording] = await tx<
    { status: string }[]
  >`select status from recordings where id = ${id} and source = 'call'`;
  return !!recording && ['sealed', 'joined', 'failed', 'discarded'].includes(recording.status);
}

export const customerActor = (row: ConversationRow, name: string): Actor => ({
  type: 'agent',
  id: row.agent_id ?? row.id,
  name,
  via: `customer_agent:${row.version_id ?? 'preview'}:${row.id}`,
});

async function cutoffs(
  tx: Tx,
  workspace: string,
  channel: CustomerChannel,
  seconds: number,
  options: CustomerAgents['options'],
) {
  await tx`select pg_advisory_xact_lock(17235, hashtext(${workspace}))`;
  const [usage] = await tx<{ active: number; seconds: number; replies: number }[]>`
    select count(*) filter (where (status = 'open' and deadline > now())
        or (status = 'ringing' and least(deadline, admission_expires_at) > now()))::int as active,
      coalesce(sum(greatest(0, extract(epoch from (
        case when ended_at is not null then ended_at
          when status = 'ringing' and admission_expires_at <= now() then created_at
          else deadline end - greatest(created_at, date_trunc('day', now(), 'UTC')))))),0)::int as seconds,
      coalesce(sum(turns) filter (where created_at >= date_trunc('day', now(), 'UTC')),0)::int as replies
    from customer_conversations where workspace_id = ${workspace} and channel = ${channel}
      and created_at >= date_trunc('day', now(), 'UTC') - interval '1 day'
      and greatest(created_at, deadline, ended_at) >= date_trunc('day', now(), 'UTC')`;
  if (
    channel === 'voice' &&
    ((usage?.active ?? 0) >= (options.limits?.simultaneousCalls ?? 3) ||
      (usage?.seconds ?? 0) + seconds > (options.limits?.callMinutes ?? 120) * 60)
  )
    throw new AppError(429, 'customer_call_limit', 'The workspace call limit has been reached');
  if (channel === 'text' && (usage?.replies ?? 0) >= (options.limits?.replies ?? 500))
    throw new AppError(429, 'customer_reply_limit', 'The workspace reply limit has been reached');
}

export class CustomerConversations {
  constructor(readonly agents: CustomerAgents) {}

  private async admit(
    tx: Tx,
    workspace: string,
    channel: CustomerChannel,
    definition: CustomerAgentDefinition,
    inputs: {
      agent?: string;
      version?: string;
      tester?: Caller;
      phone?: { lineId: string; callSid: string; key: string };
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
    let model = runtime.model;
    const voice = definition.voice.voice;
    if (channel === 'voice' && voice && this.agents.options.voice?.voices?.includes(voice)) {
      model = { ...model, voice };
    }
    await tx`insert into customer_conversations
      (id,workspace_id,agent_id,version_id,line_id,provider_call_sid,preview_by,preview_definition,tester_person_id,tester_staff,
       channel,caller_number,status,admission_hash,admission_expires_at,deadline,model,turns)
      values (${id},${workspace},${inputs.agent ?? null},${inputs.version ?? null},
       ${inputs.phone?.lineId ?? null},${inputs.phone?.callSid ?? null},
       ${inputs.tester ? tx.json(inputs.tester.actor) : null},
       ${inputs.tester ? tx.json(jsonValue(definition)) : null},${inputs.tester?.person?.id ?? null},
       ${inputs.tester?.staff ? tx.json(inputs.tester.staff) : null},
       ${channel},${inputs.number},'ringing',${admission.hash},now()+interval '60 seconds',
       now()+make_interval(secs=>${seconds}),${tx.json(model)},${Number(channel === 'text')})`;
    return { id, admission: admission.token, origin: runtime.origin };
  }

  preview(
    caller: Caller,
    definition: CustomerAgentDefinition,
    channel: CustomerChannel,
    input: {
      number?: string;
      conversationId?: string;
    },
  ) {
    requireCustomerWrite(caller);
    if (caller.actor.type !== 'user') throw forbidden('A person must start the preview');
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
    definition: CustomerAgentDefinition,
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
      token_hash = null, finish = null, ended_at = null, outcome = null, turns = turns + 1
      where id = ${id} and status = 'ended'`;
    return { id, admission: admission.token, origin: runtime.origin };
  }

  /** Called by trusted ingress. Publication and admission serialize on the agent row. */
  async admitPublished(
    workspace: string,
    agentId: string,
    channel: CustomerChannel,
    rawNumber?: string,
  ) {
    const result = await inWorkspace(this.agents.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      const agent = await loadAgent(tx, agentId, true);
      if (!agent.active_version_id || agent.pause_reason) return { paused: true } as const;
      const version = await loadCustomerVersion(tx, agent.active_version_id);
      const invalid = await this.agents.invalidVersion(tx, workspace, version);
      if (invalid) {
        await tx`update customer_agents set pause_reason = ${invalid}, updated_at = now() where id = ${agentId}`;
        return { paused: true } as const;
      }
      return this.admit(tx, workspace, channel, version.definition, {
        agent: agentId,
        version: version.id,
        number: customerNumber(rawNumber),
      });
    });
    if ('paused' in result)
      throw new AppError(
        409,
        'customer_agent_paused',
        'The customer agent is paused or unpublished',
      );
    return result;
  }

  /** Only the verified Twilio webhook calls this. A retry keeps the original workspace. */
  async admitPhone(call: { to: string; from?: string; callSid: string; key: string }) {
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
          join customer_agent_lines l on l.workspace_id = c.workspace_id and l.id = c.line_id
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
          join customer_agent_lines l on l.workspace_id = n.workspace_id and l.number_id = n.id
          where n.number = ${call.to} and n.provider = 'twilio' and n.unassigned_at is null
            and l.detached_at is null`;
        if (!line) return null;
        const agent = await loadAgent(tx, line.agent_id, true);
        if (!agent.active_version_id) return null;
        const version = await loadCustomerVersion(tx, agent.active_version_id);
        const number = customerNumber(call.from);
        const invalid =
          agent.pause_reason ?? (await this.agents.invalidVersion(tx, workspace, version));
        if (invalid && !agent.pause_reason) {
          await tx`update customer_agents set pause_reason = ${invalid}, updated_at = now()
            where id = ${agent.id}`;
        }
        if (!invalid && runtime?.origin.startsWith('https://')) {
          const [usage] = await tx<{ recent: number; reserved: string }[]>`
            select (select count(*)::int from customer_conversations
              where provider_call_sid is not null and caller_number is not distinct from ${number}::text
                and created_at >= now() - interval '1 hour') as recent,
              retainer_customer_phone_seconds()::text as reserved`;
          if (
            usage &&
            usage.recent < 6 &&
            Number(usage.reserved) + version.definition.voice.maxSeconds <=
              (this.agents.options.limits?.deploymentCallMinutes ?? 1200) * 60
          ) {
            try {
              return await this.admit(tx, workspace, 'voice', version.definition, {
                agent: agent.id,
                version: version.id,
                number,
                phone: { lineId: line.id, callSid: call.callSid, key: call.key },
              });
            } catch (error) {
              if (!(error instanceof AppError) || error.code !== 'customer_call_limit') throw error;
            }
          }
        }
        const finish: CustomerFinish = { outcome: 'missed', summary: '', transcript: [] };
        const [missed] = await tx<ConversationRow[]>`insert into customer_conversations
          (workspace_id, agent_id, version_id, line_id, provider_call_sid, channel, caller_number,
           status, admission_expires_at, deadline, ended_at, model, outcome, finish)
          values (${workspace}, ${agent.id}, ${version.id}, ${line.id}, ${call.callSid}, 'voice',
            ${number}, 'ended', now(), now(), now(), '{}', 'missed', ${tx.json(jsonValue(finish))})
          returning *`;
        if (!missed) throw new Error('Missed call insertion returned no row');
        await logCustomerEvent(
          tx,
          missed,
          version.definition,
          customerActor(missed, version.definition.name),
        );
        return null;
      });
    });
    return admitted.catch((error: unknown) => {
      // A lock timeout rolls back the admission. The caller can retry.
      if ((error as { code?: string }).code === '55P03') return null;
      throw error;
    });
  }

  async claim(
    id: string,
    admission: string,
    runtimeCredential: string | undefined,
    signal?: AbortSignal,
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
        row.admission_expires_at <= new Date() ||
        row.deadline <= new Date() ||
        !(row.channel === 'voice' ? voice : text)
      )
        throw customerUnauthorized();
      await this.admitTester(tx, row);
      const { definition, contracts } = await conversationVersion(tx, row);
      const schema = await getSchema(tx, row.workspace_id);
      if (row.tester_person_id)
        await tx`select set_config('app.user_id', ${row.tester_person_id}, true)`;
      const prepared = await tx
        .savepoint(async (savepoint) => {
          const bounded = savepoint as unknown as Tx;
          if (row.channel === 'voice') await bounded`set local statement_timeout = '250ms'`;
          const scope =
            row.scope ??
            (await resolveScope(bounded, row.workspace_id, schema, definition, row.caller_number));
          const brief = await prepareBrief(
            bounded,
            schema,
            definition,
            scope,
            row.caller_number,
            row.agent_id,
          );
          if (row.channel === 'voice') {
            if (text) await bounded`set local statement_timeout = default`;
            else await bounded`set local statement_timeout = '800ms'`;
          }
          return { scope, brief };
        })
        .catch((error: unknown) => {
          if (row.channel !== 'voice' || (error as { code?: string }).code !== '57014') throw error;
          return { scope: row.scope, brief: '[]' };
        });
      const history =
        row.channel === 'text'
          ? [...(await previousTurns(tx, row.agent_id, row.caller_number)), ...row.text_history]
          : [];
      const tools = row.preview_by
        ? (await this.agents.checkInTransaction(tx, row.workspace_id, definition)).contracts
        : contracts.tools;
      const session = compileCustomerSession(
        definition,
        tools,
        row.channel,
        prepared.brief,
        history,
        row.deadline,
        row.model,
        row.channel === 'voice' &&
          !row.preview_by &&
          definition.voice.record &&
          !!this.agents.options.speechAvailable,
        !!row.preview_by,
      );
      const ensureTime = () => {
        if (signal?.aborted || (row.channel === 'voice' && Date.now() >= voiceDeadline))
          throw new AppError(503, 'customer_claim_timeout', 'The runtime could not start in time');
      };
      ensureTime();
      const token = mintConversation(credential.workspaceId, id);
      const [claimed] = await tx<{ id: string }[]>`update customer_conversations
        set status = 'open', started_at = clock_timestamp(), admission_hash = null,
          token_hash = ${token.hash}, scope = ${prepared.scope && tx.json(jsonValue(prepared.scope))}
        where id = ${id} and status = 'ringing' and least(deadline,admission_expires_at) > clock_timestamp()
        returning id`;
      if (!claimed) throw customerUnauthorized();
      ensureTime();
      return { token: token.token, turn: row.turns, session };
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
  ) {
    const credential = readConversation(token, id);
    return inWorkspace(this.agents.sql, credential.workspaceId, async (tx) => {
      await lockSchemaShared(tx, credential.workspaceId);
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
        const textHistory =
          row.preview_by && row.channel === 'text'
            ? [...row.text_history, ...result.transcript].slice(-24)
            : row.text_history;
        const [ended] = await tx<ConversationRow[]>`update customer_conversations
        set status = 'ended', ended_at = now(), text_history = ${tx.json(jsonValue(textHistory))}, finish = ${tx.json(jsonValue(result))}, outcome = ${result.outcome}
        where id = ${id} and status = 'open' returning *`;
        if (!ended) throw customerUnauthorized();
        if (result.usage)
          await tx`insert into ai_usage
        (workspace_id,kind,customer_conversation_id,attempt,model,input_tokens,output_tokens,
         cache_read_tokens,cache_write_tokens,usage,partial)
        values (${row.workspace_id},'customer_agent',${id},greatest(1,${row.turns}),${row.model.model},${result.usage.inputTokens},
         ${result.usage.outputTokens},0,0,${tx.json({
           ...result.usage,
           channel: row.channel,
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
         })},${result.outcome === 'failed'})`;
        const { definition } = await conversationVersion(tx, ended);
        const eventId =
          ended.preview_by || (await callRecordingLogsEvent(tx, id))
            ? null
            : await logCustomerEvent(tx, ended, definition, customerActor(ended, definition.name));
        return { outcome: result.outcome, eventId };
      },
      true,
    );
  }
}
