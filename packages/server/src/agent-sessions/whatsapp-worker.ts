import { createMastraStore, readChatMessages } from '@retainer/agent';
import { mintToken, WHATSAPP_JOB_PREFIX } from '../agent-runtime/tokens.js';
import { GRACE_MS, turnTokenWorkspace, verifyTurnToken } from '../agent-runtime/turns.js';
import {
  fenceWhatsAppLink,
  inWhatsAppRegistry,
  lockWhatsAppLink,
  lockWhatsAppRegistry,
  turnMessageIds,
  WHATSAPP_IDLE,
  WHATSAPP_IDLE_MS,
} from '../agent-runtime/whatsapp.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockMemberShared, lockWhatsAppAuthorization, type Tx } from '../db/tx.js';
import { log } from '../log.js';
import type { AgentTaskDriver } from './dispatch.js';
import { WHATSAPP_NOTICE, type WhatsAppNotice } from './whatsapp-link.js';
import { refusedByMeta, replyParts, type WhatsAppTransport } from './whatsapp-provider.js';
import { REACT_TOOL } from './whatsapp-reaction.js';

const REPLY_RETRY_MS = 5 * 60_000;

/** Whether inbox row `i` is its chat's next one to answer, so replies keep their order. */
const oldestUnanswered = (tx: Tx) => tx`not exists (
  select 1 from agent_whatsapp_inbox older where older.link_id = i.link_id
    and older.generation = i.generation and older.state in ('claimed','reply','sending')
    and (older.created_at, older.id) < (i.created_at, i.id)
)`;

type Delivery = {
  id: string;
  workspace_id: string | null;
  link_id: string | null;
  generation: number | null;
  session_id: string | null;
  turn_id: string | null;
  recipient: string | null;
  notice: WhatsAppNotice | null;
  announce_workspace: boolean;
  part: number;
  reply_started_at: Date;
  message_id: string | null;
  turn_status: string | null;
};

/** Locate the assistant text after this claim's user message, up to the
 * next user's message. Subsequent web turns and tool/reasoning parts are
 * outside the outbound payload. A reaction is part of the answer: text
 * around it is kept, and it can be the whole answer. */
export function visibleReply(
  messages: unknown[],
  userMessageId: string,
): { text: string; reacted: boolean } {
  const ui = messages as {
    id: string;
    role: string;
    parts: { type: string; text?: string; state?: string; output?: unknown }[];
  }[];
  const start = ui.findIndex((message) => message.role === 'user' && message.id === userMessageId);
  let reacted = false;
  if (start < 0) return { text: '', reacted };
  const answer: string[] = [];
  for (const message of ui.slice(start + 1)) {
    if (message.role === 'user') break;
    if (message.role !== 'assistant') continue;
    let text = '';
    for (const part of message.parts) {
      if (part.type === `tool-${REACT_TOOL}`) {
        const output = part.output as { error?: unknown } | undefined;
        reacted ||= part.state === 'output-available' && !output?.error;
        if (text.trim()) answer.push(text.trim());
        text = '';
      } else if (part.type.startsWith('tool-') || part.type === 'dynamic-tool') {
        answer.length = 0;
        text = '';
      } else if (part.type === 'text' && part.text) text += part.text;
    }
    if (text.trim()) answer.push(text);
  }
  return { text: answer.join('\n\n').trim(), reacted };
}

export class WhatsAppWorker {
  private store: ReturnType<typeof createMastraStore> | undefined;

  constructor(
    private readonly sql: Sql,
    private readonly provider: WhatsAppTransport,
    private readonly driver: AgentTaskDriver,
    private readonly storeUrl: string,
    private readonly origin: string,
  ) {}

  async dispose() {
    await this.store?.close();
    this.store = undefined;
  }

  async dispatch(deadline: number) {
    const due = await inWhatsAppRegistry(
      this.sql,
      (tx) => tx<{ id: string; workspace_id: string }[]>`
      select l.id, l.workspace_id from agent_whatsapp_links l
      join lateral (
        select i.created_at from agent_whatsapp_inbox i
        where i.link_id = l.id and i.generation = l.generation and i.state = 'waiting'
        order by i.created_at, i.id limit 1
      ) i on true
      where (l.dispatch_until is null or l.dispatch_until <= clock_timestamp())
      order by i.created_at limit 50`,
    );
    for (const { id, workspace_id: workspace } of due) {
      if (Date.now() >= deadline) break;
      await this.dispatchLink(id, workspace);
    }
  }

