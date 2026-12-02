import { messageEvents, providerId, textPayload } from '@retainer/extension/whatsapp-provider';
import { z } from 'zod';
import { publicOriginSchema } from '../config.js';
import {
  directKapsoTransport,
  KAPSO_ORIGIN,
  type KapsoResponse,
  type KapsoTransport,
} from '../sources/kapso.js';

const bodyLimit = 65_536;
const responseLimit = 4 * 1024 * 1024;
const customer = z.strictObject({
  customer: z.strictObject({
    name: z.literal('Retainer WhatsApp'),
    external_customer_id: z.uuid(),
  }),
});
const phone = z.string().regex(/^\+[1-9]\d{5,14}$/);
const setupLink = z.strictObject({
  setup_link: z.strictObject({
    allowed_connection_types: z.tuple([z.literal('coexistence')]),
    provision_phone_number: z.literal(false),
    reconnect_phone_number: phone.optional(),
    success_redirect_url: z.string(),
    failure_redirect_url: z.string(),
  }),
});
const revokeSetupLink = z.strictObject({
  setup_link: z.strictObject({ status: z.literal('revoked') }),
});
const subscription = z.strictObject({
  whatsapp_webhook: z.strictObject({
    url: z.string(),
    secret_key: z.string().regex(/^[0-9a-f]{64}$/),
    events: z.tuple([
      z.literal(messageEvents[0]),
      z.literal(messageEvents[1]),
      z.literal(messageEvents[2]),
    ]),
    active: z.literal(true),
    kind: z.literal('kapso'),
    buffer_enabled: z.literal(false),
  }),
});
const send = z.strictObject({
  messaging_product: z.literal('whatsapp'),
  recipient_type: z.literal('individual'),
  to: z.string().regex(/^[1-9]\d{5,14}$/),
  type: z.literal('text'),
  text: z.strictObject({ body: textPayload, preview_url: z.literal(false) }),
});
const invocation = z.strictObject({
  protocolVersion: z.literal(1),
  deadlineAt: z.number().int().positive(),
  method: z.enum(['GET', 'POST', 'PATCH', 'DELETE']),
  path: z.string().startsWith('/').max(16_384),
  body: z.unknown().optional(),
});

function id(value: string | undefined) {
  if (value === undefined) return false;
  const decoded = decodeURIComponent(value);
  return decoded !== '.' && decoded !== '..' && providerId.safeParse(decoded).success;
}

function setupRedirect(value: string, publicOrigin: string) {
  const url = new URL(value);
  return (
    url.protocol === 'https:' &&
    url.origin === publicOrigin &&
    !url.username &&
    !url.password &&
    !url.hash &&
    /^\/app\/w\/[^/]+\/extensions$/.test(url.pathname) &&
    url.search === '?whatsapp=refresh'
  );
}

function webhookAddress(value: string, publicOrigin: string) {
  const url = new URL(value);
  const callback = url.pathname.match(/^\/extensions\/hooks\/installations\/([^/]+)\/messages$/);
  return (
    url.protocol === 'https:' &&
    url.origin === publicOrigin &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    z.uuid().safeParse(callback?.[1]).success
  );
}

