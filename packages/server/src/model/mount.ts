import type { Hono } from 'hono';
import type { Sql } from '../db/client.js';
import { SPEECH_PATH } from '../extension-runtime/speech.js';
import { MODEL_PROXY_PATH, type RunTokens } from '../extension-runtime/tokens.js';
import type { AppEnv } from '../http/response.js';
import { createModelProxy } from './proxy.js';
import {
  modelLeaseRoute,
  modelProxyRoute,
  recordDirectly,
  traceDirectly,
  usageReportRoute,
} from './routes.js';
import { createSpeechRoute, type SpeechOptions } from './speech.js';

/**
 * Mounts what this process serves of the model proxy, outside the `/v1`
 * caller chain: call it before the `/v1` routes are registered. Both need the
 * run verification key, so neither is mounted without it.
 */
export function mountModelRoutes(
  app: Hono<AppEnv>,
  deps: {
    sql: Sql;
    runTokens?: RunTokens | undefined;
    model?: { apiKey: string | undefined; upstream: string } | undefined;
    modelUsageSecret?: string | undefined;
    /** The speech route (recording spec §6.2), served where the model proxy is. */
    speech?: Omit<SpeechOptions, 'tokens'> | undefined;
  },
) {
  const { runTokens: tokens } = deps;
  if (!tokens) return;
  if (deps.modelUsageSecret) {
    const hosted = { sql: deps.sql, tokens, secret: deps.modelUsageSecret };
    usageReportRoute(app, hosted);
    modelLeaseRoute(app, hosted);
  }
  // Before the proxy's catch-all: `/speech/*` never goes to the model provider.
  if (deps.speech) {
    const speech = createSpeechRoute({ ...deps.speech, tokens });
    app.all(`${MODEL_PROXY_PATH}${SPEECH_PATH}/*`, (c) =>
      speech(c.req.raw, c.req.path.slice(MODEL_PROXY_PATH.length)),
    );
  }
  if (deps.model)
    modelProxyRoute(
      app,
      createModelProxy({
        tokens,
        apiKey: deps.model.apiKey,
        upstream: deps.model.upstream,
        record: recordDirectly(deps.sql),
        trace: traceDirectly(deps.sql),
      }),
    );
}