  /** Starts a chat's next turn if it is free and messages are waiting. */
  private async dispatchLink(id: string, workspace: string) {
    const handed = await inWorkspace(this.sql, workspace, async (tx) => {
      const [link] = await tx<{ session_id: string | null; generation: number }[]>`
        select session_id, generation from agent_whatsapp_links where id = ${id}
          and workspace_id = ${workspace} and (dispatch_until is null or dispatch_until <= clock_timestamp())
          for update skip locked`;
      if (!link) return undefined;
      const [busy] = await tx`select 1 from agent_turns where session_id = ${link.session_id}
        and stopped_at is null and deadline + make_interval(secs => ${GRACE_MS / 1000}) > clock_timestamp()`;
      if (busy) return undefined;
      const [waiting] = await tx`select 1 from agent_whatsapp_inbox where link_id = ${id}
        and generation = ${link.generation} and state = 'waiting' limit 1`;
      if (!waiting) return undefined;
      const { token, hash } = mintToken(WHATSAPP_JOB_PREFIX, workspace, id);
      await tx`update agent_whatsapp_links set dispatch_hash = ${hash},
        dispatch_until = clock_timestamp() + interval '30 seconds' where id = ${id}`;
      return token;
    });
    if (!handed) return;
    await this.driver.deliver({ sessionId: id, jobToken: handed }).catch(() => {
      log.warn('Dispatching WhatsApp agent work failed');
    });
  }

  async tick(deadline: number) {
    // A process can die after reserving or after sending a part. Once its
    // lease expires the delivery is unconfirmed. It is never sent again.
    const revoked = await inWhatsAppRegistry(this.sql, async (tx) => {
      await tx`update agent_whatsapp_inbox set state = 'done', outcome = 'unconfirmed', body = null, recipient = null,
      notice = null, provider_message_id = null
      where state = 'sending' and next_attempt_at <= clock_timestamp()`;
      return tx<{ id: string; workspace_id: string; user_id: string }[]>`
      select l.id, l.workspace_id, l.user_id from agent_whatsapp_links l
      where l.last_used_at <= clock_timestamp() - ${WHATSAPP_IDLE}::interval
        or not exists (select 1 from retainer_agent_access(l.user_id, l.workspace_id, null) a where a.role is not null)
      limit 50`;
    });
    for (const row of revoked) {
      if (Date.now() >= deadline) break;
      await inWorkspace(this.sql, row.workspace_id, async (tx) => {
        await lockMemberShared(tx, row.workspace_id, row.user_id);
        const link = await lockWhatsAppLink(tx, row.id);
        if (!link || link.workspace_id !== row.workspace_id) return;
        const [active] = await tx`select 1 from agent_whatsapp_links l
          cross join lateral retainer_agent_access(l.user_id, l.workspace_id, null) a
          where l.id = ${row.id} and l.last_used_at > clock_timestamp() - ${WHATSAPP_IDLE}::interval
            and a.role is not null`;
        if (active) return;
        await fenceWhatsAppLink(tx, link);
        await tx`delete from agent_whatsapp_links where id = ${row.id}`;
      });
    }
    await this.dispatch(deadline);

    // Discover linked outcomes in their workspace transaction, where the
    // ordinary turn RLS applies. Claimed rows also cover runtime crashes.
    const candidates = await inWhatsAppRegistry(
      this.sql,
      (tx) => tx<{ id: string; workspace_id: string | null }[]>`
      select i.id, i.workspace_id from agent_whatsapp_inbox i
      where i.state in ('claimed', 'reply') and ${oldestUnanswered(tx)} and next_attempt_at <= clock_timestamp()
      order by next_attempt_at, created_at limit 50`,
    );
    for (const row of candidates) {
      if (Date.now() + 8000 >= deadline) break;
      await this.deliver(row.id, row.workspace_id, deadline);
    }
    await inWhatsAppRegistry(this.sql, async (tx) => {
      await tx`delete from agent_whatsapp_inbox where created_at < now() - interval '14 days' and state = 'done'`;
      await tx`delete from agent_whatsapp_challenges where expires_at <= now()`;
    });
    await this
      .sql`delete from agent_whatsapp_receipts where created_at < now() - interval '14 days'`;
    await this.sql`delete from agent_whatsapp_rates where resets_at <= now()`;
    await this.sql`delete from agent_whatsapp_adapter_state where expires_at <= now()`;
  }

