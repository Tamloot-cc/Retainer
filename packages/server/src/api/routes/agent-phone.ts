import type { Hono } from 'hono';
import { receiveWhatsApp } from '../../agents/inbound.js';
import { type AgentWhatsApp, agentWhatsAppStatusPath } from '../../agents/whatsapp-send.js';
import type { Sql } from '../../db/client.js';
import type { AppEnv } from '../../http/response.js';
import {
  type Credentials,
  noReply,
  receivedMessage,
  signedForm,
  whatsappStatusWebhook,
} from './customer-phone.js';

const messagePath = '/agents/hooks/twilio/message';

/**
 * Twilio's webhooks for the numbers agents answer (agents-rebuild-step-3 §5.2).
 * A message is answered once it is saved, routed and its agent was woken, and
 * never waits for the pause or the run. A failure is an error, so Twilio sends
 * the message again.
 */
export function agentPhoneWebhooks(
  app: Hono<AppEnv>,
  sql: Sql,
  publicOrigin: string,
  credentials: Credentials,
  whatsapp?: AgentWhatsApp,
) {
  app.post(messagePath, async (c) => {
    const form = await signedForm(c, messagePath, publicOrigin, credentials);
    await receiveWhatsApp(sql, receivedMessage(form, credentials.accountSid));
    return noReply(c);
  });
  if (whatsapp)
    whatsappStatusWebhook(app, publicOrigin, credentials, whatsapp, agentWhatsAppStatusPath);
}
