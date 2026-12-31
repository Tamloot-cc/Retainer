import type { Sql } from '../db/client.js';
import { CustomerSendRefused } from '../voice-agent-runtime/provider.js';
import {
  providerRejected,
  type WhatsAppProvider,
} from '../voice-agent-runtime/whatsapp-transport.js';
import { type SentMessage, saveSent } from '../whatsapp-channel/messages.js';

export type MessageCopy = Omit<SentMessage, 'status' | 'providerMessageId' | 'at'>;
type Accepted = Awaited<ReturnType<WhatsAppProvider['send']>>;

/**
 * Sends a WhatsApp message, then saves a copy for the WhatsApp page. The
 * caller gets exactly what the provider answered or threw, whatever happens
 * to the copy (docs/specs/whatsapp-page-v0.md §3).
 */
export async function sendWithCopy<T extends Accepted | void>(
  sql: Sql,
  copy: MessageCopy,
  send: () => Promise<T>,
): Promise<T> {
  const at = new Date();
  let result: T;
  try {
    result = await send();
  } catch (error) {
    const status = error instanceof CustomerSendRefused ? 'failed' : 'uncertain';
    await saveSent(sql, { ...copy, at, status });
    throw error;
  }
  await saveSent(sql, {
    ...copy,
    at,
    status: result && providerRejected(result) ? 'failed' : 'sent',
    providerMessageId: result?.messageSid,
  });
  return result;
}
