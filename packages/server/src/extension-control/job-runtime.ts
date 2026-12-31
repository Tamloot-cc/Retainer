import { agentTaskDriver } from '../agent-sessions/dispatch.js';
import { jobRules } from '../agents/rules.js';
import { jobToolBinding, jobToolGrant, jobToolReady } from '../agents/tool-contracts.js';
import { accountsMode, accountsOrigin, type Config, customerApiConfig } from '../config.js';
import type { Sql } from '../db/client.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import { JobEngine } from '../job-runtime/engine.js';
import { JobActionBroker } from '../jobs/action-broker.js';
import { enqueueJobAgent, jobAgentTool } from '../jobs/agent-bridge.js';
import { jobExtensionTools } from '../jobs/extension-tools.js';
import { reserveModelAction } from '../jobs/model-actions.js';
import { jobPageLinks } from '../jobs/page-links.js';
import { jobRecordActions } from '../jobs/record-actions.js';
import type { CustomerDialer } from '../voice-agent-runtime/provider.js';
import {
  twilioTemplates,
  type WhatsAppProvider,
} from '../voice-agent-runtime/whatsapp-provider.js';
import { AssignmentCapabilities } from '../voice-agents/assignment.js';
import { outboundCalls } from '../voice-agents/calls.js';
import { VoiceAgents } from '../voice-agents/service.js';
import { OutboundWhatsApp } from '../voice-agents/whatsapp-outbound.js';

export function jobRuntimeFrom(
  config: Config,
  sql: Sql,
  catalog: RuntimeCatalog,
  wakeTools?: () => Promise<void>,
  transport?: { dialer: CustomerDialer; templates: WhatsAppProvider },
) {
  const secret = config.RETAINER_JOB_ENDING_SECRET;
  if (!secret) return undefined;
  const agent = !!agentTaskDriver(config);
  const origin = accountsMode(config) ? accountsOrigin(config) : config.RETAINER_PUBLIC_ORIGIN;
  const agents = new VoiceAgents(sql, {
    ...customerApiConfig(config),
    catalog,
    accounts: !!config.RETAINER_AUTH_SECRET,
    dialer: transport?.dialer,
  });
  const calls = outboundCalls(sql, agents, origin, jobRules);
  const twilio = agents.options.twilio;
  const templates =
    transport?.templates ?? (twilio && twilioTemplates(twilio.accountSid, twilio.authToken));
  const whatsapp =
    origin && new URL(origin).protocol === 'https:' && templates
      ? new OutboundWhatsApp(sql, agents, templates, origin, jobRules)
      : undefined;
  const broker = new JobActionBroker({
    sql,
    engine: new JobEngine(sql, secret, {
      concurrency: config.RETAINER_JOBS_CONCURRENCY,
      rules: jobRules,
    }),
    tool: jobExtensionTools(catalog, new ExtensionQueue(sql, catalog)),
    ...(wakeTools ? { wakeTools } : {}),
    recordWrite: jobRecordActions(sql),
    ...(config.RETAINER_PAGES_ORIGIN
      ? { pageLink: jobPageLinks(sql, config.RETAINER_PAGES_ORIGIN) }
      : {}),
    ...(calls ? { calls } : {}),
    ...(whatsapp ? { whatsapp } : {}),
    ...(agent ? { agent: { enqueue: enqueueJobAgent } } : {}),
    ...(config.RETAINER_MODEL_ORIGIN || config.RETAINER_MODEL_API_KEY
      ? { model: { enqueue: reserveModelAction } }
      : {}),
  });
  const capabilities = new AssignmentCapabilities(
    sql,
    agents,
    { ready: jobToolReady, grant: jobToolGrant, binding: jobToolBinding },
    broker,
  );
  return Object.assign(
    broker,
    agent ? { agentTool: jobAgentTool(sql, broker, capabilities), capabilities } : {},
    whatsapp ? { whatsapp } : {},
  );
}
