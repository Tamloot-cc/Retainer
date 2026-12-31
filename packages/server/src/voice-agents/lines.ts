import {
  CUSTOMER_TYPING_WAIT_MS,
  type CustomerFinish,
  type CustomerHistory,
  type CustomerLineJob,
  type CustomerLineReply,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import { agentPlan } from '../db/agent-work.js';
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
import { customerNumber } from '../records/phone-matches.js';
import { mintAdmission } from '../voice-agent-runtime/credentials.js';
import { lockPhoneIngress } from '../voice-agent-runtime/phone-lock.js';
import {
  type CustomerMediaLink,
  type CustomerMessageSender,
  CustomerSendRefused,
  type CustomerTypingSender,
} from '../voice-agent-runtime/provider.js';
import {
  twilioMediaLink,
  twilioTyping,
  twilioWhatsAppSender,
} from '../voice-agent-runtime/twilio.js';
import { recordUsage } from '../voice-agent-runtime/usage.js';
import { tryLogMissedCustomerEvent } from './missed.js';
import {
  type ConversationRow,
  conversationVersion,
  customerActor,
  isLineText,
  lockConversation,
  replyLimitReached,
} from './row.js';
import {
  type CustomerLineDriver,
  loadAgent,
  loadCustomerVersion,
  type VoiceAgentOptions,
  type VoiceAgents,
} from './service.js';
import { sendWithCopy } from './whatsapp-copy.js';

export { CustomerSendRefused } from '../voice-agent-runtime/provider.js';

/** What the webhook and the reply route need from the API's conversations. */
type LineApi = {
  agents: Pick<VoiceAgents, 'invalidVersion'>;
  withToken<T>(
    id: string,
    token: string,
    operation: (tx: Tx, row: ConversationRow) => Promise<T>,
  ): Promise<T>;
};

/** How long a message conversation stays open without a new message (spec §5.4). */
const QUIET_MS = 60 * 60_000;
/**
 * An agent with assignments closes sooner: they hear about the chat only when it ends.
 * retainer_voice_agents_due repeats both times in a migration. */
const ASSIGNED_QUIET_MS = 10 * 60_000;

/** The quiet time of an agent's chats, in seconds. */
const quietSeconds = (tx: Tx, agent: Fragment) =>
  tx`(case when exists(select 1 from job_plans p where p.agent_id=${agent} and p.status<>'archived')
    then ${ASSIGNED_QUIET_MS / 1000}::integer else ${QUIET_MS / 1000}::integer end)`;
/** WhatsApp answers only within 24 hours of the customer's last message; 23 leaves room. */
const REPLY_WINDOW_MS = 23 * 60 * 60_000;
/** Shorter than the runtime waits for a typing request, so none is under way once it answers. */
const TYPING_MS = CUSTOMER_TYPING_WAIT_MS - 1_000;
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
  | 'no_answer'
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
  media_id: string | null;
  media_type: string | null;
  received_at: Date;
  due_at: Date;
  dispatched_at: Date | null;
  claimed_at: Date | null;
  response_attempts: number;
  delivery_attempts: number;
};

type MessageContent = Pick<MessageRow, 'text' | 'attachment' | 'media_id' | 'media_type'>;

const FILE_NAMES: Record<string, string | undefined> = {
  image: 'photo',
  audio: 'voice note',
  video: 'video',
};

/** A message in words: what kind of file came, if any, and what the customer wrote. */
function messageText({ text, attachment, media_type: type }: MessageContent) {
  if (text && !attachment) return text;
  const named = type === 'application/pdf' ? 'PDF' : FILE_NAMES[type?.split('/')[0] ?? ''];
  const kind = named ?? (attachment ? 'file' : 'message without text');
  return `[${kind}]${text ? ` ${text}` : ''}`.slice(0, 8000);
}

const messageFile = ({
  id,
  media_id,
  media_type,
}: Pick<MessageRow, 'id' | 'media_id' | 'media_type'>) =>
  media_id && media_type ? { file: { messageId: id, type: media_type } } : undefined;

/**
 * The conversation from its stored messages, oldest first. Messages still
 * queued are not part of it yet. With `before`, only the exchanges that came
 * before that message, so a model never sees what the customer wrote later, each
 * with the file that came with it.
 */
