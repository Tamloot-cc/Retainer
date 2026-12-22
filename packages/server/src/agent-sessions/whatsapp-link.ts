import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import {
  fenceWhatsAppLink,
  inWhatsAppRegistry,
  lockWhatsAppLink,
  lockWhatsAppRegistry,
  revokeMemberWhatsApp,
  WHATSAPP_IDLE,
  type WhatsAppLink,
} from '../agent-runtime/whatsapp.js';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockMemberShared, setScope, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { WhatsAppConfig, WhatsAppDM, WhatsAppTransport } from './whatsapp-provider.js';

export const WHATSAPP_NOTICE = {
  setup: 'Connect WhatsApp in Retainer workspace settings to use the workspace agent.',
  late: 'That message arrived too late. Please send it again.',
  unsupported: 'Please send a text message to use the workspace agent.',
  limit: 'You reached today’s Retainer agent limit. Try again tomorrow.',
  history: 'This chat has reached its history limit. Send a new message to start a fresh chat.',
  failed: 'The Retainer agent couldn’t finish that message. You can check the chat in Retainer.',
} as const;

export type WhatsAppNotice = keyof typeof WHATSAPP_NOTICE;

/** A WhatsApp business-scoped user ID, as Meta sends it. */
const SENDER_ID = /^[\w.+-]{1,150}$/;

async function whatsappRate(tx: Tx, key: string, limit: number, seconds: number) {
  const [row] = await tx`
    insert into agent_whatsapp_rates (key, count, resets_at)
    values (${key}, 1, clock_timestamp() + make_interval(secs => ${seconds}))
    on conflict (key) do update set
      count = case when agent_whatsapp_rates.resets_at <= clock_timestamp()
        then 1 else agent_whatsapp_rates.count + 1 end,
      resets_at = case when agent_whatsapp_rates.resets_at <= clock_timestamp()
        then excluded.resets_at else agent_whatsapp_rates.resets_at end
    where agent_whatsapp_rates.resets_at <= clock_timestamp() or agent_whatsapp_rates.count < ${limit}
    returning key`;
  return !!row;
}

type Challenge = {
  phone: string;
  code_digest: string;
  session_digest: string;
  expires_at: Date;
  attempts: number;
};

const invalidCode = () => new AppError(400, 'invalid_code', 'The code is invalid or expired.');

function webIdentity(caller: Caller) {
  if (!caller.userId || caller.actor.type !== 'user' || caller.person?.check.kind !== 'session')
    throw new AppError(
      403,
      'forbidden',
      'Sign in to Retainer in your browser to connect WhatsApp.',
    );
  return { userId: caller.userId, sessionToken: caller.person.check.token };
}

async function allowLink(tx: Tx, workspaceId: string, userId: string) {
  await lockMemberShared(tx, workspaceId, userId);
  const [access] = await tx<{ role: string | null }[]>`
    select role from retainer_agent_access(${userId}::uuid, ${workspaceId}::uuid, null::uuid)`;
  const [blocked] = await tx`select 1 from agent_whatsapp_blocks
    where workspace_id = ${workspaceId} and user_id = ${userId}`;
  if (!access?.role || blocked)
    throw new AppError(403, 'forbidden', 'WhatsApp is disabled for you in this workspace.');
}

async function recheckWebSession(tx: Tx, caller: Caller, sessionToken: string, admin = false) {
  const [session] = await tx<{ role: string | null }[]>`
    select role from retainer_session_access(${sessionToken}, ${caller.workspaceId})
    where user_id = ${caller.userId ?? null}`;
  if (!session?.role || (admin && session.role !== 'admin'))
    throw new AppError(403, 'forbidden', 'Your session no longer has access to this action.');
}

export class WhatsAppLinks {
  constructor(
    private readonly sql: Sql,
    private readonly config: WhatsAppConfig,
    private readonly provider: WhatsAppTransport,
  ) {}

  private digest(...parts: string[]) {
    return createHmac('sha256', this.config.digestKey).update(JSON.stringify(parts)).digest('hex');
  }

