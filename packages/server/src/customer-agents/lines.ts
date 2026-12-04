import type { CustomerFinish, CustomerLineJob, CustomerTranscript } from '@retainer/shared';
import { mintAdmission } from '../customer-agent-runtime/credentials.js';
import type { Sql } from '../db/client.js';
import {
  inWorkspace,
  inWorkspaceTransaction,
  jsonValue,
  lockSchemaShared,
  type Tx,
} from '../db/tx.js';
import { AppError } from '../errors.js';
import { log } from '../log.js';
import { logCustomerEvent } from '../memory/customer-event.js';
import {
  type ConversationRow,
  conversationVersion,
  customerActor,
  cutoffs,
  lockConversation,
} from './row.js';
import { customerNumber } from './scope.js';
import {
  type CustomerAgentOptions,
  type CustomerAgents,
  type CustomerLineDriver,
  type CustomerMessageSender,
  loadAgent,
  loadCustomerVersion,
} from './service.js';

export type { CustomerLineDriver, CustomerMessageSender } from './service.js';

/** What the webhook and the reply route need from the API's conversations. */
type LineApi = {
  agents: Pick<CustomerAgents, 'invalidVersion'>;
  withToken<T>(
    id: string,
    token: string,
    operation: (tx: Tx, row: ConversationRow) => Promise<T>,
  ): Promise<T>;
};

/** How long a message conversation stays open without a new message (spec §5.4). */
export const QUIET_MS = 60 * 60_000;
/** WhatsApp answers only within 24 hours of the customer's last message; 23 leaves room. */
const REPLY_WINDOW_MS = 23 * 60 * 60_000;
const RESPONSE_ATTEMPTS = 3;
const SENDER_MESSAGES_PER_HOUR = 30;
const REPLY_SECONDS = 180;
const CLOSE_SECONDS = 120;

export type MessageStatus =
  | 'queued'
  | 'processing'
  | 'reply_ready'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'uncertain'
  | 'expired';

type MessageRow = {
  id: string;
  conversation_id: string;
  status: MessageStatus;
  text: string | null;
  reply: string | null;
  attachment: boolean;
  received_at: Date;
  due_at: Date;
  response_attempts: number;
  delivery_attempts: number;
};

/** A provider refusal: `retry` when it was only a rate limit, so the stored reply may be sent again. */
export class CustomerSendRefused extends Error {
  constructor(
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
  }
}

export type LineReply = {
  status: 'reply_ready' | 'failed' | 'uncertain' | 'expired';
  text?: string | undefined;
  usage?: { inputTokens: number; outputTokens: number } | undefined;
};

const isLineText = (row: Pick<ConversationRow, 'line_id' | 'channel'>) =>
  !!row.line_id && row.channel === 'text';

/** The conversation so far, from its messages, oldest first. */
export async function lineTranscript(tx: Tx, id: string): Promise<CustomerTranscript> {
  const rows = await tx<
    {
      text: string | null;
      reply: string | null;
      status: MessageStatus;
      received_at: Date;
      replied_at: Date;
    }[]
  >`select text, reply, status, received_at, due_at as replied_at from customer_messages
    where conversation_id = ${id} order by received_at, id`;
  const transcript: CustomerTranscript = [];
  for (const row of rows) {
    transcript.push({
      role: 'customer',
      text: (row.text ?? '[attachment]').slice(0, 8000),
      at: row.received_at.toISOString(),
    });
    if (row.reply && ['sending', 'sent', 'uncertain'].includes(row.status))
      transcript.push({
        role: 'agent',
        text: row.reply.slice(0, 8000),
        at: row.replied_at.toISOString(),
      });
  }
  return transcript.slice(-250);
}

/** What the claimed runtime should do: answer the message being processed, or close. */
export async function lineJob(tx: Tx, row: ConversationRow): Promise<CustomerLineJob> {
  const [message] = await tx<MessageRow[]>`select * from customer_messages
    where conversation_id = ${row.id} and status = 'processing'`;
  if (!message) return { task: 'close' };
  return {
    task: 'reply',
    message: {
      id: message.id,
      text: message.text ?? '',
      attached: message.attachment,
      receivedAt: message.received_at.toISOString(),
    },
  };
}