export async function lineTranscript(
  tx: Tx,
  id: string,
  before?: string,
  /** The most recent messages to read, for a model's context. */
  limit?: number,
): Promise<CustomerHistory> {
  const rows = await tx<
    (MessageContent &
      Pick<MessageRow, 'id' | 'reply' | 'status' | 'received_at'> & {
        no_answer: string | null;
        replied_at: Date;
      })[]
  >`select id, text, attachment, media_id, media_type, reply, no_answer, status, received_at, due_at as replied_at
    from customer_messages
    where conversation_id = ${id} and status <> 'queued'
      ${before ? tx`and (received_at, id) < (select received_at, id from customer_messages where id = ${before})` : tx``}
    order by received_at desc, id desc ${limit ? tx`limit ${limit}` : tx``}`;
  rows.reverse();
  const transcript: CustomerHistory = [];
  for (const row of rows) {
    transcript.push({
      role: 'customer',
      text: messageText(row),
      at: row.received_at.toISOString(),
      ...(row.status === 'no_answer' && { noAnswer: row.no_answer ?? '' }),
      ...(before && messageFile(row)),
    });
    if (row.reply && ['sending', 'sent', 'uncertain'].includes(row.status))
      transcript.push({
        role: 'agent',
        text: row.reply.slice(0, 8000),
        at: row.replied_at.toISOString(),
      });
  }
  return transcript;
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
      text: messageText(message),
      receivedAt: message.received_at.toISOString(),
      ...messageFile(message),
    },
  };
}

/**
 * WhatsApp messages to a voice agent's number (spec §5.4). The webhook
 * stores each message once, then the inbox answers one sender's messages in
 * order. Each answer and each close is one job of the agent runtime.
 */
export class CustomerLines {
  constructor(
    private readonly sql: Sql,
    private readonly options: Pick<VoiceAgentOptions, 'text' | 'limits' | 'twilio'>,
    deps: {
      send?: CustomerMessageSender | undefined;
      driver?: CustomerLineDriver | undefined;
      mediaLink?: CustomerMediaLink | undefined;
      typing?: CustomerTypingSender | undefined;
    },
    /** The API's conversations, for the webhook and the runtime's reply. */
    private readonly conversations?: LineApi,
  ) {
    const twilio = options.twilio;
    this.send = deps.send ?? (twilio && twilioWhatsAppSender(twilio.accountSid, twilio.authToken));
    this.driver = deps.driver;
    this.mediaLink =
      deps.mediaLink ?? (twilio && twilioMediaLink(twilio.accountSid, twilio.authToken));
    this.typing = deps.typing ?? (twilio && twilioTyping(twilio.accountSid, twilio.authToken));
  }

  private readonly mediaLink: CustomerMediaLink | undefined;
  private readonly typing: CustomerTypingSender | undefined;
  private readonly send: CustomerMessageSender | undefined;
  private readonly driver: CustomerLineDriver | undefined;

  /** The agent runtime can take jobs. */
  private get runtime() {
    return !!this.driver && !!this.options.text;
  }

