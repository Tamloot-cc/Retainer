import { createHmac } from 'node:crypto';
import { splitMessage, WhatsAppAdapter, WhatsAppApiError } from '@chat-adapter/whatsapp';
import { parseMarkdown, text as textNode, toPlainText, walkAst } from 'chat';
import type { Sql } from '../db/client.js';
import { jsonValue } from '../db/tx.js';
import { log } from '../log.js';

export type WhatsAppMessageRequest = (body: unknown) => Promise<{ status: number; body: string }>;

export type WhatsAppSenderConfig = {
  phoneNumberId: string;
  businessNumber: string;
  template: string;
  language: string;
} & ({ accessToken: string; post?: never } | { accessToken?: never; post: WhatsAppMessageRequest });

export type WhatsAppConfig = WhatsAppSenderConfig & {
  appSecret: string;
  verifyToken: string;
  digestKey: string;
  origin: string;
};

// Keep the hosted egress function and Compose on the same Graph API version.
const graphApiVersion = 'v25.0';

export function postWhatsAppMessage(
  phoneNumberId: string,
  accessToken: string,
  body: unknown,
  signal = AbortSignal.timeout(5000),
) {
  return fetch(`https://graph.facebook.com/${graphApiVersion}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
  });
}

export type WhatsAppDM = {
  id: string;
  phone: string | undefined;
  sender: string | undefined;
  sentAt: Date;
  body: string | null;
};

export type WhatsAppRecipient = { phone?: string | undefined; sender?: string | undefined };

export interface WhatsAppTransport {
  sendCode(phone: string, code: string): Promise<void>;
  markAsRead(id: string): Promise<void>;
  typing(id: string): Promise<void>;
  react(recipient: WhatsAppRecipient, id: string, emoji: string): Promise<void>;
  sendPart(recipient: WhatsAppRecipient, text: string): Promise<string>;
}

export function replyParts(text: string, origin: string) {
  const ast = walkAst(parseMarkdown(text), (node) => {
    if (node.type !== 'link') return node;
    const target = URL.parse(node.url, origin);
    if (!target || !['http:', 'https:'].includes(target.protocol)) return node;
    const label = toPlainText({ type: 'root', children: [node] });
    return textNode(label === target.href ? label : `${label} (${target.href})`);
  });
  return splitMessage(toPlainText(ast));
}

export function refusedByMeta(error: unknown) {
  return (
    error instanceof WhatsAppApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.errorCode !== undefined
  );
}

type AdapterChat = Parameters<WhatsAppAdapter['initialize']>[0];
type Inbound = Parameters<WhatsAppAdapter['handleInboundMessage']>;
type Contact = NonNullable<Inbound[1]>;

/** A contact describes the sender only when its phone or user ID matches the message's. */
const contactMatches = (inbound: Inbound[0], contact: Contact | undefined): contact is Contact =>
  !!contact &&
  ((!!inbound.from && inbound.from === contact.wa_id) ||
    (!!inbound.from_user_id && inbound.from_user_id === contact.user_id));

type ReceiptOptions = NonNullable<Inbound[3]> & { save: (dm: WhatsAppDM) => void };

const quiet = {
  child: () => quiet,
  debug() {},
  error() {},
  info() {},
  warn() {},
};

/**
 * Use the adapter's Meta parser and identity state, with Retainer as its only
 * consumer. Chat's generic message concurrency and history would run before
 * the transactional inbox, so the adapter hands every incoming DM directly
 * to the receipt handler through its waitUntil hook.
 */
export class WhatsAppProvider extends WhatsAppAdapter implements WhatsAppTransport {
  private readonly ready: Promise<void>;

  constructor(
    sql: Sql,
    private readonly options: WhatsAppSenderConfig &
      Partial<Pick<WhatsAppConfig, 'appSecret' | 'verifyToken'>>,
    private readonly save?: (dm: WhatsAppDM) => Promise<void>,
    private readonly rotate?: (
      previous: string,
      current: string,
      timestamp?: string,
    ) => Promise<void>,
  ) {
    // Hosted delivery uses the post callback. The adapter handles parsing and
    // formatting but holds no Meta access token in that process.
    super({
      ...options,
      accessToken: options.accessToken ?? '',
      appSecret: options.appSecret ?? '',
      verifyToken: options.verifyToken ?? '',
      logger: quiet,
      userName: 'Retainer',
    });
    // The adapter only uses getState on this bridge. Inbox and conversation
    // state are owned by Retainer, including ordering, locks and dedupe.
    const state = {
      get: async (key: string) => {
        const [entry] = await sql<{ value: unknown }[]>`
          select value from agent_whatsapp_adapter_state
          where key = ${key} and expires_at > clock_timestamp()`;
        return entry?.value ?? null;
      },
      set: async (key: string, value: unknown) => {
        await sql`insert into agent_whatsapp_adapter_state (key, value, expires_at)
          values (${key}, ${sql.json(jsonValue(value))}, now() + interval '90 days')
          on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`;
      },
    };
    const bridge: Pick<AdapterChat, 'getState'> = {
      getState: () => state as ReturnType<AdapterChat['getState']>,
    };
    this.ready = this.initialize(bridge as AdapterChat);
  }

  override async handleWebhook(request: Request): Promise<Response> {
    await this.ready;
    if (request.method === 'GET') return super.handleWebhook(request);
    const body = await request.text();
    const { appSecret } = this.options;
    if (!appSecret || !this.verifySignature(body, request.headers.get('x-hub-signature-256')))
      return new Response('Invalid signature', { status: 401 });
    // Validate the signed envelope before the adapter can store aliases for
    // another phone ID, or select a contact from an unrelated batched DM.
    let filtered: string;
    try {
      const payload = JSON.parse(body);
      if (!Array.isArray(payload.entry)) return new Response('Invalid payload', { status: 400 });
      for (const entry of payload.entry) {
        if (!Array.isArray(entry.changes)) return new Response('Invalid payload', { status: 400 });
        entry.changes = entry.changes.filter(
          (change: { field: string; value?: { metadata?: { phone_number_id?: string } } }) =>
            ['messages', 'user_id_update'].includes(change.field) &&
            change.value?.metadata?.phone_number_id === this.phoneNumberId,
        );
      }
      filtered = JSON.stringify(payload);
    } catch {
      return new Response('Invalid payload', { status: 400 });
    }
    let saveFailed = false;
    let saved = Promise.resolve();
    const options: ReceiptOptions = {
      save: (dm) => {
        saved = saved
          .then(() => this.save?.(dm))
          .catch(() => {
            saveFailed = true;
            log.warn('WhatsApp receipt was not saved');
          });
      },
    };
    // The adapter verifies again. Sign only the subset of the already
    // authenticated envelope that belongs to this number.
    const headers = new Headers(request.headers);
    headers.set(
      'x-hub-signature-256',
      `sha256=${createHmac('sha256', appSecret).update(filtered).digest('hex')}`,
    );
    const response = await super
      .handleWebhook(new Request(request.url, { method: 'POST', headers, body: filtered }), options)
      .finally(() => saved);
    return saveFailed ? new Response('Receipt unavailable', { status: 503 }) : response;
  }

  protected override resolve(
    ...[inbound, contact, phoneId]: Parameters<WhatsAppAdapter['resolve']>
  ): ReturnType<WhatsAppAdapter['resolve']> {
    return super.resolve(inbound, contactMatches(inbound, contact) ? contact : undefined, phoneId);
  }

  protected override handleInboundMessage(...[inbound, contact, , options]: Inbound) {
    if (!this.save || !inbound.id || 'group_id' in inbound) return;
    // A reaction to one of the agent's messages asks for nothing.
    if (inbound.type === 'system' || inbound.type === 'reaction') return;
    const matched = contactMatches(inbound, contact);
    const phone = inbound.from ?? (matched ? contact.wa_id : undefined);
    const sender = inbound.from_user_id ?? (matched ? contact.user_id : undefined);
    if (
      phone === this.phoneNumberId ||
      phone === this.options.businessNumber ||
      (!phone && !sender)
    )
      return;
    const sentAt = new Date(Number(inbound.timestamp) * 1000);
    if (!Number.isFinite(sentAt.getTime()) || sentAt.getTime() > Date.now() + 60_000) return;
    const body = inbound.type === 'text' ? inbound.text?.body?.trim() || null : null;
    (options as ReceiptOptions | undefined)?.save?.({
      id: inbound.id,
      phone,
      sender,
      sentAt,
      body,
    });
  }

  protected override async handleUserIdUpdate(
    value: Parameters<WhatsAppAdapter['handleUserIdUpdate']>[0],
  ) {
    await super.handleUserIdUpdate(value);
    for (const update of value.user_id_update ?? []) {
      const { previous, current } = update.user_id ?? {};
      if (previous && current) await this.rotate?.(previous, current, update.timestamp);
    }
  }

  protected override async graphApiRequest<T = unknown>(path: string, body: unknown): Promise<T> {
    if (path !== `/${this.phoneNumberId}/messages`) throw new Error('Invalid WhatsApp send path');
    const result = this.options.post
      ? await this.options.post(body)
      : await postWhatsAppMessage(this.phoneNumberId, this.options.accessToken, body).then(
          async (response) => ({ status: response.status, body: await response.text() }),
        );
    if (result.status < 200 || result.status >= 300)
      throw new WhatsAppApiError('Meta refused the request', result.status, result.body);
    return JSON.parse(result.body) as T;
  }

  private thread(userWaId: string) {
    return this.encodeThreadId({ phoneNumberId: this.phoneNumberId, userWaId });
  }

  async sendCode(phone: string, code: string) {
    // Explicit phone destination. An alias learned from an earlier DM must
    // never redirect a proof of possession to a different account.
    const response = await this.graphApiRequest<{ messages?: { id: string }[] }>(
      `/${this.phoneNumberId}/messages`,
      {
        messaging_product: 'whatsapp',
        to: phone,
        type: 'template',
        template: {
          name: this.options.template,
          language: { code: this.options.language },
          components: [
            { type: 'body', parameters: [{ type: 'text', text: code }] },
            {
              type: 'button',
              sub_type: 'url',
              index: '0',
              parameters: [{ type: 'text', text: code }],
            },
          ],
        },
      },
    );
    if (!response.messages?.[0]?.id) throw new Error('Meta did not confirm the code send');
  }

  async sendPart({ phone, sender }: WhatsAppRecipient, text: string) {
    const thread = this.thread(sender ?? phone ?? '');
    const result = await this.sendSingleTextMessage(
      thread,
      this.decodeThreadId(thread),
      text,
      undefined,
      sender ? { recipient: sender } : { to: phone },
    );
    return result.id;
  }

  async typing(id: string) {
    await this.graphApiRequest(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: id,
      typing_indicator: { type: 'text' },
    });
  }

  async react({ phone, sender }: WhatsAppRecipient, id: string, emoji: string) {
    await this.graphApiRequest(`/${this.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...(sender ? { recipient: sender } : { to: phone }),
      type: 'reaction',
      reaction: { message_id: id, emoji },
    });
  }
}
