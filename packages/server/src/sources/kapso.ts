import {
  counterparty,
  type Evidence,
  isGroup,
  type KapsoMessage,
  kapsoMessage,
  messageEvents,
  origin,
  providerId,
  providerPhone as rawProviderPhone,
} from '@retainer/extension/whatsapp-provider';
import { z } from 'zod';
import { AppError } from '../errors.js';
import { normalizePhone } from '../records/derive.js';

export {
  authenticated,
  type Evidence,
  failureCode,
  kapsoMessage,
  providerId,
  textPayload,
  webhookObservation,
} from '@retainer/extension/whatsapp-provider';

export const whatsappUnavailable = () =>
  new AppError(503, 'whatsapp_unavailable', 'WhatsApp is temporarily unavailable.');

export const KAPSO_ORIGIN = 'https://api.kapso.ai';
export const KAPSO_REQUEST_TIMEOUT_MS = 6500;
const platform = '/platform/v1';

export type KapsoRequest = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  deadlineAt?: number;
};
export type KapsoResponse = { status: number; payload: unknown };
export type KapsoTransport = (request: KapsoRequest) => Promise<KapsoResponse>;
export type KapsoProvider = () => Kapso | undefined;

export function directKapsoTransport(key: string, fetcher = fetch): KapsoTransport {
  return async ({ method, path, body, deadlineAt }) => {
    const serialized = body === undefined ? null : JSON.stringify(body);
    // Check again here after encoding, immediately before starting provider I/O.
    const remaining =
      deadlineAt === undefined
        ? KAPSO_REQUEST_TIMEOUT_MS
        : Math.min(KAPSO_REQUEST_TIMEOUT_MS, deadlineAt - Date.now());
    if (remaining <= 0) throw new KapsoError(0);
    const response = await fetcher(KAPSO_ORIGIN + path, {
      method,
      redirect: 'error',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: serialized,
      signal: AbortSignal.timeout(remaining),
    });
    return {
      status: response.status,
      payload: response.status === 204 ? null : await response.json().catch(() => null),
    };
  };
}

export const localKapso: KapsoProvider = () => {
  const key = process.env.KAPSO_API_KEY?.trim();
  return key ? new Kapso(directKapsoTransport(key)) : undefined;
};

export function providerPhone(raw?: string | null) {
  const phone = rawProviderPhone(raw);
  return phone && normalizePhone(phone);
}
export function classify(message: KapsoMessage, evidence?: Evidence) {
  const remote = message.kapso.origin ?? undefined;
  if (
    evidence &&
    (message.kapso.direction !== evidence.direction ||
      (remote && evidence.origin && remote !== evidence.origin))
  )
    return;
  const source = origin.safeParse(remote ?? evidence?.origin);
  const remotePhone = counterparty(message);
  const recipient = providerPhone(remotePhone);
  if (
    !source.success ||
    !recipient ||
    isGroup(message) ||
    evidence?.group ||
    (evidence?.counterparty && providerPhone(evidence.counterparty) !== recipient)
  )
    return;
  const time = new Date(Number(message.timestamp) * 1000);
  if (!Number.isFinite(time.getTime()) || time <= new Date(0)) return;
  const incoming = message.kapso.direction === 'inbound';
  if (incoming && source.data === 'business_app') return;
  return {
    id: message.id,
    source: source.data,
    direction: message.kapso.direction,
    recipient,
    time,
    opensWindow:
      incoming &&
      source.data === 'cloud_api' &&
      [
        'text',
        'image',
        'video',
        'audio',
        'document',
        'sticker',
        'location',
        'contacts',
        'interactive',
        'button',
      ].includes(message.type),
    text: message.type === 'text' && message.text?.body.trim() ? message.text.body : undefined,
  };
}

export function replyWindow(inbound: Date | null, cutoff: Date | null, now: Date) {
  return (
    !!inbound &&
    inbound <= now &&
    (!cutoff || inbound > cutoff) &&
    now.getTime() < inbound.getTime() + 86_400_000
  );
}

export class KapsoError extends Error {
  constructor(
    readonly status: number,
    readonly providerCode?: number,
  ) {
    super('Kapso request failed');
  }
}
const items = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item) });
const data = <T extends z.ZodType>(item: T) => z.object({ data: item });
const link = z.object({
  id: providerId,
  url: z.url(),
  status: z.string(),
  expires_at: z.iso.datetime({ offset: true }).optional(),
  whatsapp_setup_status: z.string().nullish(),
  reconnect_phone_number: z.string().nullish(),
});
const phone = z.object({
  phone_number_id: providerId,
  customer_id: providerId,
  display_phone_number_normalized: z.string(),
  is_coexistence: z.boolean(),
  status: z.string(),
});
const subscription = z.object({
  id: providerId,
  url: z.string(),
  active: z.boolean(),
  buffer_enabled: z.boolean().nullish(),
  secret_key: z.string().nullish(),
  events: z.array(z.string()),
  // Kapso can omit the project from phone-scoped webhook responses.
  project_id: providerId.nullish(),
  phone_number_id: providerId,
});

function matchesSubscriptionScope(
  hook: z.infer<typeof subscription>,
  phone: string,
  project?: string,
) {
  return (
    hook.phone_number_id === phone &&
    (!project || hook.project_id == null || hook.project_id === project)
  );
}

export class Kapso {
  constructor(private readonly transport: KapsoTransport) {}

