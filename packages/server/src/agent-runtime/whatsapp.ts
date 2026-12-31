import { cancelTurn } from '../db/agent-cancellation.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';

export const WHATSAPP_IDLE = '90 days';
export const WHATSAPP_IDLE_MS = 90 * 86_400_000;

/** Channel-wide identity and queue operations, with access scoped to this transaction. */
export async function inWhatsAppRegistry<T>(sql: Sql, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx`select set_config('app.agent_whatsapp_registry', 'on', true)`;
    return fn(tx);
  })) as T;
}

export type WhatsAppLink = {
  id: string;
  user_id: string;
  workspace_id: string;
  session_id: string | null;
  phone: string;
  sender_id: string | null;
  generation: number;
  activated_at: Date;
  last_used_at: Date;
  announce_workspace: boolean;
  dispatch_hash: string | null;
};

export async function lockWhatsAppLink(tx: Tx, id: string) {
  const [link] = await tx<WhatsAppLink[]>`
    select * from agent_whatsapp_links where id = ${id} for update`;
  return link;
}

/** The editor or admin whose usable link has this phone (digits, no plus) and predates the message. */
export async function linkedTeammate(tx: Tx, workspaceId: string, phone: string, at: Date) {
  const [teammate] = await tx<{ id: string; name: string }[]>`
    update agent_whatsapp_links l set last_used_at=clock_timestamp()
    from retainer_workspace_members() m
    where m.user_id=l.user_id and l.workspace_id=${workspaceId} and l.phone=${phone} and l.phone_match
      and l.activated_at < ${at} and l.last_used_at > clock_timestamp() - ${WHATSAPP_IDLE}::interval
      and not m.disabled and m.role in ('admin','editor') and not exists (select 1 from agent_whatsapp_blocks b
        where b.workspace_id=l.workspace_id and b.user_id=l.user_id) returning l.user_id as id,m.name`;
  return teammate;
}

/** Meta's IDs of the messages a turn answers, in the order the agent reads them. */
export async function turnMessageIds(tx: Tx, turnId: string) {
  const rows = await tx<{ provider_message_id: string | null }[]>`
    select provider_message_id from agent_whatsapp_inbox
    where turn_id = ${turnId} order by created_at, id`;
  return rows.map((row) => row.provider_message_id);
}

/** The sender registry is global, so moves and linking serialize across workspaces. */
export async function lockWhatsAppRegistry(tx: Tx) {
  await tx`select pg_advisory_xact_lock(21423, 0)`;
}

export async function fenceWhatsAppLink(tx: Tx, link: WhatsAppLink) {
  if (link.session_id) {
    await tx`select id from agent_sessions where id = ${link.session_id} for update`;
    const [active] = await tx`select id from agent_turns
      where session_id = ${link.session_id} and status = 'running'
        and access->>'kind' = 'whatsapp' and access->>'linkId' = ${link.id}`;
    if (active) await cancelTurn(tx, link.session_id);
  }
  await tx`update agent_whatsapp_inbox set body = null, provider_message_id = null,
    recipient = null, notice = null, state = 'done'
    where link_id = ${link.id} and generation = ${link.generation} and (state <> 'done' or body is not null)`;
}

export async function revokeMemberWhatsApp(tx: Tx, workspaceId: string, userId: string) {
  const [link] = await tx<WhatsAppLink[]>`select * from agent_whatsapp_links
    where workspace_id = ${workspaceId} and user_id = ${userId} for update`;
  if (link) {
    await fenceWhatsAppLink(tx, link);
    await tx`delete from agent_whatsapp_links where id = ${link.id}`;
  }
  await tx`delete from agent_whatsapp_challenges
    where workspace_id = ${workspaceId} and user_id = ${userId}`;
}
