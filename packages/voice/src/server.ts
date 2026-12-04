import { CustomerRuntimeApi } from '@retainer/shared';
import twilio from 'twilio';
import { z } from 'zod';
import { createBrowserVoiceServer } from './browser-server.js';
import { connectOpenAI } from './openai.js';

const options = z
  .object({
    RETAINER_API_ORIGIN: z.httpUrl(),
    RETAINER_VOICE_RUNTIME_SECRET: z.string().min(32),
    RETAINER_VOICE_ALLOWED_ORIGINS: z.string().min(1),
    RETAINER_TWILIO_ACCOUNT_SID: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z
        .string()
        .regex(/^AC[a-fA-F0-9]{32}$/)
        .optional(),
    ),
    RETAINER_TWILIO_AUTH_TOKEN: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.string().min(16).optional(),
    ),
    RETAINER_VOICE_PUBLIC_ORIGIN: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.httpUrl().optional(),
    ),
    OPENAI_API_KEY: z.string().min(1),
    PORT: z.coerce.number().int().min(1).max(65535).default(8789),
  })
  .safeParse(process.env);
if (!options.success)
  throw new Error(
    `Invalid voice configuration: ${options.error.issues.map(({ path }) => path.join('.')).join(', ')}`,
  );
const config = options.data;
const origins = new Set(
  config.RETAINER_VOICE_ALLOWED_ORIGINS.split(',').map((origin) => new URL(origin.trim()).origin),
);
const api = new CustomerRuntimeApi(
  config.RETAINER_API_ORIGIN,
  config.RETAINER_VOICE_RUNTIME_SECRET,
);
const accountSid = config.RETAINER_TWILIO_ACCOUNT_SID;
const authToken = config.RETAINER_TWILIO_AUTH_TOKEN;
const origin = config.RETAINER_VOICE_PUBLIC_ORIGIN;
if ((accountSid || authToken) && (!accountSid || !authToken || !origin?.startsWith('https://')))
  throw new Error('Twilio needs an account SID, auth token and HTTPS voice public origin');
const phone =
  accountSid && authToken && origin
    ? { accountSid, authToken, origin, client: twilio(accountSid, authToken, { timeout: 2000 }) }
    : undefined;
const { server, drain } = createBrowserVoiceServer({
  ...(phone && {
    twilio: {
      accountSid: phone.accountSid,
      authToken: phone.authToken,
      origin: phone.origin,
      endCall: (id) => phone.client.calls(id).update({ status: 'completed' }),
    },
  }),
  origins,
  api,
  connect: (session, event) => connectOpenAI(config.OPENAI_API_KEY, session, event),
});
server.listen(config.PORT);
process.on('SIGTERM', drain);
process.on('SIGINT', drain);
