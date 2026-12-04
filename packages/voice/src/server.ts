import { CustomerRuntimeApi } from '@retainer/shared';
import { z } from 'zod';
import { createBrowserVoiceServer } from './browser-server.js';
import { connectOpenAI } from './openai.js';

const options = z
  .object({
    RETAINER_API_ORIGIN: z.httpUrl(),
    RETAINER_VOICE_RUNTIME_SECRET: z.string().min(32),
    RETAINER_VOICE_ALLOWED_ORIGINS: z.string().min(1),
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
const { server, drain } = createBrowserVoiceServer({
  origins,
  api,
  connect: (session, event) => connectOpenAI(config.OPENAI_API_KEY, session, event),
});
server.listen(config.PORT);
process.on('SIGTERM', drain);
process.on('SIGINT', drain);
