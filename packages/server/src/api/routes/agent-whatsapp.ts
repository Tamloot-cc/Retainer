import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { WhatsAppChannelConfig } from '../../agent-sessions/whatsapp-configuration.js';
import { WhatsAppLinks } from '../../agent-sessions/whatsapp-link.js';
import { WhatsAppProvider } from '../../agent-sessions/whatsapp-provider.js';
import { WhatsAppWorker } from '../../agent-sessions/whatsapp-worker.js';
import type { Sql } from '../../db/client.js';
import { AppError } from '../../errors.js';
import { readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { log } from '../../log.js';

export function agentWhatsAppIngress(
  app: Hono<AppEnv>,
  sql: Sql,
  config: WhatsAppChannelConfig,
  storeUrl: string,
) {
  const provider = new WhatsAppProvider(
    sql,
    config.provider,
    (dm) => links.receive(dm),
    (previous, current, timestamp) => links.rotate(previous, current, timestamp),
  );
  const links = new WhatsAppLinks(sql, config.provider, provider);
  const worker = new WhatsAppWorker(sql, provider, config.driver, storeUrl, config.provider.origin);
  const path = '/webhooks/agent/whatsapp';
  app.get(path, (c) => provider.handleWebhook(c.req.raw));
  app.post(path, bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
    const response = await provider.handleWebhook(c.req.raw);
    if (response.ok)
      await worker
        .dispatch(Date.now() + 2500)
        .catch(() => log.warn('WhatsApp dispatch wake failed'));
    return response;
  });
  return { links, provider, worker };
}

export function agentWhatsAppRoutes(app: Hono<AppEnv>, links: WhatsAppLinks | undefined) {
  const path = '/agent/whatsapp';
  const need = () => {
    if (!links) throw new AppError(404, 'not_found', 'WhatsApp is not configured.');
    return links;
  };
  app.get(path, async (c) =>
    c.json(
      links ? { available: true, ...(await links.status(c.get('caller'))) } : { available: false },
    ),
  );
  app.post(`${path}/code`, async (c) => {
    const { phone } = await readBody(c, z.strictObject({ phone: z.string().max(40) }), 1024);
    await need().send(c.get('caller'), phone);
    return c.body(null, 204);
  });
  app.post(`${path}/verify`, async (c) => {
    const { code } = await readBody(c, z.strictObject({ code: z.string().regex(/^\d{6}$/) }), 1024);
    await need().verify(c.get('caller'), code);
    return c.body(null, 204);
  });
  app.post(`${path}/switch`, async (c) => {
    const { workspaceId } = await readBody(c, z.strictObject({ workspaceId: z.uuid() }), 1024);
    const caller = c.get('caller');
    if (caller.workspaceId !== workspaceId)
      throw new AppError(400, 'invalid_request', 'Confirm the destination workspace.');
    await need().change(caller, 'switch');
    return c.body(null, 204);
  });
  app.delete(path, async (c) => {
    await need().change(c.get('caller'), 'disconnect');
    return c.body(null, 204);
  });
  app.get(`${path}/members`, async (c) => c.json(await need().adminList(c.get('caller'))));
  app.put(`${path}/members/:id`, async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) throw new AppError(404, 'not_found', 'Workspace member not found.');
    const { blocked } = await readBody(c, z.strictObject({ blocked: z.boolean() }), 1024);
    await need().setBlocked(c.get('caller'), id.data, blocked);
    return c.body(null, 204);
  });
}
