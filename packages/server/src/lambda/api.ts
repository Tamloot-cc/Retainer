import { handle, type LambdaContext, type LambdaEvent } from 'hono/aws-lambda';
import { agentTaskDriver } from '../agent-sessions/dispatch.js';
import { whatsAppChannelConfig } from '../agent-sessions/whatsapp-configuration.js';
import type { AppDeps } from '../api/app.js';
import { createApp, recordingOptions } from '../api/app.js';
import {
  agentApiConfig,
  type Config,
  customerApiConfig,
  loadConfig,
  rateLimitPerMinute,
} from '../config.js';
import { createApiSql, type Sql } from '../db/client.js';
import { extensionServices } from '../extension-control/configuration.js';
import { setLogLevel } from '../log.js';
import { notesPlanModelFrom } from '../worker/notes-configuration.js';
import { hostedWhatsApp } from './agent-whatsapp.js';
import { hostedCustomerEgress } from './customer-egress.js';
import { lambdaCustomerPreview } from './customer-preview.js';
import { clientIpOf, requireEdge } from './edge.js';
import { executorWake } from './executor-wake.js';
import { hostedKapso } from './kapso-client.js';
import { lambdaNotesPlanTransport } from './notes-plan.js';
import { hostedRecallUpload } from './recall-upload.js';
import { withHttpWriter } from './writer-admission.js';

/**
 * The API as an AWS Lambda function behind API Gateway: the
 * same Hono app the container serves, REST, MCP and the web app included.
 *
 * Boot tasks the container runs on start (migrations, first-boot key,
 * search rebuild) are not run here: the deploy runs them once through the
 * ops function, so a cold start never migrates and no key reaches the logs.
 */
export function createApiHandler(
  config: Config,
  // One request at a time per instance; a small pool keeps the total number
  // of connections bounded by the function's concurrency.
  sql: Sql = createApiSql(config, { max: config.RETAINER_DB_POOL_MAX }),
  extensions: Pick<
    AppDeps,
    | 'extensionCatalog'
    | 'runTokens'
    | 'extensionActivation'
    | 'fileStorage'
    | 'fileQuota'
    | 'recordings'
    | 'notesPlanModel'
    | 'speechWebhookSecret'
  > = {},
  routinesAvailable = false,
  restricted?: AppDeps['restricted'],
) {
  setLogLevel(config.LOG_LEVEL);
  const app = createApp({
    sql,
    ...extensions,
    ...(restricted ? { restricted } : {}),
    webDir: config.RETAINER_WEB_DIR,
    publicOrigin: config.RETAINER_PUBLIC_ORIGIN,
    whatsappProvider: hostedKapso(config.RETAINER_WHATSAPP_KAPSO_FUNCTION),
    // Checks people's session cookies; never loads Better Auth (4.4).
    accountsSecret: config.RETAINER_AUTH_SECRET,
    platformAdmin: true,
    rateLimit: { limit: rateLimitPerMinute(config) },
    clientIp: (c) => clientIpOf((c.env as { event?: unknown }).event, config.RETAINER_EDGE_SECRET),
    agent: agentApiConfig(config),
    customerAgents: hostedCustomerAgents(config),
    agentWhatsApp: whatsAppChannelConfig(
      config,
      hostedWhatsApp(config.RETAINER_AGENT_WHATSAPP_FUNCTION),
    ),
    // The API issues routine-only credentials for the hosted model proxy.
    routines: {
      available: routinesAvailable,
      modelAvailable: !!(config.RETAINER_MODEL_ORIGIN && config.RETAINER_ROUTINE_MODEL_PRIVATE_KEY),
      modelOrigin: config.RETAINER_MODEL_ORIGIN,
      modelName: config.RETAINER_ROUTINE_MODEL,
      modelCallsPerDay: config.RETAINER_ROUTINE_MODEL_CALLS_PER_DAY,
      // A queued run starts now, not at the executor's next minute pass.
      wake: config.RETAINER_EXECUTOR_FUNCTION
        ? executorWake(config.RETAINER_EXECUTOR_FUNCTION)
        : undefined,
    },
  });
  return requireEdge(config.RETAINER_EDGE_SECRET, handle(app));
}

let cached: Promise<ReturnType<typeof createApiHandler>> | undefined;
/** The Lambda entry point (`dist/lambda/api.handler`). */
export const handler = async (event: LambdaEvent, context: LambdaContext) => {
  return withHttpWriter(event, context, async () => {
    cached ??= (async () => {
      const config = loadConfig(),
        sql = createApiSql(config, { max: config.RETAINER_DB_POOL_MAX });
      const extensions = await extensionServices(config);
      const recall = hostedRecallUpload(
        config.RETAINER_RECALL_UPLOAD_FUNCTION,
        config.RETAINER_RECALL_REGION,
      );
      return createApiHandler(
        config,
        sql,
        {
          fileStorage: extensions.fileStorage,
          fileQuota: config.RETAINER_FILE_QUOTA_BYTES,
          recordings: { ...recordingOptions(config), ...(recall && { recall }) },
          ...(config.RETAINER_NOTES_FUNCTION && config.RETAINER_NOTES_MODEL_FUNCTION
            ? {
                notesPlanModel: notesPlanModelFrom(
                  config,
                  extensions.tokens,
                  lambdaNotesPlanTransport(config.RETAINER_NOTES_MODEL_FUNCTION),
                ),
              }
            : {}),
          speechWebhookSecret: config.RETAINER_SPEECH_WEBHOOK_SECRET,
          extensionCatalog: extensions.catalog,
          extensionActivation: extensions.activationReady,
          ...(extensions.tokens ? { runTokens: extensions.tokens } : {}),
        },
        extensions.routinesAvailable,
      );
    })();
    return (await cached)(event, context);
  });
};

/**
 * Hosted, Twilio sends and Turnstile checks leave the VPC through the egress
 * function, and typed previews reach the agent runtime by invoking it.
 */
function hostedCustomerAgents(config: Config) {
  const egress = hostedCustomerEgress(config.RETAINER_CUSTOMER_EGRESS_FUNCTION);
  const options = customerApiConfig(config, egress?.verify);
  return {
    ...options,
    lineDriver: agentTaskDriver(config),
    ...(config.RETAINER_AGENT_FUNCTION && {
      textPreview: lambdaCustomerPreview(config.RETAINER_AGENT_FUNCTION),
    }),
    ...(egress && { lineSender: egress.send }),
  };
}