/**
 * WhatsApp messages to a customer agent's number (spec §5.4). The webhook
 * stores each message once, then the inbox answers one sender's messages in
 * order. Each answer and each close is one job of the agent runtime.
 */
export class CustomerLines {
  constructor(
    private readonly sql: Sql,
    private readonly options: Pick<CustomerAgentOptions, 'text' | 'limits'>,
    private readonly deps: { send?: CustomerMessageSender; driver?: CustomerLineDriver },
    /** The API's conversations, for the webhook and the runtime's reply. */
    private readonly conversations?: LineApi,
  ) {}

  get available() {
    return !!this.deps.send && !!this.deps.driver?.deliverCustomer && !!this.options.text;
  }

  private api() {
    if (!this.conversations) throw new Error('Customer lines need the API conversations');
    return this.conversations;
  }

  /** Called only by the verified webhook. Returns where the message went, or null. */
  async receive(message: {
    to: string;
    from: string;
    sid: string;
    body: string;
    media: number;
  }): Promise<{ workspace: string; conversation: string } | null> {
    const to = customerNumber(message.to);
    const from = customerNumber(message.from);
    if (!to || !from) return null;
    return this.sql.begin(async (transaction) => {
      const tx = transaction as unknown as Tx;
      const [route] = await tx<{ workspace: string | null }[]>`
        select retainer_customer_message_workspace(${to}) as workspace`;
      const workspace = route?.workspace;
      if (!workspace) return null;
      return inWorkspaceTransaction(tx, workspace, async () => {
        await lockSchemaShared(tx, workspace);
        const [line] = await tx<{ id: string; agent_id: string }[]>`
          select l.id, l.agent_id from customer_numbers n
          join customer_agent_lines l on l.workspace_id = n.workspace_id and l.number_id = n.id
          where n.number = ${to} and n.provider = 'twilio' and n.whatsapp
            and n.unassigned_at is null and l.detached_at is null`;
        if (!line) return null;
        // One sender's messages on a line are filed one at a time.
        await tx`select pg_advisory_xact_lock(17236, hashtext(${`${line.id}:${from}`}))`;
        const [seen] = await tx<{ conversation_id: string }[]>`
          select conversation_id from customer_messages
          where provider = 'twilio' and provider_message_id = ${message.sid}`;
        if (seen) return { workspace, conversation: seen.conversation_id };

        const text = message.body.trim().slice(0, 8000) || null;
        const attachment = message.media > 0;
        const live = await this.liveConversation(tx, line.id, from);
        if (live) {
          const [recent] = await tx<{ count: number }[]>`
            select count(*)::int as count from customer_messages m
            join customer_conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id
            where c.line_id = ${line.id} and c.caller_number = ${from}
              and m.received_at > now() - interval '1 hour'`;
          const status = (recent?.count ?? 0) >= SENDER_MESSAGES_PER_HOUR ? 'failed' : 'queued';
          await this.file(tx, workspace, live.id, message.sid, text, attachment, status);
          return { workspace, conversation: live.id };
        }

        const agent = await loadAgent(tx, line.agent_id, true);
        const version = agent.active_version_id;
        let open = !!version && !agent.pause_reason && this.available;
        if (open && version) {
          const invalid = await this.api().agents.invalidVersion(
            tx,
            workspace,
            await loadCustomerVersion(tx, version),
          );
          if (invalid) {
            await tx`update customer_agents set pause_reason = ${invalid}, updated_at = now()
              where id = ${agent.id}`;
            open = false;
          }
        }
        if (open) {
          try {
            await cutoffs(tx, workspace, 'text', 0, this.options);
          } catch (error) {
            if (!(error instanceof AppError) || error.code !== 'customer_reply_limit') throw error;
            open = false;
          }
        }
        if (open && version) {
          const runtime = this.options.text;
          const [created] = await tx<{ id: string }[]>`insert into customer_conversations
            (workspace_id, agent_id, version_id, line_id, channel, caller_number, status,
             admission_expires_at, deadline, model, turns)
            values (${workspace}, ${agent.id}, ${version}, ${line.id}, 'text', ${from}, 'waiting',
              now(), now(), ${tx.json(jsonValue(runtime?.model ?? {}))}, 0)
            returning id`;
          if (!created) throw new Error('Conversation insertion returned no row');
          await this.file(tx, workspace, created.id, message.sid, text, attachment, 'queued');
          return { workspace, conversation: created.id };
        }

        // A message nobody can answer gets no reply. One missed conversation
        // an hour per sender keeps a flood out of the timeline.
        const [missed] = await tx<{ id: string }[]>`select id from customer_conversations
          where line_id = ${line.id} and caller_number = ${from} and channel = 'text'
            and outcome = 'missed' and created_at > now() - interval '1 hour'
          order by created_at desc limit 1`;
        if (missed) {
          await this.file(tx, workspace, missed.id, message.sid, text, attachment, 'failed');
          return { workspace, conversation: missed.id };
        }
        if (!version) return null;
        const finish: CustomerFinish = {
          outcome: 'missed',
          summary: '',
          transcript: [
            {
              role: 'customer',
              text: (text ?? '[attachment]').slice(0, 8000),
              at: new Date().toISOString(),
            },
          ],
        };
        const [row] = await tx<ConversationRow[]>`insert into customer_conversations
          (workspace_id, agent_id, version_id, line_id, channel, caller_number, status,
           admission_expires_at, deadline, ended_at, model, outcome, finish)
          values (${workspace}, ${agent.id}, ${version}, ${line.id}, 'text', ${from}, 'ended',
            now(), now(), now(), '{}', 'missed', ${tx.json(jsonValue(finish))})
          returning *`;
        if (!row) throw new Error('Missed conversation insertion returned no row');
        await this.file(tx, workspace, row.id, message.sid, text, attachment, 'failed');
        const { definition } = await conversationVersion(tx, row);
        await logCustomerEvent(tx, row, definition, customerActor(row, definition.name));
        return { workspace, conversation: row.id };
      });
    });
  }

