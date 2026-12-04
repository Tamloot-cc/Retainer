import twilio from 'twilio';
import { type CustomerMessageSender, CustomerSendRefused } from './service.js';

/** Twilio's codes for a sender or account over its rate (sent again later). */
const RATE_LIMITED = new Set([20429, 63018, 63038]);

/** Sends a WhatsApp text from an operator's Twilio sender (spec §9). */
export function twilioWhatsAppSender(accountSid: string, authToken: string): CustomerMessageSender {
  const client = twilio(accountSid, authToken, { timeout: 10_000, autoRetry: false });
  return async ({ from, to, body }) => {
    try {
      await client.messages.create({ from: `whatsapp:${from}`, to: `whatsapp:${to}`, body });
    } catch (error) {
      const { status, code } = error as { status?: number; code?: number };
      if (status === 429 || (code && RATE_LIMITED.has(code)))
        throw new CustomerSendRefused('Twilio rate limit', true);
      // A 4xx answer is a definite refusal. Anything else may have been sent.
      if (status && status >= 400 && status < 500)
        throw new CustomerSendRefused(`Twilio refused the message (${code ?? status})`, false);
      throw error;
    }
  };
}
