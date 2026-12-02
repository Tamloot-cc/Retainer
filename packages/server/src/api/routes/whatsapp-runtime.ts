import type { Hono } from 'hono';
import type { Sql } from '../../db/client.js';
import { AppError } from '../../errors.js';
import type { SecretBroker } from '../../extension-runtime/secrets.js';
import { idParam } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { KapsoError, type KapsoProvider, localKapso } from '../../sources/kapso.js';
import { runWhatsApp, whatsappSetup } from '../../sources/whatsapp-sync.js';

export function whatsappRuntimeRoutes(
  app: Hono<AppEnv>,
  sql: Sql,
  broker?: SecretBroker,
  origin?: string,
  whatsappProvider: KapsoProvider = localKapso,
) {
  const unavailable = () =>
    new AppError(503, 'whatsapp_unavailable', 'WhatsApp is temporarily unavailable.');
  for (const action of ['context', 'provision', 'run'] as const) {
    app.post(`/extensions/:id/runtime/whatsapp/${action}`, async (c) => {
      const provider = whatsappProvider();
      if (!origin || !broker || !provider) throw unavailable();
      try {
        const id = idParam(c),
          caller = c.get('caller');
        return c.json(
          action === 'run'
            ? await runWhatsApp(sql, caller, id, { origin, broker, provider })
            : await whatsappSetup(
                sql,
                caller,
                id,
                action === 'provision' ? { broker, origin, provider } : undefined,
              ),
        );
      } catch (error) {
        if (error instanceof KapsoError) throw unavailable();
        if (error instanceof AppError) throw error;
        throw new AppError(500, 'internal', 'WhatsApp runtime failed internally.');
      }
    });
  }
}
