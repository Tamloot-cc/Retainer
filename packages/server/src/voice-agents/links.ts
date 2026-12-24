import { createHash } from 'node:crypto';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import type { CustomerConversations } from './conversation.js';
import { loadAgent } from './service.js';

/** Web calls per client address per minute (spec §12). */
const WEB_CALLS_PER_MINUTE = 10;
const SLUG = /^[A-Za-z0-9]{16,64}$/;
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const unavailable = () => notFound('web link');

/** Cloudflare's server-side check of a Turnstile token. */
export async function verifyTurnstile(secret: string, token: string, remoteIp?: string) {
  const form = new URLSearchParams({ secret, response: token });
  if (remoteIp) form.set('remoteip', remoteIp);
  try {
    const response = await fetch(SITEVERIFY, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { success?: unknown };
    return body.success === true;
  } catch {
    return false;
  }
}

/**
 * Public web links (spec §9): a page with a talk button, no account. A
 * start passes a Turnstile challenge, comes from the web app's origin and
 * stays within the per-address limit before the usual admission.
 */
export class CustomerLinks {
  constructor(
    private readonly conversations: CustomerConversations,
    private readonly webOrigin: string,
  ) {}

  private get sql(): Sql {
    return this.conversations.agents.sql;
  }

  private get turnstile() {
    const { turnstile, voice } = this.conversations.agents.options;
    return turnstile && voice ? turnstile : undefined;
  }

  private async resolve(slug: string) {
    if (!SLUG.test(slug) || !this.turnstile) throw unavailable();
    const [route] = await this.sql<{ workspace: string | null }[]>`
      select retainer_customer_link_workspace(${slug}) as workspace`;
    if (!route?.workspace) throw unavailable();
    return route.workspace;
  }

  private async line(tx: Tx, slug: string) {
    const [line] = await tx<{ id: string; agent_id: string }[]>`select id, agent_id
      from voice_agent_lines where slug = ${slug} and detached_at is null`;
    if (!line) throw unavailable();
    const agent = await loadAgent(tx, line.agent_id);
    if (!agent.active_version_id || agent.pause_reason || agent.channels_off.includes('phone'))
      throw unavailable();
    return { line, agent };
  }

  async describe(slug: string) {
    const turnstile = this.turnstile;
    const workspace = await this.resolve(slug);
    const { agent } = await inWorkspace(this.sql, workspace, (tx) => this.line(tx, slug));
    return { name: agent.name, siteKey: turnstile?.siteKey ?? '' };
  }

  async start(input: {
    slug: string;
    token: string;
    origin: string | undefined;
    remoteIp: string | undefined;
  }) {
    const turnstile = this.turnstile;
    if (!turnstile) throw unavailable();
    if (input.origin !== this.webOrigin)
      throw new AppError(403, 'invalid_origin', 'Start the call from its web page');
    const workspace = await this.resolve(input.slug);
    if (!(await this.withinLimit(input.remoteIp)))
      throw new AppError(429, 'rate_limited', 'Too many calls from this address. Try again soon.');
    const verified = turnstile.verify
      ? await turnstile.verify(input.token, input.remoteIp)
      : !!turnstile.secret &&
        (await verifyTurnstile(turnstile.secret, input.token, input.remoteIp));
    if (!verified)
      throw new AppError(403, 'challenge_failed', 'The browser check failed. Try again.');
    const { line, agent } = await inWorkspace(this.sql, workspace, (tx) =>
      this.line(tx, input.slug),
    );
    return this.conversations.admitPublished(workspace, agent.id, 'voice', undefined, line.id);
  }

  /** Counts one start per address and minute. Addresses without one share a count. */
  private async withinLimit(remoteIp: string | undefined) {
    const digest = createHash('sha256')
      .update(remoteIp ?? 'unknown')
      .digest('base64url');
    const [row] = await this.sql`
      insert into agent_whatsapp_rates (key, count, resets_at)
      values (${`customer-web:${digest}`}, 1, clock_timestamp() + interval '1 minute')
      on conflict (key) do update set
        count = case when agent_whatsapp_rates.resets_at <= clock_timestamp()
          then 1 else agent_whatsapp_rates.count + 1 end,
        resets_at = case when agent_whatsapp_rates.resets_at <= clock_timestamp()
          then excluded.resets_at else agent_whatsapp_rates.resets_at end
      where agent_whatsapp_rates.resets_at <= clock_timestamp()
        or agent_whatsapp_rates.count < ${WEB_CALLS_PER_MINUTE}
      returning key`;
    return !!row;
  }
}
