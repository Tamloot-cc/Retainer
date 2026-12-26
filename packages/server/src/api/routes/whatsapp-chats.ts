import { setWhatsAppPageSchema, whatsAppChatFilters } from '@retainer/shared';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import { idParam, limitParam, readBody, zodError } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import {
  getWhatsAppChat,
  getWhatsAppPage,
  listWhatsAppChats,
  setWhatsAppPage,
  type WhatsAppChatsHost,
} from '../../whatsapp-chats/service.js';

const paging = { cursor: z.string().max(500).optional(), limit: z.string().optional() };
const chatQuery = z.strictObject(paging);
const chatsQuery = chatQuery.extend({
  ...whatsAppChatFilters,
  unmatched: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

/** A misspelled filter is refused, never ignored: ignoring it would widen the list. */
function query<T extends z.ZodType>(c: Context, schema: T): z.infer<T> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw zodError(parsed.error);
  return parsed.data;
}

/** The WhatsApp page under /v1 (docs/specs/whatsapp-page-v0.md §7). */
export function whatsappChatRoutes(app: Hono<AppEnv>, host: WhatsAppChatsHost) {
  const read = requireScope('read');
  app.get('/whatsapp-chats', read, async (c) => {
    const { cursor, limit: _limit, ...filters } = query(c, chatsQuery);
    const limit = limitParam(c, 50, 100);
    return c.json(await listWhatsAppChats(host, c.get('caller'), filters, { cursor, limit }));
  });
  app.get('/whatsapp-chats/page', read, async (c) =>
    c.json(await getWhatsAppPage(host, c.get('caller'))),
  );
  app.put('/whatsapp-chats/page', requireScope('write'), async (c) => {
    const { on } = await readBody(c, setWhatsAppPageSchema, 1024);
    return c.json(await setWhatsAppPage(host, c.get('caller'), on));
  });
  app.get('/whatsapp-chats/:id', read, async (c) => {
    const { cursor } = query(c, chatQuery);
    const limit = limitParam(c, 50, 100);
    return c.json(await getWhatsAppChat(host, c.get('caller'), idParam(c), { cursor, limit }));
  });
}
