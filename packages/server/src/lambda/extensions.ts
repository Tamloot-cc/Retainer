import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import { agentApiConfig, loadConfig, rateLimitPerMinute } from '../config.js';
import { createApiSql } from '../db/client.js';
import { registerAgentWake } from '../extension-control/agent-wake.js';
import { createExtensionControlApp } from '../extension-control/app.js';
import { extensionServices } from '../extension-control/configuration.js';
import { jobRuntimeFrom } from '../extension-control/job-runtime.js';
import { setLogLevel } from '../log.js';
import { hostedCustomerEgress } from './customer-egress.js';
import { clientIpOf, requireEdge } from './edge.js';
import { executorWake } from './executor-wake.js';
import { hostedKapso } from './kapso-client.js';
import { withHttpWriter } from './writer-admission.js';

/** Dedicated key/accounts runtime and secret broker, independent of the sign-in control flag. */
async function createHandler() {
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  // An email it imports reaches an assignment at once.
  registerAgentWake(config);
  const sql = createApiSql(config, { max: config.RETAINER_DB_POOL_MAX });
  const services = await extensionServices(config, { broker: true, ingressSql: sql });
  const app = createExtensionControlApp({
    sql,
    extensionCatalog: services.catalog,
    extensionActivation: services.activationReady,
    inboxDomain: config.RESEND_INBOX_DOMAIN,
    webhooks: services.webhooks,
    ...(services.tokens ? { runTokens: services.tokens } : {}),
    jobRuntime: jobRuntimeFrom(
      config,
      sql,
      services.catalog.runtime,
      config.RETAINER_EXECUTOR_FUNCTION
        ? executorWake(config.RETAINER_EXECUTOR_FUNCTION)
        : undefined,
      hostedCustomerEgress(config.RETAINER_CUSTOMER_EGRESS_FUNCTION),
    ),
    ...(services.broker ? { extensionSecrets: services.broker } : {}),
    extensionOAuthClients: services.oauthClients,
    publicOrigin: config.RETAINER_PUBLIC_ORIGIN,
    whatsappProvider: hostedKapso(config.RETAINER_WHATSAPP_KAPSO_FUNCTION),
    accountsSecret: config.RETAINER_AUTH_SECRET,
    platformAdmin: true,
    agent: agentApiConfig(config),
    rateLimit: { limit: rateLimitPerMinute(config) },
    // The hosted `model` function reports usage here (model calls spec 3.6).
    modelUsageSecret: config.RETAINER_MODEL_USAGE_SECRET,
    // API Gateway's or, behind CloudFront, CloudFront's view; never a client header.
    clientIp: (c) => clientIpOf((c.env as { event?: unknown }).event, config.RETAINER_EDGE_SECRET),
  });
  return requireEdge(config.RETAINER_EDGE_SECRET, handle(app));
}
let cached: ReturnType<typeof createHandler> | undefined;
export const handler = async (event: LambdaEvent, context: LambdaContext) => {
  return withHttpWriter(event, context, async () => {
    cached ??= createHandler();
    return (await cached)(event, context);
  });
};
