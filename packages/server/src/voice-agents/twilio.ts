import twilio from 'twilio';
import { type CustomerDialer, type CustomerMessageSender, CustomerSendRefused } from './service.js';

/** Twilio's codes for a sender or account over its rate (sent again later). */
const RATE_LIMITED = new Set([20429, 63018, 63038]);

/** A 4xx answer is a definite refusal. After anything else the send may have gone out. */
export function refusalOr(error: unknown, what: string) {
  const { status, code } = error as { status?: number; code?: number };
  return status && status >= 400 && status < 500
    ? new CustomerSendRefused(`Twilio refused ${what} (${code ?? status})`, false, code)
    : error;
}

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

/** Hands a call's audio to the voice service, which claims the conversation with the admission. */
export function streamTwiml(stream: {
  url: string;
  id: string;
  admission: string;
  callSid?: string;
}) {
  const response = new twilio.twiml.VoiceResponse();
  const media = response.connect().stream({ url: stream.url });
  media.parameter({ name: 'id', value: stream.id });
  media.parameter({ name: 'admission', value: stream.admission });
  if (stream.callSid) media.parameter({ name: 'callSid', value: stream.callSid });
  response.say('We could not finish this call. Please try again later.');
  response.hangup();
  return response.toString();
}

/** Places and ends calls on the operator's Twilio account (outbound spec §6). */
export function twilioDialer(accountSid: string, authToken: string): CustomerDialer {
  const client = twilio(accountSid, authToken, { timeout: 10_000, autoRetry: false });
  return {
    async place({ from, to, stream, callbacks, ringSeconds, maxSeconds }) {
      try {
        const { sid } = await client.calls.create({
          from,
          to,
          twiml: streamTwiml(stream),
          timeout: ringSeconds,
          timeLimit: maxSeconds,
          statusCallback: callbacks.status,
          ...(callbacks.detection && {
            machineDetection: 'Enable',
            // Asynchronous, so the person hears the agent and not a silence.
            asyncAmd: 'true',
            asyncAmdStatusCallback: callbacks.detection,
          }),
        });
        return { callSid: sid };
      } catch (error) {
        throw refusalOr(error, 'the call');
      }
    },
    async end(callSid) {
      await client.calls(callSid).update({ status: 'completed' });
    },
  };
}
