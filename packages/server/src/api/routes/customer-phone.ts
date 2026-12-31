import type { Hono } from 'hono';
import type { AppEnv } from '../../http/response.js';
import type { CustomerConversations } from '../../voice-agents/conversation.js';
import type { CustomerLines } from '../../voice-agents/lines.js';
import {
  callDetectionPath,
  callStatusPath,
  type OutboundCalls,
} from '../../voice-agents/outbound.js';
import { saveReceived } from '../../whatsapp-channel/messages.js';
import { callWebhooks, noReply, receivedMessage, signedForm } from './agent-phone.js';

const callPath = '/voice-agents/hooks/twilio/call';
const messagePath = '/voice-agents/hooks/twilio/message';
export function customerPhoneWebhook(
  app: Hono<AppEnv>,
  conversations: CustomerConversations,
  lines: CustomerLines,
  publicOrigin: string,
  calls?: OutboundCalls,
) {
  const credentials = conversations.agents.options.twilio;
  if (!credentials) return;

  callWebhooks(
    app,
    publicOrigin,
    credentials,
    { call: callPath, status: callStatusPath, detection: callDetectionPath },
    (call) => conversations.admitPhone({ ...call, key: credentials.authToken }),
    calls,
  );

  app.post(messagePath, async (c) => {
    const { profileName, at, ...received } = receivedMessage(
      await signedForm(c, messagePath, publicOrigin, credentials),
      credentials.accountSid,
    );
    try {
      // Automations answer phone numbers only.
      if (received.from.startsWith('+')) {
        // Stored before Twilio is answered, so a retry finds it and changes nothing.
        const filed = await lines.receive(received);
        // The reply is sent separately; the webhook answers with no message.
        if (filed) await lines.pump(filed.workspace, filed.conversation);
      }
    } finally {
      // The WhatsApp page's copy, whatever became of the answer. It never throws.
      await saveReceived(conversations.agents.sql, { ...received, profileName, at });
    }
    return noReply(c);
  });
}