  async status(caller: Caller) {
    const { userId } = webIdentity(caller);
    return inWhatsAppRegistry(this.sql, async (tx) => {
      await setScope(tx, caller.workspaceId);
      const [link] = await tx<{ current: boolean; masked: string; trusted: boolean }[]>`
      select workspace_id = ${caller.workspaceId} as current, right(phone, 4) as masked,
        trusted_at is not null as trusted
      from agent_whatsapp_links where user_id = ${userId}
        and last_used_at > clock_timestamp() - ${WHATSAPP_IDLE}::interval`;
      const [blocked] = await tx`select 1 from agent_whatsapp_blocks
      where workspace_id = ${caller.workspaceId} and user_id = ${userId}`;
      const [replaced] = await tx`select 1 from agent_whatsapp_notices
      where workspace_id = ${caller.workspaceId} and user_id = ${userId}`;
      return {
        connected: link?.current ?? false,
        connectedElsewhere: !!link && !link.current,
        trusted: !!link?.current && link.trusted,
        masked: link ? `•••• ${link.masked}` : null,
        blocked: !!blocked,
        replaced: !!replaced,
        chatUrl: link?.current ? `https://wa.me/${this.config.businessNumber}` : null,
      };
    });
  }

  async send(caller: Caller, value: string) {
    const { userId, sessionToken } = webIdentity(caller);
    const phone = value.trim().startsWith('+')
      ? parsePhoneNumberFromString(value, { extract: false })
      : undefined;
    if (!phone?.isValid())
      throw new AppError(400, 'invalid_phone', 'Enter a WhatsApp number with its country code.');
    const destination = phone.number.slice(1);
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const sessionDigest = this.digest('session', sessionToken);
    const codeDigest = this.digest(
      'code',
      destination,
      userId,
      caller.workspaceId,
      sessionDigest,
      code,
    );
    await inWhatsAppRegistry(this.sql, async (tx) => {
      await lockWhatsAppRegistry(tx);
      await setScope(tx, caller.workspaceId);
      await allowLink(tx, caller.workspaceId, userId);
      await recheckWebSession(tx, caller, sessionToken);
      if (
        !(await whatsappRate(tx, `member:${userId}`, 4, 3600)) ||
        !(await whatsappRate(tx, `phone:${this.digest('rate', destination)}`, 4, 3600)) ||
        !(await whatsappRate(tx, 'templates', 100, 3600))
      )
        throw new AppError(429, 'rate_limited', 'Too many codes were requested. Try again later.');
      await tx`
        insert into agent_whatsapp_challenges (user_id, workspace_id, phone, session_digest, code_digest, expires_at)
        values (${userId}, ${caller.workspaceId}, ${destination}, ${sessionDigest}, ${codeDigest}, clock_timestamp() + interval '10 minutes')
        on conflict (user_id) do update set workspace_id = excluded.workspace_id, phone = excluded.phone,
          session_digest = excluded.session_digest, code_digest = excluded.code_digest, attempts = 0,
          expires_at = excluded.expires_at`;
    });
    try {
      await this.provider.sendCode(destination, code);
    } catch {
      await inWorkspace(
        this.sql,
        caller.workspaceId,
        (tx) =>
          tx`delete from agent_whatsapp_challenges where user_id = ${userId} and code_digest = ${codeDigest}`,
      );
      throw new AppError(
        503,
        'delivery_failed',
        'WhatsApp did not confirm the code send. Request a new code.',
      );
    }
  }