  /** The sender's live conversation, locked so a closing one cannot take new messages. */
  private async liveConversation(tx: Tx, line: string, from: string) {
    const [candidate] = await tx<{ id: string }[]>`select id from customer_conversations
      where line_id = ${line} and caller_number = ${from} and channel = 'text'
        and status in ('waiting','ringing','open')`;
    if (!candidate) return undefined;
    const row = await lockConversation(tx, candidate.id);
    return ['waiting', 'ringing', 'open'].includes(row.status) ? row : undefined;
  }

  private async file(
    tx: Tx,
    workspace: string,
    conversation: string,
    sid: string,
    text: string | null,
    attachment: boolean,
    status: MessageStatus,
  ) {
    await tx`insert into customer_messages
      (workspace_id, conversation_id, provider, provider_message_id, status, text, attachment)
      values (${workspace}, ${conversation}, 'twilio', ${sid}, ${status}, ${text}, ${attachment})
      on conflict (provider, provider_message_id) do nothing`;
  }

  /** Moves one conversation along: sends a stored reply, then hands out the next message. */
  async pump(workspace: string, conversation: string) {
    try {
      while (await this.sendNext(workspace, conversation)) {
        // Each accepted reply frees the conversation for the next one.
      }
      await this.dispatch(workspace, conversation);
    } catch (error) {
      log.warn(
        `Customer conversation ${conversation} could not move on: ${(error as Error).message}`,
      );
    }
  }

