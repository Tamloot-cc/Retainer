import twilio from 'twilio';
import {
  type CustomerDialer,
  type CustomerMediaLink,
  type CustomerMessageSender,
  CustomerSendRefused,
  type CustomerTypingSender,
} from './provider.js';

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

/** For the Twilio addresses its client does not cover. */
export const twilioAuthorization = (accountSid: string, authToken: string) =>
  `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;

/** Twilio's typing indicator for WhatsApp, which its client does not cover (public beta). */
export function twilioTyping(
  accountSid: string,
  authToken: string,
  transport: typeof fetch = fetch,
): CustomerTypingSender {
  const authorization = twilioAuthorization(accountSid, authToken);
  return async (message, deadlineAt) => {
    const remaining = deadlineAt - Date.now();
    // An expired timeout signal aborts only after the request has started.
    if (remaining <= 0) throw new Error('The typing deadline elapsed');
    const response = await transport('https://messaging.twilio.com/v3/Indicators/Typing.json', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'WHATSAPP', messageId: message }),
      redirect: 'error',
      signal: AbortSignal.timeout(remaining),
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`Twilio did not show typing (${response.status})`);
  };
}

/** Where Twilio keeps media: signed addresses, or S3 for an account without media authentication. */
const MEDIA_HOSTS = new Set(['mms.twiliocdn.com', 's3-external-1.amazonaws.com']);

/** Trades a message's file for the temporary address Twilio redirects to, good for four hours. */
export function twilioMediaLink(
  accountSid: string,
  authToken: string,
  transport: typeof fetch = fetch,
): CustomerMediaLink {
  const authorization = twilioAuthorization(accountSid, authToken);
  return async ({ message, media }) => {
    const response = await transport(
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages/${message}/Media/${media}`,
      { headers: { authorization }, redirect: 'manual', signal: AbortSignal.timeout(10_000) },
    );
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get('location');
    const url = location && URL.canParse(location) ? new URL(location) : undefined;
    if (
      response.status < 300 ||
      response.status >= 400 ||
      url?.protocol !== 'https:' ||
      !MEDIA_HOSTS.has(url.host)
    )
      throw new Error(`Twilio gave no address for the file (${response.status})`);
    return url.href;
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