  async verify(caller: Caller, code: string) {
    const { userId, sessionToken } = webIdentity(caller);
    const sessionDigest = this.digest('session', sessionToken);
    const accepted = await inWhatsAppRegistry(this.sql, async (tx) => {
      await lockWhatsAppRegistry(tx);
      await setScope(tx, caller.workspaceId);
      await allowLink(tx, caller.workspaceId, userId);
      await recheckWebSession(tx, caller, sessionToken);
      const [challenge] = await tx<Challenge[]>`
        select * from agent_whatsapp_challenges where user_id = ${userId}
          and workspace_id = ${caller.workspaceId} and session_digest = ${sessionDigest}
          and expires_at > clock_timestamp() and attempts < 5 for update`;
      if (!challenge) return false;
      const provided = this.digest(
        'code',
        challenge.phone,
        userId,
        caller.workspaceId,
        sessionDigest,
        code,
      );
      if (
        !timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(challenge.code_digest, 'hex'))
      ) {
        await tx`update agent_whatsapp_challenges set attempts = attempts + 1 where user_id = ${userId}`;
        return false;
      }
      const old = await tx<WhatsAppLink[]>`select * from agent_whatsapp_links
        where phone = ${challenge.phone} or user_id = ${userId} order by id for update`;
      for (const link of old) {
        await setScope(tx, link.workspace_id);
        await fenceWhatsAppLink(tx, link);
        if (link.user_id !== userId) {
          await tx`insert into agent_whatsapp_notices (workspace_id, user_id)
            values (${link.workspace_id}, ${link.user_id})
            on conflict (workspace_id, user_id) do update set created_at = clock_timestamp()`;
        }
        await tx`delete from agent_whatsapp_links where id = ${link.id}`;
      }
      await setScope(tx, caller.workspaceId);
      await tx`insert into agent_whatsapp_links (workspace_id, user_id, phone, activated_at, last_used_at)
        values (${caller.workspaceId}, ${userId}, ${challenge.phone}, clock_timestamp(), clock_timestamp())`;
      await tx`delete from agent_whatsapp_challenges where user_id = ${userId}`;
      await tx`delete from agent_whatsapp_notices where workspace_id = ${caller.workspaceId} and user_id = ${userId}`;
      return true;
    });
    if (!accepted) throw invalidCode();
  }

  async change(caller: Caller, action: 'switch' | 'disconnect') {
    const { userId, sessionToken } = webIdentity(caller);
    await inWhatsAppRegistry(this.sql, async (tx) => {
      await lockWhatsAppRegistry(tx);
      await recheckWebSession(tx, caller, sessionToken);
      const [link] = await tx<
        WhatsAppLink[]
      >`select * from agent_whatsapp_links where user_id = ${userId}
        and last_used_at > clock_timestamp() - ${WHATSAPP_IDLE}::interval for update`;
      if (!link) throw new AppError(404, 'not_found', 'No active WhatsApp connection.');
      if (action === 'disconnect' && link.workspace_id !== caller.workspaceId)
        throw new AppError(
          409,
          'wrong_workspace',
          'Open the connected workspace to disconnect WhatsApp.',
        );
      if (action === 'switch') {
        await setScope(tx, caller.workspaceId);
        await allowLink(tx, caller.workspaceId, userId);
        if (link.workspace_id === caller.workspaceId) return;
      }
      await setScope(tx, link.workspace_id);
      await fenceWhatsAppLink(tx, link);
      if (action === 'disconnect') {
        await tx`delete from agent_whatsapp_links where id = ${link.id}`;
        return;
      }
      await tx`update agent_whatsapp_links set workspace_id = ${caller.workspaceId},
        session_id = null, generation = generation + 1, trusted_at = null, activated_at = clock_timestamp(),
        last_used_at = clock_timestamp(), announce_workspace = true, dispatch_hash = null, dispatch_until = null where id = ${link.id}`;
    });
  }

  async adminList(caller: Caller) {
    this.admin(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const links = await tx<{ userId: string; masked: string; lastUsedAt: Date }[]>`
      select user_id as "userId", '•••• ' || right(phone, 4) as masked, last_used_at as "lastUsedAt"
      from agent_whatsapp_links where workspace_id = ${caller.workspaceId}
        and last_used_at > clock_timestamp() - ${WHATSAPP_IDLE}::interval`;
      const blocked = await tx<{ user_id: string }[]>`
      select user_id from agent_whatsapp_blocks where workspace_id = ${caller.workspaceId}`;
      return { links, blocked: blocked.map((row) => row.user_id) };
    });
  }

  async setBlocked(caller: Caller, userId: string, blocked: boolean) {
    this.admin(caller);
    const { sessionToken } = webIdentity(caller);
    await this.sql.begin(async (tx) => {
      await lockWhatsAppRegistry(tx);
      await recheckWebSession(tx, caller, sessionToken, true);
      await setScope(tx, caller.workspaceId);
      if (!blocked) {
        await tx`delete from agent_whatsapp_blocks where workspace_id = ${caller.workspaceId} and user_id = ${userId}`;
        return;
      }
      await lockMemberShared(tx, caller.workspaceId, userId);
      const [member] = await tx<{ role: string | null }[]>`
        select role from retainer_agent_access(${userId}::uuid, ${caller.workspaceId}::uuid, null::uuid)`;
      if (!member?.role) throw new AppError(404, 'not_found', 'Workspace member not found.');
      await tx`insert into agent_whatsapp_blocks (workspace_id, user_id)
        values (${caller.workspaceId}, ${userId}) on conflict do nothing`;
      await revokeMemberWhatsApp(tx, caller.workspaceId, userId);
    });
  }

  private admin(caller: Caller) {
    webIdentity(caller);
    if (!caller.scopes.includes('admin'))
      throw new AppError(403, 'forbidden', 'Workspace admin required.');
  }

  async receive(dm: WhatsAppDM) {
    const key = this.digest('wa', this.config.phoneNumberId, dm.id);
    const phone = dm.phone && /^\d{6,15}$/.test(dm.phone) ? dm.phone : undefined;
    const sender = dm.sender && SENDER_ID.test(dm.sender) ? dm.sender : undefined;
    if (!phone && !sender) return;
    const saved = await inWhatsAppRegistry(this.sql, async (tx) => {
      await lockWhatsAppRegistry(tx);
      const [duplicate] = await tx`insert into agent_whatsapp_receipts (key) values (${key})
        on conflict do nothing returning key`;
      if (!duplicate) return false;
      const matches = await tx<WhatsAppLink[]>`select * from agent_whatsapp_links
        where (phone = ${phone ?? null} and phone_match) or sender_id = ${sender ?? null} order by id`;
      // A mismatching business ID is never enrolled through the phone of
      // an account that has already supplied its own business ID.
      const candidate = matches.length === 1 ? matches[0] : undefined;
      if (matches.length > 1 || (candidate?.sender_id && sender && candidate.sender_id !== sender))
        return false;
      if (!candidate) {
        const target = sender ? `id:${sender}` : `phone:${phone}`;
        if (!(await whatsappRate(tx, `setup:${this.digest(target)}`, 1, 3600))) return false;
        if (!(await whatsappRate(tx, 'setup', 100, 3600))) return false;
        await tx`insert into agent_whatsapp_inbox (recipient, notice, state, sent_at)
          values (${target}, 'setup', 'reply', ${dm.sentAt})`;
        return false;
      }
      await setScope(tx, candidate.workspace_id);
      try {
        await allowLink(tx, candidate.workspace_id, candidate.user_id);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return false;
      }
      // Chat deletion can fence the binding while this receipt waits.
      // Meta timestamps have second precision, so accept only events
      // unambiguously newer than the currently locked activation.
      const link = await lockWhatsAppLink(tx, candidate.id);
      if (!link || dm.sentAt <= link.activated_at) return false;
      const [fresh] = await tx`update agent_whatsapp_links set last_used_at = clock_timestamp(),
        sender_id = coalesce(sender_id, ${sender ?? null})
        where id = ${link.id} and last_used_at > clock_timestamp() - ${WHATSAPP_IDLE}::interval returning id`;
      if (!fresh) return false;
      const notice =
        Date.now() - dm.sentAt.getTime() > 600_000
          ? 'late'
          : !dm.body || dm.body.length > 4096
            ? 'unsupported'
            : null;
      await tx`insert into agent_whatsapp_inbox (workspace_id, link_id, generation, session_id,
        provider_message_id, body, notice, state, sent_at, created_at)
        values (${link.workspace_id}, ${link.id}, ${link.generation}, ${link.session_id},
          ${dm.id}, ${notice ? null : dm.body}, ${notice}, ${notice ? 'reply' : 'waiting'}, ${dm.sentAt}, clock_timestamp())`;
      return true;
    });
    if (saved) await this.provider.markAsRead(dm.id).catch(() => {});
  }

  async rotate(previous: string, current: string, timestamp?: string) {
    if (!SENDER_ID.test(previous) || !SENDER_ID.test(current) || previous === current) return;
    const at = timestamp ? new Date(Number(timestamp) * 1000) : null;
    if (at && (!Number.isFinite(at.getTime()) || at.getTime() > Date.now() + 60_000)) return;
    const key = this.digest(
      'rotation',
      this.config.phoneNumberId,
      previous,
      current,
      timestamp ?? '',
    );
    await inWhatsAppRegistry(this.sql, async (tx) => {
      await lockWhatsAppRegistry(tx);
      const [receipt] = await tx`insert into agent_whatsapp_receipts (key) values (${key})
        on conflict do nothing returning key`;
      if (!receipt) return;
      await tx`update agent_whatsapp_links set sender_id = ${current}, phone_match = false
        where sender_id = ${previous} and activated_at < coalesce(${at}::timestamptz, clock_timestamp())
        and not exists (select 1 from agent_whatsapp_links where sender_id = ${current})`;
    });
  }
}