  /** Shows typing on the latest message a running turn answers. */
  async showTyping(token: string, sessionId: string) {
    const id = await inWorkspace(this.sql, turnTokenWorkspace(token), async (tx) => {
      const { live, access, turn } = await verifyTurnToken(tx, token, sessionId);
      return live && access.kind === 'whatsapp'
        ? (await turnMessageIds(tx, turn.id)).at(-1)
        : undefined;
    });
    if (id) await this.provider.typing(id).catch(() => log.warn('WhatsApp typing failed'));
  }

  /** Sends a closed turn's answer now, then starts the chat's next turn if
   * messages came in meanwhile. The regular pass picks up whatever this leaves. */
  async turnClosed(token: string, sessionId: string, deadline: number) {
    const workspace = turnTokenWorkspace(token);
    const closed = await inWorkspace(this.sql, workspace, async (tx) => {
      const { access, turn } = await verifyTurnToken(tx, token, sessionId);
      if (access.kind !== 'whatsapp' || !turn.stopped_at) return undefined;
      // A pass during the turn may have put the next look a few seconds away.
      const [row] = await tx<{ id: string }[]>`
        update agent_whatsapp_inbox i set next_attempt_at = clock_timestamp()
        where i.turn_id = ${turn.id} and i.state = 'claimed' and ${oldestUnanswered(tx)}
        returning i.id`;
      return { link: access.linkId, reply: row?.id };
    });
    if (!closed) return;
    if (closed.reply) await this.deliver(closed.reply, workspace, deadline);
    await this.dispatchLink(closed.link, workspace);
  }

  private async deliver(id: string, workspace: string | null, deadline: number) {
    while (Date.now() + 8000 < deadline && (await this.deliverPart(id, workspace))) {
      // Each accepted part frees the row for the next part or a revocation.
    }
  }