  private async request<T extends z.ZodType>(
    schema: T,
    path: string,
    method: KapsoRequest['method'] = 'GET',
    body?: unknown,
  ): Promise<z.output<T>> {
    try {
      const { status, payload } = await this.transport({ method, path, body });
      if (status < 200 || status > 299) {
        const code = z.object({ error: z.object({ code: z.number() }) }).safeParse(payload).data
          ?.error.code;
        throw new KapsoError(status, code);
      }
      const result = schema.safeParse(payload);
      if (!result.success) throw new KapsoError(0);
      return result.data;
    } catch (error) {
      if (error instanceof KapsoError) throw error;
      throw new KapsoError(0);
    }
  }

  async customer(attempt: string) {
    const query = new URLSearchParams({ external_customer_id: attempt });
    const customer = z.object({ id: providerId, external_customer_id: z.string().nullish() });
    const found = await this.request(items(customer), `${platform}/customers?${query}`);
    const matches = found.data.filter((row) => row.external_customer_id === attempt);
    if (matches.length > 1) throw new KapsoError(0);
    return (
      matches[0]?.id ??
      (
        await this.request(data(customer), `${platform}/customers`, 'POST', {
          customer: { name: 'Retainer WhatsApp', external_customer_id: attempt },
        })
      ).data.id
    );
  }

  setupLinks(customer: string) {
    return this.request(items(link), `${platform}/customers/${customer}/setup_links`);
  }

  async revokeSetupLink(customer: string, setupLink: string) {
    await this.request(
      z.unknown(),
      `${platform}/customers/${customer}/setup_links/${setupLink}`,
      'PATCH',
      { setup_link: { status: 'revoked' } },
    );
  }

  async createLink(customer: string, redirect: string, business?: string) {
    return (
      await this.request(data(link), `${platform}/customers/${customer}/setup_links`, 'POST', {
        setup_link: {
          allowed_connection_types: ['coexistence'],
          provision_phone_number: false,
          ...(business ? { reconnect_phone_number: business } : {}),
          success_redirect_url: redirect,
          failure_redirect_url: redirect,
        },
      })
    ).data;
  }

  async phones(customer: string) {
    return (
      await this.request(items(phone), `${platform}/whatsapp/phone_numbers?customer_id=${customer}`)
    ).data.filter((row) => row.customer_id === customer);
  }

  phone(phoneId: string) {
    return this.request(data(phone), `${platform}/whatsapp/phone_numbers/${phoneId}`);
  }

  async ensureSubscription(phoneId: string, url: string, secret: string, project?: string) {
    const path = `${platform}/whatsapp/phone_numbers/${phoneId}/webhooks`;
    const current = (await this.request(items(subscription), path)).data.filter(
      (item) => item.url === url,
    );
    if (current.length > 1) throw new KapsoError(0);
    const existing = current[0];
    const correct = (row: z.infer<typeof subscription>) =>
      row.url === url &&
      matchesSubscriptionScope(row, phoneId, project) &&
      row.active &&
      !row.buffer_enabled &&
      messageEvents.every((event) => row.events.includes(event));
    if (existing && correct(existing) && existing.secret_key === secret) return existing;
    if (existing && !matchesSubscriptionScope(existing, phoneId, project)) throw new KapsoError(0);
    const row = (
      await this.request(
        data(subscription),
        existing ? `${path}/${existing.id}` : path,
        existing ? 'PATCH' : 'POST',
        {
          whatsapp_webhook: {
            url,
            secret_key: secret,
            events: messageEvents,
            active: true,
            kind: 'kapso',
            buffer_enabled: false,
          },
        },
      )
    ).data;
    if (!correct(row)) throw new KapsoError(0);
    return row;
  }

  async removeCallback(phoneId: string, url: string, project?: string) {
    const path = `${platform}/whatsapp/phone_numbers/${phoneId}/webhooks`;
    const callbacks = (await this.request(items(subscription), path)).data.filter(
      (row) => row.url === url,
    );
    for (const row of callbacks) {
      if (!matchesSubscriptionScope(row, phoneId, project)) throw new KapsoError(0);
      await this.removeSubscription(phoneId, row.id);
    }
  }

  async removeSubscription(phoneId: string, webhook: string) {
    await this.request(
      z.unknown(),
      `${platform}/whatsapp/phone_numbers/${phoneId}/webhooks/${webhook}`,
      'DELETE',
    );
  }

  async release(phoneId: string) {
    await this.request(z.unknown(), `${platform}/whatsapp/phone_numbers/${phoneId}`, 'DELETE');
  }

  lookup(phoneId: string, id: string) {
    return this.request(
      kapsoMessage,
      `/meta/whatsapp/v24.0/${phoneId}/messages/${encodeURIComponent(id)}`,
    );
  }

  list(phoneId: string, after?: string) {
    const query = new URLSearchParams({ phone_number_id: phoneId, limit: '25' });
    if (after) query.set('after', after);
    return this.request(
      items(kapsoMessage).extend({
        paging: z.object({ next: z.string().nullish() }).optional(),
      }),
      `${platform}/whatsapp/messages?${query}`,
    );
  }

  async send(phoneId: string, recipient: string, body: string) {
    const result = await this.request(
      z.object({ messages: z.array(z.object({ id: providerId })).length(1) }),
      `/meta/whatsapp/v24.0/${phoneId}/messages`,
      'POST',
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: recipient.slice(1),
        type: 'text',
        text: { body, preview_url: false },
      },
    );
    const message = result.messages[0];
    if (!message) throw new KapsoError(0);
    return message.id;
  }
}