function supported(raw: unknown, publicOrigin?: string) {
  const input = invocation.safeParse(raw);
  if (!input.success || !publicOrigin) return;
  const { method, path, body } = input.data;
  if (Buffer.byteLength(JSON.stringify(input.data)) > bodyLimit) return;
  const url = new URL(path, KAPSO_ORIGIN);
  if (url.origin !== KAPSO_ORIGIN || path !== url.pathname + url.search || url.hash) return;
  const query = url.searchParams;
  const bodyless = body === undefined;
  const parts = url.pathname.split('/');
  const scope = parts.slice(1, 3).join('/');
  const resource = parts[3];

  if (scope === 'platform/v1' && resource === 'customers') {
    if (parts.length === 4) {
      if (
        method === 'GET' &&
        bodyless &&
        query.size === 1 &&
        z.uuid().safeParse(query.get('external_customer_id')).success
      )
        return input.data;
      if (method === 'POST' && !url.search && customer.safeParse(body).success) return input.data;
      return;
    }
    if (!id(parts[4]) || parts[5] !== 'setup_links' || url.search) return;
    if (
      parts.length === 7 &&
      id(parts[6]) &&
      method === 'PATCH' &&
      revokeSetupLink.safeParse(body).success
    )
      return input.data;
    if (parts.length !== 6) return;
    if (method === 'GET' && bodyless) return input.data;
    if (method === 'POST') {
      const link = setupLink.safeParse(body).data?.setup_link;
      if (
        link &&
        link.success_redirect_url === link.failure_redirect_url &&
        setupRedirect(link.success_redirect_url, publicOrigin)
      )
        return input.data;
    }
    return;
  }

  if (scope === 'platform/v1' && resource === 'whatsapp') {
    const collection = parts[4];
    if (parts.length === 5 && method === 'GET' && bodyless) {
      if (
        collection === 'phone_numbers' &&
        query.size === 1 &&
        id(query.get('customer_id') ?? undefined)
      )
        return input.data;
      if (
        collection === 'messages' &&
        id(query.get('phone_number_id') ?? undefined) &&
        query.get('limit') === '25' &&
        (query.size === 2 || (query.size === 3 && !!query.get('after')))
      )
        return input.data;
      return;
    }
    if (collection !== 'phone_numbers' || !id(parts[5]) || url.search) return;
    if (parts.length === 6 && (method === 'GET' || method === 'DELETE') && bodyless)
      return input.data;
    if (parts[6] !== 'webhooks') return;
    if (parts.length === 7 && method === 'GET' && bodyless) return input.data;
    if (parts.length === 8 && id(parts[7]) && method === 'DELETE' && bodyless) return input.data;
    if (
      (parts.length === 7 && method === 'POST') ||
      (parts.length === 8 && id(parts[7]) && method === 'PATCH')
    ) {
      const hook = subscription.safeParse(body).data?.whatsapp_webhook;
      if (hook && webhookAddress(hook.url, publicOrigin)) return input.data;
    }
    return;
  }

  if (
    scope === 'meta/whatsapp' &&
    resource === 'v24.0' &&
    id(parts[4]) &&
    parts[5] === 'messages' &&
    !url.search
  ) {
    if (parts.length === 6 && method === 'POST' && send.safeParse(body).success) return input.data;
    if (parts.length === 7 && method === 'GET' && id(parts[6]) && bodyless) return input.data;
  }
}

const unavailable: KapsoResponse = { status: 0, payload: null };
const providerError = z.object({ error: z.object({ code: z.number() }) });

/** IAM-only invocation target. This function needs the project key and internet egress. */
export async function serveKapso(
  event: unknown,
  publicOrigin: string | undefined,
  transport: KapsoTransport | undefined,
): Promise<KapsoResponse> {
  try {
    const request = supported(event, publicOrigin);
    if (!request || !transport || request.deadlineAt <= Date.now()) return unavailable;
    const response = await transport(request);
    if (response.status < 200 || response.status > 299)
      return {
        status: response.status,
        payload: providerError.safeParse(response.payload).data ?? null,
      };
    if (Buffer.byteLength(JSON.stringify(response)) > responseLimit) return unavailable;
    return response;
  } catch {
    return unavailable;
  }
}

/** Hosted entry point. Network and IAM configuration belong to retainer-cloud. */
export function handler(event: unknown) {
  const key = process.env.KAPSO_API_KEY?.trim();
  return serveKapso(
    event,
    publicOriginSchema.safeParse(process.env.RETAINER_PUBLIC_ORIGIN).data,
    key ? directKapsoTransport(key) : undefined,
  );
}