  private async deliverPart(id: string, workspace: string | null) {
    const scoped = <T>(fn: (tx: Tx) => Promise<T>) =>
      workspace ? inWorkspace(this.sql, workspace, fn) : inWhatsAppRegistry(this.sql, fn);
    const reservation = await scoped(async (tx) => {
      const [row] = await tx<
        (Delivery & { state: string; sent_at: Date; turn_deadline: Date | null })[]
      >`
        select i.*, t.message_id, t.status as turn_status, t.deadline as turn_deadline
        from agent_whatsapp_inbox i left join agent_turns t on t.id = i.turn_id
        where i.id = ${id} and i.workspace_id is not distinct from ${workspace}
          and i.state in ('claimed', 'reply') and i.next_attempt_at <= clock_timestamp()
        for update of i skip locked`;
      if (!row) return undefined;
      if (
        row.state === 'claimed' &&
        row.turn_status === 'running' &&
        row.turn_deadline &&
        row.turn_deadline.getTime() + GRACE_MS > Date.now()
      ) {
        await tx`update agent_whatsapp_inbox set next_attempt_at = now() + interval '5 seconds' where id = ${id}`;
        return undefined;
      }
      if (row.reply_started_at && Date.now() - row.reply_started_at.getTime() >= REPLY_RETRY_MS) {
        await this.finish(tx, id, 'retry_expired');
        return undefined;
      }
      // Free-form replies are valid only within the service window.
      if (
        Date.now() - row.sent_at.getTime() >= 86_400_000 ||
        (row.state === 'claimed' && !row.turn_status)
      ) {
        await this.finish(tx, id, 'expired');
        return undefined;
      }
      if (row.turn_id) {
        await tx`update agent_whatsapp_inbox set body = null, provider_message_id = null
          where turn_id = ${row.turn_id} and id <> ${row.id} and body is not null`;
      }
      const [reserved] = await tx<{ reply_started_at: Date }[]>`
        update agent_whatsapp_inbox set state = 'sending', body = null,
          reply_started_at = coalesce(reply_started_at, clock_timestamp()),
          next_attempt_at = clock_timestamp() + interval '30 seconds' where id = ${id}
        returning reply_started_at`;
      return { ...row, reply_started_at: reserved?.reply_started_at ?? new Date() };
    });
    if (!reservation) return;
    let text: string;
    try {
      text = await this.reply(reservation);
    } catch {
      // The store failed before a send was attempted. Safe to read again.
      await scoped(async (tx) => {
        await tx`update agent_whatsapp_inbox set state = 'reply', next_attempt_at = now() + interval '15 seconds'
          where id = ${id} and state = 'sending'`;
      });
      return;
    }

    return scoped(async (tx) => {
      let phone: string | undefined;
      let sender: string | undefined;
      let announce = reservation.announce_workspace;
      if (reservation.link_id && workspace) {
        const [subject] = await tx<{ user_id: string }[]>`select user_id from agent_whatsapp_links
          where id = ${reservation.link_id} and workspace_id = ${workspace}`;
        if (!subject) return this.finish(tx, id, 'revoked');
        await lockWhatsAppAuthorization(tx, workspace, subject.user_id);
        await lockMemberShared(tx, workspace, subject.user_id);
        const link = await lockWhatsAppLink(tx, reservation.link_id);
        if (
          !link ||
          link.workspace_id !== workspace ||
          link.generation !== reservation.generation ||
          Date.now() - link.last_used_at.getTime() >= WHATSAPP_IDLE_MS
        )
          return this.finish(tx, id, 'revoked');
        const [access] =
          await tx`select 1 from retainer_agent_access(${link.user_id}, ${workspace}, null)
          where role is not null`;
        if (!access) return this.finish(tx, id, 'revoked');
        if (reservation.session_id) {
          const [session] =
            await tx`select id from agent_sessions where id = ${reservation.session_id}
            and owner = ${`user:${link.user_id}`} and status = 'open' for update`;
          if (!session) return this.finish(tx, id, 'deleted');
        }
        announce ||= link.announce_workspace;
        if (announce) {
          const [ws] = await tx<
            { name: string }[]
          >`select name from workspaces where id = ${workspace}`;
          if (ws)
            text = `Connected to ${ws.name}.

${text}`.trim();
        }
        phone = link.phone;
        sender = link.sender_id ?? undefined;
      } else if (reservation.recipient) {
        if (reservation.recipient.startsWith('phone:')) phone = reservation.recipient.slice(6);
        if (reservation.recipient.startsWith('id:')) sender = reservation.recipient.slice(3);
        await lockWhatsAppRegistry(tx);
        const [linked] = await tx`select 1 from agent_whatsapp_links
          where (phone = ${phone ?? null} and phone_match) or sender_id = ${sender ?? null}`;
        if (linked) return this.finish(tx, id, 'linked');
      }
      const [sending] =
        await tx`select 1 from agent_whatsapp_inbox where id = ${id} and state = 'sending'
        and next_attempt_at > clock_timestamp() for update`;
      if (!sending) return;
      const parts = replyParts(text, this.origin);
      const part = parts[reservation.part];
      if (!text) return this.finish(tx, id, 'reacted');
      if ((!phone && !sender) || !part) return this.finish(tx, id, 'discarded');
      try {
        await this.provider.sendPart({ phone, sender }, part);
      } catch (error) {
        if (
          refusedByMeta(error) &&
          Date.now() - reservation.reply_started_at.getTime() < REPLY_RETRY_MS
        ) {
          await tx`update agent_whatsapp_inbox set state = 'reply',
            next_attempt_at = clock_timestamp() + interval '15 seconds' where id = ${id}`;
          return;
        }
        return this.finish(tx, id, 'unconfirmed');
      }
      if (announce && reservation.link_id)
        await tx`update agent_whatsapp_links set announce_workspace = false where id = ${reservation.link_id}`;
      if (reservation.part + 1 === parts.length) return this.finish(tx, id, 'accepted');
      await tx`update agent_whatsapp_inbox set state = 'reply', part = part + 1, announce_workspace = ${announce}, reply_started_at = null,
        next_attempt_at = clock_timestamp() where id = ${id}`;
      return true;
    });
  }

  /** What to send, empty when the agent answered with a reaction alone. */
  private async reply(row: Delivery) {
    if (row.notice) return WHATSAPP_NOTICE[row.notice];
    if (row.turn_status === 'context_limit_reached' || row.turn_status === 'history_rejected')
      return WHATSAPP_NOTICE.history;
    if (row.turn_status === 'limit_reached') return WHATSAPP_NOTICE.limit;
    if (row.turn_status === 'completed' && row.session_id && row.message_id) {
      this.store ??= createMastraStore({ connectionString: this.storeUrl, max: 2 });
      const messages = await readChatMessages(this.store, row.session_id);
      const { text, reacted } = visibleReply(messages, row.message_id);
      return text || (reacted ? '' : WHATSAPP_NOTICE.failed);
    }
    return WHATSAPP_NOTICE.failed;
  }

  private async finish(tx: Tx, id: string, outcome: string) {
    await tx`update agent_whatsapp_inbox set state = 'done', body = null, notice = null,
      recipient = null, provider_message_id = null, outcome = ${outcome} where id = ${id} and state <> 'done'`;
  }
}
