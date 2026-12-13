import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import type { CustomerLinks } from '../../voice-agents/links.js';

/** A voice agent's public web link: no account, a challenge, then a voice admission. */
export function customerLinkRoutes(
  app: Hono<AppEnv>,
  links: CustomerLinks,
  clientIp?: (c: Context<AppEnv>) => string | undefined,
) {
  app.get('/voice-agents/lines/:slug', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await links.describe(c.req.param('slug')));
  });
  app.post('/voice-agents/lines/:slug/start', async (c) => {
    const { turnstileToken } = await readBody(
      c,
      z.strictObject({ turnstileToken: z.string().min(1).max(4096) }),
      8192,
    );
    c.header('Cache-Control', 'no-store');
    return c.json(
      await links.start({
        slug: c.req.param('slug'),
        token: turnstileToken,
        origin: c.req.header('origin'),
        remoteIp: clientIp?.(c),
      }),
    );
  });
}
