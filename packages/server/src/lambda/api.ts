import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import type { Context, Hono } from 'hono';
import { agentTaskDriver } from '../agent-sessions/dispatch.js';
import { whatsAppChannelConfig } from '../agent-sessions/whatsapp-configuration.js';
import type { AppDeps } from '../api/app.js';
import { createApp, recordingOptions } from '../api/app.js';
import { type Handler, withPagesHost } from '../api/pages-host.js';
import {
  agentApiConfig,
  type Config,
  customerApiConfig,
  loadConfig,
  rateLimitPerMinute,
} from '../config.js';
import { createApiSql, type Sql } from '../db/client.js';
import { agentsFrom } from '../extension-control/agents.js';
import { extensionServices } from '../extension-control/configuration.js';
import { jobRuntimeFrom } from '../extension-control/job-runtime.js';
import { setLogLevel } from '../log.js';
import { hostedWhatsApp } from './agent-whatsapp.js';
import { hostedCustomerEgress } from './customer-egress.js';
import { lambdaCustomerPreview } from './customer-preview.js';
import { clientIpOf, requireEdge } from './edge.js';
import { executorWake } from './executor-wake.js';
import { hostedKapso } from './kapso-client.js';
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
    | 'speechWebhookSecret'
  > = {},
  restricted?: AppDeps['restricted'],
) {
  setLogLevel(config.LOG_LEVEL);
  const wakeExecutor = config.RETAINER_EXECUTOR_FUNCTION
    ? executorWake(config.RETAINER_EXECUTOR_FUNCTION)
    : undefined;
  const clientIp = (c: Context) =>
    clientIpOf((c.env as { event?: unknown }).event, config.RETAINER_EDGE_SECRET);
  const app = createApp({
    sql,
    ...extensions,
    inboxDomain: config.RESEND_INBOX_DOMAIN,
    jobRuntime: extensions.extensionCatalog
      ? jobRuntimeFrom(
          config,
          sql,
          extensions.extensionCatalog.runtime,
          wakeExecutor,
          hostedCustomerEgress(config.RETAINER_CUSTOMER_EGRESS_FUNCTION),
        )
      : undefined,
    agents: extensions.extensionCatalog
      ? agentsFrom(
          config,
          sql,
          extensions.extensionCatalog.runtime,
          wakeExecutor,
          undefined,
          hostedCustomerEgress(config.RETAINER_CUSTOMER_EGRESS_FUNCTION),
        )
      : undefined,
    ...(restricted ? { restricted } : {}),
    webDir: config.RETAINER_WEB_DIR,
    publicOrigin: config.RETAINER_PUBLIC_ORIGIN,
    whatsappProvider: hostedKapso(config.RETAINER_WHATSAPP_KAPSO_FUNCTION),
    // Checks people's session cookies; never loads Better Auth (4.4).
    accountsSecret: config.RETAINER_AUTH_SECRET,
    platformAdmin: true,
    rateLimit: { limit: rateLimitPerMinute(config) },
    pagesOrigin: config.RETAINER_PAGES_ORIGIN,
    clientIp,
    agent: agentApiConfig(config),
    voiceAgents: hostedVoiceAgents(config),
    agentWhatsApp: whatsAppChannelConfig(
      config,
      hostedWhatsApp(config.RETAINER_AGENT_WHATSAPP_FUNCTION),
    ),
    execution: {
      modelAvailable: !!(config.RETAINER_MODEL_ORIGIN && config.RETAINER_JOB_ENDING_SECRET),
      wake: wakeExecutor,
    },
  });
  const served = withPagesHost(app.fetch as Handler, {
    origin: config.RETAINER_PAGES_ORIGIN,
    sql,
    storage: extensions.fileStorage,
    appOrigin: config.RETAINER_PUBLIC_ORIGIN,
    clientIp,
  });
  // The adapter needs only `fetch`, which here picks the host first.
  return requireEdge(config.RETAINER_EDGE_SECRET, handle({ fetch: served } as Hono));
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
      return createApiHandler(config, sql, {
        fileStorage: extensions.fileStorage,
        fileQuota: config.RETAINER_FILE_QUOTA_BYTES,
        recordings: { ...recordingOptions(config), ...(recall && { recall }) },
        speechWebhookSecret: config.RETAINER_SPEECH_WEBHOOK_SECRET,
        extensionCatalog: extensions.catalog,
        extensionActivation: extensions.activationReady,
        ...(extensions.tokens ? { runTokens: extensions.tokens } : {}),
      });
    })();
    return (await cached)(event, context);
  });
};

/**
 * Hosted, Twilio sends and Turnstile checks leave the VPC through the egress
 * function, and typed previews reach the agent runtime by invoking it.
 */
function hostedVoiceAgents(config: Config) {
  const egress = hostedCustomerEgress(config.RETAINER_CUSTOMER_EGRESS_FUNCTION);
  const options = customerApiConfig(config, egress?.verify);
  return {
    ...options,
    lineDriver: agentTaskDriver(config),
    ...(config.RETAINER_AGENT_FUNCTION && {
      textPreview: lambdaCustomerPreview(config.RETAINER_AGENT_FUNCTION),
    }),
    ...(egress && {
      lineSender: egress.send,
      mediaLink: egress.mediaLink,
      lineTyping: egress.typing,
      dialer: egress.dialer,
      templateSender: egress.templates,
    }),
  };
}