  private async dispatch(workspace: string, id: string) {
    const driver = this.deps.driver;
    const runtime = this.options.text;
    if (!driver?.deliverCustomer || !runtime) return;
    const admission = await inWorkspace(this.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      const row = await lockConversation(tx, id);
      if (row.status !== 'waiting' || !isLineText(row)) return undefined;
      const [busy] = await tx`select 1 from customer_messages where conversation_id = ${id}
        and status in ('processing','reply_ready','sending')`;
      if (busy) return undefined;
      for (;;) {
        const [next] = await tx<MessageRow[]>`select * from customer_messages
          where conversation_id = ${id} and status = 'queued' and due_at <= now()
          order by received_at, id limit 1 for update`;
        if (!next) return undefined;
        if (Date.now() - next.received_at.getTime() >= REPLY_WINDOW_MS) {
          await this.settle(tx, next.id, 'expired');
          continue;
        }
        if (next.response_attempts >= RESPONSE_ATTEMPTS) {
          await this.settle(tx, next.id, 'failed');
          continue;
        }
        const agent = row.agent_id ? await loadAgent(tx, row.agent_id) : undefined;
        if (!agent || agent.pause_reason || agent.active_version_id !== row.version_id) {
          // A paused or republished agent leaves the rest of this conversation unanswered.
          await this.settle(tx, next.id, 'failed');
          continue;
        }
        try {
          await cutoffs(tx, workspace, 'text', 0, this.options);
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== 'customer_reply_limit') throw error;
          await this.settle(tx, next.id, 'failed');
          continue;
        }
        const admission = mintAdmission(workspace, id);
        await tx`update customer_conversations set status = 'ringing', admission_hash = ${admission.hash},
          admission_expires_at = now() + interval '60 seconds',
          deadline = now() + make_interval(secs => ${REPLY_SECONDS}), token_hash = null,
          turns = turns + 1 where id = ${id}`;
        await tx`update customer_messages set status = 'processing', generation = generation + 1,
          response_attempts = response_attempts + 1,
          lease_until = now() + make_interval(secs => ${REPLY_SECONDS + 60}) where id = ${next.id}`;
        return admission.token;
      }
    });
    if (admission) await this.deliver(id, admission);
  }

  private async deliver(id: string, admission: string) {
    // A delivery that never claims expires; maintenance hands the message out again.
    await this.deps.driver?.deliverCustomer?.({ conversationId: id, admission }).catch(() => {
      log.warn(`Delivering customer conversation ${id} to the agent runtime failed`);
    });
  }

  private async settle(tx: Tx, message: string, status: MessageStatus) {
    await tx`update customer_messages set status = ${status}, lease_until = null where id = ${message}`;
  }

  /** The runtime's answer to the message it claimed (spec §5.4, steps 3 and 4). */
  storeReply(id: string, token: string, messageId: string, reply: LineReply) {
    return this.api().withToken(id, token, async (tx, row) => {
      if (!isLineText(row))
        throw new AppError(409, 'customer_not_a_line', 'Not a message conversation');
      const [message] = await tx<MessageRow[]>`select * from customer_messages
        where id = ${messageId} and conversation_id = ${id} and status = 'processing' for update`;
      if (!message)
        throw new AppError(409, 'customer_message_settled', 'The message is already answered');
      const text = reply.status === 'reply_ready' ? reply.text?.trim().slice(0, 1500) : undefined;
      await tx`update customer_messages set status = ${text ? 'reply_ready' : reply.status === 'reply_ready' ? 'failed' : reply.status},
        reply = ${text ?? null}, lease_until = null, due_at = now() where id = ${messageId}`;
      await tx`update customer_conversations set status = 'waiting', token_hash = null,
        admission_hash = null where id = ${id} and status = 'open'`;
      if (reply.usage)
        await tx`insert into ai_usage
          (workspace_id,kind,customer_conversation_id,attempt,model,input_tokens,output_tokens,
           cache_read_tokens,cache_write_tokens,usage,partial)
          values (${row.workspace_id},'customer_agent',${id},greatest(1,${row.turns}),${row.model.model},
            ${reply.usage.inputTokens},${reply.usage.outputTokens},0,0,
            ${tx.json({ ...reply.usage, channel: 'text', replies: 1 })},${reply.status !== 'reply_ready'})`;
      return { workspace: row.workspace_id, status: text ? 'reply_ready' : reply.status };
    });
  }

  /** Sends the conversation's oldest stored reply. True when another may follow. */
  private async sendNext(workspace: string, id: string) {
    const send = this.deps.send;
    if (!send) return false;
    const reserved = await inWorkspace(this.sql, workspace, async (tx) => {
      const [row] = await tx<
        (MessageRow & { line_number: string; caller_number: string; last: Date })[]
      >`
        select m.*, n.number as line_number, c.caller_number,
          (select max(received_at) from customer_messages x where x.conversation_id = c.id) as last
        from customer_messages m
        join customer_conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id
        join customer_agent_lines l on l.workspace_id = c.workspace_id and l.id = c.line_id
        join customer_numbers n on n.workspace_id = l.workspace_id and n.id = l.number_id
        where m.conversation_id = ${id} and m.status in ('reply_ready','sending','processing','queued')
        order by m.received_at, m.id limit 1 for update of m skip locked`;
      if (!row || row.status !== 'reply_ready' || row.due_at > new Date() || !row.reply)
        return undefined;
      if (Date.now() - row.last.getTime() >= REPLY_WINDOW_MS) {
        await this.settle(tx, row.id, 'expired');
        return 'next' as const;
      }
      await tx`update customer_messages set status = 'sending', delivery_attempts = delivery_attempts + 1,
        lease_until = now() + interval '30 seconds' where id = ${row.id}`;
      return row;
    });
    if (!reserved) return false;
    if (reserved === 'next') return true;
    let status: MessageStatus = 'sent';
    let retry = false;
    try {
      await send({
        from: reserved.line_number,
        to: reserved.caller_number,
        body: reserved.reply ?? '',
      });
    } catch (error) {
      if (error instanceof CustomerSendRefused) {
        retry = error.retry && reserved.delivery_attempts + 1 < 5;
        status = retry ? 'reply_ready' : 'failed';
      } else status = 'uncertain';
    }
    await inWorkspace(this.sql, workspace, async (tx) => {
      await tx`update customer_messages set status = ${status}, lease_until = null,
        due_at = ${retry ? tx`now() + interval '15 seconds'` : tx`due_at`}
        where id = ${reserved.id} and status = 'sending'`;
    });
    return status !== 'reply_ready';
  }

  /** Maintenance for one workspace: lost runtimes, stuck sends, due messages and quiet conversations. */
  async sweep(workspace: string, stopped?: () => boolean) {
    const rows = await inWorkspace(this.sql, workspace, async (tx) => {
      // A send whose process died may have reached the customer. It is never sent again.
      await tx`update customer_messages set status = 'uncertain', lease_until = null
        where status = 'sending' and lease_until <= now()`;
      return tx<{ id: string; status: ConversationRow['status'] }[]>`
        select c.id, c.status from customer_conversations c
        where c.channel = 'text' and c.line_id is not null and (
          (c.status = 'ringing' and c.admission_expires_at <= now())
          or (c.status = 'open' and c.deadline + interval '1 minute' <= now())
          or c.status = 'waiting')
        order by c.created_at limit 100`;
    });
    for (const row of rows) {
      if (stopped?.()) return;
      try {
        if (row.status !== 'waiting') await this.recover(workspace, row.id);
        await this.pump(workspace, row.id);
        await this.closeIfQuiet(workspace, row.id);
      } catch (error) {
        log.error(`Customer message maintenance failed for ${row.id}: ${(error as Error).message}`);
      }
    }
  }

  /** A job that was never claimed, or whose runtime died, goes back to waiting. */
  private recover(workspace: string, id: string) {
    return inWorkspace(this.sql, workspace, async (tx) => {
      const row = await lockConversation(tx, id);
      const lost =
        (row.status === 'ringing' && row.admission_expires_at <= new Date()) ||
        (row.status === 'open' && row.deadline.getTime() + 60_000 <= Date.now());
      if (!lost) return;
      const [message] = await tx<MessageRow[]>`select * from customer_messages
        where conversation_id = ${id} and status = 'processing' for update`;
      if (message) {
        const [effect] = row.started_at
          ? await tx`select 1 from customer_action_calls where conversation_id = ${id}
              and effect in ('write','send') and created_at >= ${row.started_at}`
          : [];
        if (effect) await this.settle(tx, message.id, 'uncertain');
        else
          await tx`update customer_messages set status = 'queued', lease_until = null,
            due_at = now() + interval '5 seconds' where id = ${message.id}`;
      }
      await tx`update customer_conversations set status = 'waiting', admission_hash = null,
        token_hash = null where id = ${id}`;
    });
  }

  /** After an hour of quiet the runtime writes the summary and the event is logged. */
  private async closeIfQuiet(workspace: string, id: string) {
    const closing = await inWorkspace(this.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      const row = await lockConversation(tx, id);
      if (row.status !== 'waiting') return undefined;
      const [state] = await tx<{ pending: boolean; last: Date | null }[]>`
        select bool_or(status in ('queued','processing','reply_ready','sending')) as pending,
          max(received_at) as last from customer_messages where conversation_id = ${id}`;
      if (state?.pending) return undefined;
      const last = state?.last?.getTime() ?? row.created_at.getTime();
      if (Date.now() - last < QUIET_MS) return undefined;
      // Without a runtime, or after an hour of failed closes, log without a summary.
      if (
        !this.deps.driver?.deliverCustomer ||
        !this.options.text ||
        Date.now() - last >= 2 * QUIET_MS
      ) {
        await tx`update customer_conversations set status = 'open' where id = ${id}`;
        await closeLineConversation(
          tx,
          { ...row, status: 'open' },
          { outcome: 'answered', summary: '', transcript: [] },
        );
        return undefined;
      }
      const admission = mintAdmission(workspace, id);
      await tx`update customer_conversations set status = 'ringing', admission_hash = ${admission.hash},
        admission_expires_at = now() + interval '60 seconds',
        deadline = now() + make_interval(secs => ${CLOSE_SECONDS}), token_hash = null where id = ${id}`;
      return admission.token;
    });
    if (closing) await this.deliver(id, closing);
  }
}