  get available() {
    return !!this.send && this.runtime;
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
    /** Whether a file came, and which, when the provider says. */
    attachment?: { id?: string; type?: string } | undefined;
  }): Promise<{ workspace: string; conversation: string } | null> {
    const to = customerNumber(message.to);
    const from = customerNumber(message.from);
    if (!to || !from) return null;
    const received = await this.sql.begin(async (transaction) => {
      const tx = transaction as unknown as Tx;
      const destination = async () => {
        const [route] = await tx<{ workspace: string | null }[]>`
          select retainer_customer_message_workspace(${to}, ${message.sid}) as workspace`;
        return route?.workspace;
      };
      const workspace = await destination();
      if (!workspace) return null;
      // Serialized with the operator's number changes: assignment might have
      // changed while we waited.
      await lockPhoneIngress(tx, workspace);
      if ((await destination()) !== workspace) return null;
      return inWorkspaceTransaction(tx, workspace, async () => {
        // A redelivery changes nothing, wherever the number is assigned now.
        const [seen] = await tx<{ conversation_id: string }[]>`
          select conversation_id from customer_messages
          where provider = 'twilio' and provider_message_id = ${message.sid}`;
        if (seen) return { workspace, conversation: seen.conversation_id };
        const [line] = await tx<{ id: string; agent_id: string }[]>`
          select l.id, l.agent_id from customer_numbers n
          join voice_agent_lines l on l.workspace_id = n.workspace_id and l.number_id = n.id
          where n.number = ${to} and n.provider = 'twilio' and n.whatsapp
            and n.unassigned_at is null and l.detached_at is null`;
        if (!line) return null;
        // One sender's messages on a line are filed one at a time.
        await tx`select pg_advisory_xact_lock(17237, hashtext(${`${line.id}:${from}`}))`;

        const text = message.body.trim().slice(0, 8000) || null;
        const content: MessageContent = {
          text,
          attachment: !!message.attachment,
          media_id: message.attachment?.id ?? null,
          media_type: message.attachment?.type ?? null,
        };
        // A sender over the hourly limit is dropped before anything is
        // stored, whether or not anyone could answer, so a flood adds no rows.
        const [recent] = await tx<{ count: number }[]>`
          select count(*)::int as count from customer_messages m
          join customer_conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id
          where c.line_id = ${line.id} and c.caller_number = ${from}
            and m.received_at > now() - interval '1 hour'`;
        if ((recent?.count ?? 0) >= SENDER_MESSAGES_PER_HOUR) return null;
        const live = await this.liveConversation(tx, line.id, from);
        if (live) {
          await this.file(tx, workspace, live.id, message.sid, content, 'queued');
          return { workspace, conversation: live.id };
        }

        const agent = await loadAgent(tx, line.agent_id, true);
        const version = agent.active_version_id;
        let open =
          !!version &&
          !agent.pause_reason &&
          !agent.channels_off.includes('whatsapp') &&
          this.available;
        if (open && version) {
          const invalid = await this.api().agents.invalidVersion(
            tx,
            workspace,
            await loadCustomerVersion(tx, version),
          );
          if (invalid) {
            await tx`update voice_agents set pause_reason = ${invalid}, updated_at = now()
              where id = ${agent.id}`;
            open = false;
          }
        }
        if (open && (await replyLimitReached(tx, workspace, this.options))) open = false;
        if (open && version) {
          const created = await openLineConversation(tx, {
            workspace_id: workspace,
            agent_id: agent.id,
            version_id: version,
            line_id: line.id,
            caller_number: from,
            model: this.options.text?.model ?? ({} as ConversationRow['model']),
          });
          await this.file(tx, workspace, created, message.sid, content, 'queued');
          return { workspace, conversation: created };
        }

        // A message nobody can answer gets no reply. One missed conversation
        // an hour per sender keeps a flood out of the timeline.
        const [missed] = await tx<{ id: string }[]>`select id from customer_conversations
          where line_id = ${line.id} and caller_number = ${from} and channel = 'text'
            and outcome = 'missed' and created_at > now() - interval '1 hour'
          order by created_at desc limit 1`;
        if (missed) {
          await this.file(tx, workspace, missed.id, message.sid, content, 'failed');
          return { workspace, conversation: missed.id };
        }
        if (!version) return null;
        const finish: CustomerFinish = {
          outcome: 'missed',
          summary: '',
          transcript: [
            {
              role: 'customer',
              text: messageText(content),
              at: new Date().toISOString(),
            },
          ],
        };
        const [row] = await tx<{ id: string }[]>`insert into customer_conversations
          (workspace_id, agent_id, version_id, line_id, channel, caller_number, status,
           admission_expires_at, deadline, ended_at, model, outcome, finish)
          values (${workspace}, ${agent.id}, ${version}, ${line.id}, 'text', ${from}, 'ended',
            now(), now(), now(), '{}', 'missed', ${tx.json(jsonValue(finish))})
          returning id`;
        if (!row) throw new Error('Missed conversation insertion returned no row');
        await this.file(tx, workspace, row.id, message.sid, content, 'failed');
        return { workspace, conversation: row.id, logMissed: true };
      });
    });
    if (!received) return null;
    const { workspace, conversation } = received;
    if (received.logMissed) await tryLogMissedCustomerEvent(this.sql, workspace, conversation);
    return { workspace, conversation };
  }

  /** The sender's live conversation, locked so a closing one cannot take new messages. */
  private async liveConversation(tx: Tx, line: string, from: string) {
    const [candidate] = await tx<{ id: string }[]>`select id from customer_conversations
      where line_id = ${line} and caller_number = ${from} and channel = 'text'
        and not line_closed_to_ingress and status in ('waiting','ringing','open')`;
    if (!candidate) return undefined;
    const row = await lockConversation(tx, candidate.id);
    if (row.line_closed_to_ingress || !['waiting', 'ringing', 'open'].includes(row.status))
      return undefined;
    const [activity] = await tx<{ recent: boolean }[]>`
      select exists (select 1 from customer_messages
        where conversation_id = ${row.id}
          and received_at > clock_timestamp()
            - make_interval(secs => ${quietSeconds(tx, tx`${row.agent_id}::uuid`)})) as recent`;
    if (activity?.recent) return row;
    await tx`update customer_conversations set line_closed_to_ingress = true where id = ${row.id}`;
    return undefined;
  }

  private async file(
    tx: Tx,
    workspace: string,
    conversation: string,
    sid: string,
    { text, attachment, media_id, media_type }: MessageContent,
    status: MessageStatus,
  ) {
    await tx`insert into customer_messages
      (workspace_id, conversation_id, provider, provider_message_id, status, text, attachment,
        media_id, media_type, received_at)
      values (${workspace}, ${conversation}, 'twilio', ${sid}, ${status}, ${text}, ${attachment},
        ${media_id}, ${media_type}, clock_timestamp())
      on conflict (provider, provider_message_id) do nothing`;
  }

  /** Moves one conversation along: sends a stored reply, then hands out the next message. */
  async pump(workspace: string, conversation: string) {
    try {
      let next: string | undefined = conversation;
      while (next) {
        await this.sendNext(workspace, next);
        next = await this.dispatch(workspace, next);
      }
    } catch (error) {
      log.warn(
        `Customer conversation ${conversation} could not move on: ${(error as Error).message}`,
      );
    }
  }

  private async dispatch(workspace: string, id: string) {
    const work = await inWorkspace(this.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      const row = await lockConversation(tx, id);
      if (row.status !== 'waiting' || !isLineText(row)) return undefined;
      // A predecessor may still have a reply to deliver. Its summary can run
      // separately, but replies to this sender still go out in order.
      const [predecessor] = await tx`select 1 from customer_conversations c
        where c.line_id = ${row.line_id} and c.caller_number = ${row.caller_number}
          and c.line_closed_to_ingress and c.status in ('waiting','ringing','open')
          and (c.created_at, c.id) <
            (select created_at, id from customer_conversations where id = ${row.id})
          and exists (select 1 from customer_messages m where m.conversation_id = c.id
            and m.status in ('queued','processing','reply_ready','sending'))
        limit 1`;
      if (predecessor) return undefined;
      for (;;) {
        // Only the oldest unfinished message may move: answers go out in order.
        const [next] = await tx<(MessageRow & { due: boolean })[]>`select *,
          (due_at <= clock_timestamp()) as due from customer_messages
          where conversation_id = ${id} and status in ('queued','processing','reply_ready','sending')
          order by received_at, id limit 1 for update`;
        if (!next) {
          const successor = row.line_closed_to_ingress
            ? await this.waitingSuccessor(tx, row)
            : undefined;
          return successor ? { successor } : undefined;
        }
        if (next.status !== 'queued' || !next.due) return undefined;
        if (Date.now() - next.received_at.getTime() >= REPLY_WINDOW_MS) {
          await this.settle(tx, next.id, 'expired');
          continue;
        }
        if (next.response_attempts >= RESPONSE_ATTEMPTS || !this.runtime) {
          await this.settle(tx, next.id, 'failed');
          continue;
        }
        if (!(await this.mayReply(tx, workspace, row.agent_id))) {
          await this.settle(tx, next.id, 'failed');
          continue;
        }
        if (await replyLimitReached(tx, workspace, this.options)) {
          await this.settle(tx, next.id, 'failed');
          continue;
        }
        const admission = mintAdmission(workspace, id);
        await tx`update customer_conversations set status = 'ringing', admission_hash = ${admission.hash},
          admission_expires_at = now() + interval '60 seconds',
          deadline = now() + make_interval(secs => ${REPLY_SECONDS}), token_hash = null,
          turns = turns + 1 where id = ${id}`;
        await tx`update customer_messages set status = 'processing', generation = generation + 1,
          response_attempts = response_attempts + 1, dispatched_at = now(), claimed_at = null,
          lease_until = now() + make_interval(secs => ${REPLY_SECONDS + 60}) where id = ${next.id}`;
        return { admission: admission.token };
      }
    });
    if (work?.admission) await this.deliver(id, work.admission);
    return work?.successor;
  }

  /**
   * The conversation keeps its pinned version. An admin's pause lets it finish
   * (spec §5); unpublishing or a pause for an invalid setup stops it. An agent
   * with assignments goes quiet at once (automation-agents §9.2), and so does
   * one whose WhatsApp was turned off.
   */
  private async mayReply(tx: Tx, workspace: string, agentId: string | null) {
    const agent = agentId ? await loadAgent(tx, agentId) : undefined;
    if (!agent?.active_version_id || agent.channels_off.includes('whatsapp')) return false;
    if (!agent.pause_reason) return true;
    return agent.pause_reason === 'admin' && !(await agentPlan(tx, workspace, agent.id));
  }

  /** Wake the next waiting conversation when this one no longer has replies to deliver. */
  private async waitingSuccessor(tx: Tx, row: ConversationRow) {
    const [next] = await tx<{ id: string }[]>`select c.id from customer_conversations c
      where c.line_id = ${row.line_id} and c.caller_number = ${row.caller_number}
        and c.status = 'waiting' and c.channel = 'text'
        and (c.created_at, c.id) >
          (select created_at, id from customer_conversations where id = ${row.id})
        and exists (select 1 from customer_messages m where m.conversation_id = c.id
          and m.status in ('queued','processing','reply_ready','sending'))
      order by c.created_at, c.id limit 1`;
    return next?.id;
  }

  private async deliver(id: string, admission: string) {
    // A delivery that never claims expires; maintenance hands the message out again.
    await this.driver?.deliverCustomer({ conversationId: id, admission }).catch(() => {
      log.warn(`Delivering customer conversation ${id} to the agent runtime failed`);
    });
  }

  private async settle(tx: Tx, message: string, status: MessageStatus) {
    await tx`update customer_messages set status = ${status}, lease_until = null where id = ${message}`;
  }

  /** The runtime's answer to the message it claimed (spec §5.4, steps 3 and 4). */
  storeReply(id: string, token: string, messageId: string, reply: CustomerLineReply) {
    return this.api().withToken(id, token, async (tx, row) => {
      if (!isLineText(row))
        throw new AppError(409, 'customer_not_a_line', 'Not a message conversation');
      const [message] = await tx<MessageRow[]>`select * from customer_messages
        where id = ${messageId} and conversation_id = ${id} and status = 'processing' for update`;
      if (!message)
        throw new AppError(409, 'customer_message_settled', 'The message is already answered');
      const text = reply.status === 'reply_ready' ? reply.text?.trim().slice(0, 1500) : undefined;
      // A ready reply with no text is a failure.
      const status = text
        ? 'reply_ready'
        : reply.status === 'reply_ready'
          ? 'failed'
          : reply.status;
      await tx`update customer_messages set status = ${status},
        reply = ${text ?? null}, no_answer = ${status === 'no_answer' ? (reply.reason ?? null) : null},
        lease_until = null, due_at = now() where id = ${messageId}`;
      await tx`update customer_conversations set status = 'waiting', token_hash = null,
        admission_hash = null where id = ${id} and status = 'open'`;
      await recordUsage(tx, row, reply.usage, {
        partial: status !== 'reply_ready' && status !== 'no_answer',
        replies: 1,
      });
      return { workspace: row.workspace_id, status };
    });
  }

  /** Shows typing while the runtime works on the message it claimed. A failure is only logged. */
  async showTyping(id: string, token: string, messageId: string) {
    const deadlineAt = Date.now() + TYPING_MS;
    const message = await this.api().withToken(id, token, async (tx) => {
      const [found] = await tx<{ sid: string }[]>`
        select provider_message_id as sid from customer_messages
        where id = ${messageId} and conversation_id = ${id} and status = 'processing'`;
      return found;
    });
    if (message)
      await this.typing?.(message.sid, deadlineAt).catch((error: unknown) => {
        log.warn(`Showing typing for ${messageId} failed: ${(error as Error).message}`);
      });
  }

  /** A temporary address for a file in the conversation, so its bytes never pass through here. */
  async fileLink(id: string, token: string, messageId: string) {
    const file = await this.api().withToken(id, token, async (tx) => {
      const [found] = await tx<{ message: string; media: string }[]>`
        select provider_message_id as message, media_id as media from customer_messages
        where id = ${messageId} and conversation_id = ${id} and media_id is not null`;
      return found;
    });
    if (!file || !this.mediaLink)
      throw new AppError(404, 'customer_file_not_found', 'The message has no file to open');
    return this.mediaLink(file).catch((error: unknown) => {
      log.warn(
        `Opening a file of customer message ${messageId} failed: ${(error as Error).message}`,
      );
      throw new AppError(503, 'customer_file_unavailable', 'The file could not be opened');
    });
  }

  /**
   * Sends the conversation's stored reply, if its oldest unfinished message
   * has one due. At most one message is past `queued` at a time (dispatch).
   */
  private async sendNext(workspace: string, id: string) {
    const send = this.send;
    if (!send) return;
    const [due] = await inWorkspace(
      this.sql,
      workspace,
      (tx) => tx`select 1 from customer_messages where conversation_id = ${id}
        and status = 'reply_ready' and due_at <= now()`,
    );
    if (!due) return;
    const reserved = await inWorkspace(this.sql, workspace, async (tx) => {
      // Serialized with the operator's number changes, so a reply never leaves
      // from a number that moved to another workspace or stopped taking WhatsApp.
      await lockPhoneIngress(tx, workspace);
      const [row] = await tx<
        (MessageRow & {
          line_number: string;
          caller_number: string;
          agent_id: string | null;
          agent_name: string | null;
          last: Date;
          active: boolean;
          due: boolean;
        })[]
      >`
        select m.*, n.number as line_number, c.caller_number, c.agent_id,
          (select name from voice_agents a where a.id = c.agent_id) as agent_name,
          (m.due_at <= clock_timestamp()) as due,
          (n.whatsapp and n.unassigned_at is null and l.detached_at is null) as active,
          (select max(received_at) from customer_messages x where x.conversation_id = c.id) as last
        from customer_messages m
        join customer_conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id
        join voice_agent_lines l on l.workspace_id = c.workspace_id and l.id = c.line_id
        join customer_numbers n on n.workspace_id = l.workspace_id and n.id = l.number_id
        where m.conversation_id = ${id} and m.status in ('reply_ready','sending','processing','queued')
        order by m.received_at, m.id limit 1 for update of m skip locked`;
      // Compare the database-written due_at with the database clock.
      if (row?.status !== 'reply_ready' || !row.due || !row.reply) return undefined;
      if (!row.active || !(await this.mayReply(tx, workspace, row.agent_id))) {
        await this.settle(tx, row.id, 'failed');
        return undefined;
      }
      if (Date.now() - row.last.getTime() >= REPLY_WINDOW_MS) {
        await this.settle(tx, row.id, 'expired');
        return undefined;
      }
      await tx`update customer_messages set status = 'sending', delivery_attempts = delivery_attempts + 1,
        lease_until = now() + interval '30 seconds' where id = ${row.id}`;
      return row;
    });
    if (!reserved) return;
    let status: MessageStatus = 'sent';
    let retry = false;
    try {
      const message = { from: reserved.line_number, to: reserved.caller_number };
      const body = reserved.reply ?? '';
      await sendWithCopy(
        this.sql,
        {
          ...message,
          workspace,
          key: `answer:${reserved.id}`,
          author: {
            type: 'agent',
            id: reserved.agent_id ?? id,
            ...(reserved.agent_name && { name: reserved.agent_name }),
          },
          kind: 'text',
          text: body,
        },
        () => send({ ...message, body }),
      );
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
  }

  /** Maintenance for one workspace: lost runtimes, stuck sends, due messages and quiet conversations. */
  async sweep(workspace: string, stopped?: () => boolean) {
    if (!this.available) return this.sweepStale(workspace, stopped);
    const rows = await inWorkspace(this.sql, workspace, async (tx) => {
      // A send whose process died may have reached the customer. It is never sent again.
      await tx`update customer_messages set status = 'uncertain', lease_until = null
        where status = 'sending' and lease_until <= now()`;
      // Only conversations with work to do, so idle ones never crowd out a due job.
      return tx<{ id: string; status: ConversationRow['status'] }[]>`
        select c.id, c.status from customer_conversations c
        where c.channel = 'text' and c.line_id is not null and (
          (c.status = 'ringing' and c.admission_expires_at <= now())
          or (c.status = 'open' and c.deadline + interval '1 minute' <= now())
          or (c.status = 'waiting' and (
            exists (select 1 from customer_messages m where m.conversation_id = c.id
              and m.status in ('queued','reply_ready') and m.due_at <= now())
            or not exists (select 1 from customer_messages m where m.conversation_id = c.id
              and (m.status in ('queued','processing','reply_ready','sending')
                or m.received_at > now() - make_interval(secs => ${quietSeconds(tx, tx`c.agent_id`)}))))))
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

  /**
   * Without the runtime or a sender this process cannot answer, and a split
   * API process may be answering. It only ends conversations quiet past
   * WhatsApp's reply window, which a configured process would have closed
   * long before: their unanswered messages expire and the event is logged
   * without a summary.
   */
  private async sweepStale(workspace: string, stopped?: () => boolean) {
    const rows = await inWorkspace(
      this.sql,
      workspace,
      (tx) => tx<{ id: string }[]>`
        select c.id from customer_conversations c
        where c.channel = 'text' and c.line_id is not null
          and c.status in ('waiting','ringing','open')
          and not exists (select 1 from customer_messages m where m.conversation_id = c.id
            and m.received_at > now() - make_interval(secs => ${REPLY_WINDOW_MS / 1000 + 3600}))
        order by c.created_at limit 100`,
    );
    for (const { id } of rows) {
      if (stopped?.()) return;
      await inWorkspace(this.sql, workspace, async (tx) => {
        await lockSchemaShared(tx, workspace);
        const row = await lockConversation(tx, id);
        if (!['waiting', 'ringing', 'open'].includes(row.status)) return;
        const [recent] = await tx`select 1 from customer_messages where conversation_id = ${id}
          and received_at > clock_timestamp() - make_interval(secs => ${REPLY_WINDOW_MS / 1000 + 3600})
          limit 1`;
        if (recent) return;
        const message = await this.processingMessage(tx, id);
        if (message && (await this.mayHaveActed(tx, message)))
          await this.settle(tx, message.id, 'uncertain');
        await tx`update customer_messages set lease_until = null,
          status = case when status = 'sending' then 'uncertain' else 'expired' end
          where conversation_id = ${id} and status in ('queued','processing','reply_ready','sending')`;
        await closeLineConversation(tx, row, { outcome: 'answered', summary: '', transcript: [] });
      }).catch((error: unknown) =>
        log.error(`Customer message maintenance failed for ${id}: ${(error as Error).message}`),
      );
    }
  }

  private async processingMessage(tx: Tx, id: string) {
    const [message] = await tx<MessageRow[]>`select * from customer_messages
      where conversation_id = ${id} and status = 'processing' for update`;
    return message;
  }

  private async mayHaveActed(tx: Tx, message: MessageRow) {
    // Only a job the runtime claimed can have started an action.
    if (!message.claimed_at) return false;
    const [effect] = await tx`select 1 from customer_action_calls
      where conversation_id = ${message.conversation_id}
        and effect in ('write','send','create') and created_at >= ${message.claimed_at}`;
    return !!effect;
  }

  /** A job that was never claimed, or whose runtime died, goes back to waiting. */
  private recover(workspace: string, id: string) {
    return inWorkspace(this.sql, workspace, async (tx) => {
      const row = await lockConversation(tx, id);
      const lost =
        (row.status === 'ringing' && row.admission_expires_at <= new Date()) ||
        (row.status === 'open' && row.deadline.getTime() + 60_000 <= Date.now());
      if (!lost) return;
      const message = await this.processingMessage(tx, id);
      if (message) {
        if (await this.mayHaveActed(tx, message)) await this.settle(tx, message.id, 'uncertain');
        else
          await tx`update customer_messages set status = 'queued', lease_until = null,
            due_at = now() + interval '5 seconds' where id = ${message.id}`;
      }
      await tx`update customer_conversations set status = 'waiting', admission_hash = null,
        token_hash = null where id = ${id}`;
    });
  }

  /** After the quiet time the runtime writes the summary and the event is logged. */
  private async closeIfQuiet(workspace: string, id: string) {
    const closing = await inWorkspace(this.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      const row = await lockConversation(tx, id);
      if (row.status !== 'waiting') return undefined;
      const [state] = await tx<{ pending: boolean; last: Date | null; quiet: number }[]>`
        select bool_or(status in ('queued','processing','reply_ready','sending')) as pending,
          max(received_at) as last, ${quietSeconds(tx, tx`${row.agent_id}::uuid`)} as quiet
        from customer_messages where conversation_id = ${id}`;
      if (!state || state.pending) return undefined;
      const last = state.last?.getTime() ?? row.created_at.getTime();
      const quiet = state.quiet * 1000;
      if (Date.now() - last < quiet) return undefined;
      // Without a runtime, or after as long again of failed closes, log without a summary.
      if (!this.runtime || Date.now() - last >= 2 * quiet) {
        await closeLineConversation(tx, row, { outcome: 'answered', summary: '', transcript: [] });
        return undefined;
      }
      const admission = mintAdmission(workspace, id);
      await tx`update customer_conversations set status = 'ringing', admission_hash = ${admission.hash},
        admission_expires_at = now() + interval '60 seconds', line_closed_to_ingress = true,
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
  const [queued] = await tx`select 1 from customer_messages
      where conversation_id = ${row.id} and status = 'queued' limit 1`;
  if (queued && row.line_closed_to_ingress) {
    // A pre-upgrade close may already have accepted more messages. Drain those
    // before ending this conversation, even if a successor has since opened.
    await tx`update customer_conversations set status = 'waiting', admission_hash = null,
      token_hash = null where id = ${row.id}`;
    return null;
  }
  const [ending] = await tx<{ id: string }[]>`update customer_conversations
      set status = 'ended', ended_at = now(), admission_hash = null, token_hash = null
      where id = ${row.id} and status in ('open','waiting','ringing') returning id`;
  if (!ending) return null;
  if (queued) {
    const next = await openLineConversation(tx, row);
    await tx`update customer_messages set conversation_id = ${next}
        where conversation_id = ${row.id} and status = 'queued'`;
  }
  const transcript = await lineTranscript(tx, row.id);
  const [delivered] = await tx<{ sent: boolean; quiet: boolean }[]>`select
      bool_or(status = 'sent' or (status = 'uncertain' and reply is not null)) as sent,
      bool_and(status = 'no_answer') as quiet
      from customer_messages where conversation_id = ${row.id}`;
  // The outcome follows what reached the customer, not the runtime's say.
  const finish: CustomerFinish = {
    ...result,
    outcome: delivered?.sent ? 'answered' : delivered?.quiet ? 'no_answer_needed' : 'failed',
    transcript,
  };
  const [ended] = await tx<ConversationRow[]>`update customer_conversations
      set finish = ${tx.json(jsonValue(finish))}, outcome = ${finish.outcome}
      where id = ${row.id} returning *`;
  if (!ended) return null;
  const { definition } = await conversationVersion(tx, ended);
  return logCustomerEvent(tx, ended, definition, customerActor(ended, definition.name));
}

/** A sender's next live message conversation on a line, waiting for its first job. */
async function openLineConversation(
  tx: Tx,
  row: Pick<
    ConversationRow,
    'workspace_id' | 'agent_id' | 'version_id' | 'line_id' | 'caller_number' | 'model'
  >,
) {
  const [created] = await tx<{ id: string }[]>`insert into customer_conversations
    (workspace_id, agent_id, version_id, line_id, channel, caller_number, status,
     admission_expires_at, deadline, model, turns, created_at)
    values (${row.workspace_id}, ${row.agent_id}, ${row.version_id}, ${row.line_id}, 'text',
      ${row.caller_number}, 'waiting', now(), now(), ${tx.json(jsonValue(row.model))}, 0, clock_timestamp())
    returning id`;
  if (!created) throw new Error('Conversation insertion returned no row');
  return created.id;
}