/**
 * Ends a message conversation with the runtime's summary. Its transcript is
 * the stored messages. A message that arrived during the close starts the
 * sender's next conversation.
 */
export async function closeLineConversation(tx: Tx, row: ConversationRow, result: CustomerFinish) {
  const transcript = await lineTranscript(tx, row.id);
  const finish: CustomerFinish = { ...result, transcript };
  const [ended] = await tx<ConversationRow[]>`update customer_conversations
      set status = 'ended', ended_at = now(), finish = ${tx.json(jsonValue(finish))},
        outcome = ${finish.outcome}, admission_hash = null, token_hash = null
      where id = ${row.id} and status = 'open' returning *`;
  if (!ended) return null;
  const queued = await tx<{ id: string }[]>`select id from customer_messages
      where conversation_id = ${row.id} and status = 'queued'`;
  if (queued.length) {
    const [next] = await tx<{ id: string }[]>`insert into customer_conversations
        (workspace_id, agent_id, version_id, line_id, channel, caller_number, status,
         admission_expires_at, deadline, model, turns)
        values (${row.workspace_id}, ${row.agent_id}, ${row.version_id}, ${row.line_id}, 'text',
          ${row.caller_number}, 'waiting', now(), now(), ${tx.json(jsonValue(row.model))}, 0)
        returning id`;
    if (next)
      await tx`update customer_messages set conversation_id = ${next.id}
          where id = any(${queued.map(({ id }) => id)}::uuid[])`;
  }
  const { definition } = await conversationVersion(tx, ended);
  return logCustomerEvent(tx, ended, definition, customerActor(ended, definition.name));
}
