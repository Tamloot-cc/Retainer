import { resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { OAUTH_SCOPES, pinnedMcpAddress } from '@retainer/shared';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { AgentSessions } from '../agent-sessions/service.js';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import type { WhatsAppChannelConfig } from '../agent-sessions/whatsapp-configuration.js';
import { reactToMessage } from '../agent-sessions/whatsapp-reaction.js';
import type { AgentCalls } from '../agents/calls.js';
import { PhoneLine } from '../agents/phone-line.js';
import { jobRules } from '../agents/rules.js';
import type { AgentRuntime } from '../agents/runtime.js';
import type { Agents } from '../agents/service.js';
import { whatsappNumbers } from '../agents/whatsapp.js';
import type { AgentWhatsApp } from '../agents/whatsapp-send.js';
import {
  cliOAuthSettings,
  installationOAuthSettings,
  oauthSettings,
  recorderOAuthSettings,
} from '../auth/oauth-token.js';
import { meRoute, sessionRoutes } from '../auth/session.js';
import { authenticateV1 } from '../auth/v1.js';
import { Automations } from '../automations/service.js';
import { FeatureBuilds } from '../builds/service.js';
import { type Config, publicOriginSchema } from '../config.js';
import type { Sql } from '../db/client.js';
import { RECORDER_SCOPE } from '../db/recorder.js';
import { AppError } from '../errors.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import type { SecretBroker } from '../extension-runtime/secrets.js';
import type { RunTokens } from '../extension-runtime/tokens.js';
import { ExtensionCatalog } from '../extensions/catalog.js';
import type { ExtensionOAuthClients } from '../extensions/oauth-clients.js';
import { Extensions } from '../extensions/service.js';
import type { FileStorage } from '../file-storage/contract.js';
import { maintenanceResponse, readOnlyViolation } from '../http/maintenance.js';
import { type RateLimit, rateLimit } from '../http/rate-limit.js';
import { type AppEnv, errorResponse, toAppError } from '../http/response.js';
import { jobCapabilities } from '../jobs/capabilities.js';
import { Jobs } from '../jobs/service.js';
import { agentToolHost } from '../mcp/agent-tools.js';
import { hostedSetup } from '../mcp/hosted-setup.js';
import type { InProcessMcpOptions } from '../mcp/in-process.js';
import { mcpRoute, PINNED_MCP_ROUTE } from '../mcp/route.js';
import type { JobDraftTools } from '../mcp/tools/jobs.js';
import { mountModelRoutes } from '../model/mount.js';
import { recallFrom } from '../recordings/recall.js';
import type { RecordingOptions } from '../recordings/service.js';
import { Recordings } from '../recordings/service.js';
import { type KapsoProvider, localKapso } from '../sources/kapso.js';
import { VERSION } from '../version.js';
import { CustomerActions } from '../voice-agents/actions.js';
import { outboundCalls } from '../voice-agents/calls.js';
import { CustomerConversations } from '../voice-agents/conversation.js';
import { CustomerLines } from '../voice-agents/lines.js';
import { CustomerLinks } from '../voice-agents/links.js';
import { httpCustomerPreview } from '../voice-agents/preview.js';
import {
  CUSTOMER_TEXT_MODEL,
  type CustomerPreviewRunner,
  type VoiceAgentOptions,
  VoiceAgents,
} from '../voice-agents/service.js';
import { whatsappStatusPath } from '../voice-agents/whatsapp-outbound.js';
import type { Webhooks } from '../webhooks/service.js';
import { admitRestrictedApi, admitRestrictedCredential } from './restricted.js';
import { agentChatRoutes, agentRuntimeRoutes, agentStreamForward } from './routes/agent.js';
import { agentBriefingRoutes } from './routes/agent-briefing.js';
import {
  agentCallRoutes,
  agentPhoneWebhooks,
  whatsappStatusWebhook,
} from './routes/agent-phone.js';
import { agentWhatsAppIngress, agentWhatsAppRoutes } from './routes/agent-whatsapp.js';
import { agentRoutes, agentRunRoutes } from './routes/agents.js';
import { automationRoutes } from './routes/automations.js';
import { buildRoutes } from './routes/builds.js';
import {
  acknowledgeFencedCalendarCopy,
  calendarProviderRoutes,
  calendarReadRoutes,
} from './routes/calendars.js';
import { changeRoutes } from './routes/changes.js';
import { commentRoutes } from './routes/comments.js';
import { customerLinkRoutes } from './routes/customer-links.js';
import { customerPhoneWebhook } from './routes/customer-phone.js';
import { dashboardRoutes } from './routes/dashboards.js';
import { deletionRequestRoutes } from './routes/deletion-requests.js';
import { extensionDataRoutes } from './routes/extension-data.js';
import { runtimeRoutes } from './routes/extension-runtime.js';
import { extensionRoutes } from './routes/extensions.js';
import { featureActivityRoutes } from './routes/feature-activity.js';
import { fileRoutes } from './routes/files.js';
import { type JobRuntime, jobRuntimeRoutes } from './routes/job-runtime.js';

import { type JobsApi, jobRoutes, reviewAnswerRoutes } from './routes/jobs.js';
import { createJobsApi } from './routes/jobs-service.js';
import { memberRoutes } from './routes/members.js';
import { memoryRoutes } from './routes/memory.js';
import { pageRoutes } from './routes/pages.js';
import { recordActionRoutes } from './routes/record-actions.js';
import { recallDeliveryRoute, recordingRoutes, speechDeliveryRoute } from './routes/recordings.js';
import { recordRoutes } from './routes/records.js';
import { retrievalRoutes } from './routes/retrieval.js';
import { schemaRoutes } from './routes/schema.js';
import { templateRoutes } from './routes/templates.js';
import { undoRoutes } from './routes/undo.js';
import { viewRoutes } from './routes/views.js';
import { customerRuntimeRoutes, voiceAgentRoutes } from './routes/voice-agents.js';
import { webReadRoutes } from './routes/web-read.js';
import { webhookIngress, webhookRuntime } from './routes/webhooks.js';
import { whatsappRoutes } from './routes/whatsapp.js';
import { whatsappChatRoutes } from './routes/whatsapp-chats.js';
import { workspaceSimpleSidebarRoutes } from './routes/workspace-simple-sidebar.js';
import { workspaceTimeZoneRoutes } from './routes/workspace-time-zone.js';

/** Recording's limits and transcription, from configuration (recording spec §13). */
export function recordingOptions(
  config: Partial<
    Pick<
      Config,
      | 'RETAINER_RECORDING_MAX_BYTES'
      | 'RETAINER_RECORDING_QUOTA_BYTES'
      | 'RETAINER_RECALL_API_KEY'
      | 'RETAINER_RECALL_REGION'
      | 'RETAINER_RECALL_TEST_ORIGIN'
      | 'RETAINER_RECALL_WEBHOOK_SECRET'
      | 'RETAINER_RECALL_WEBHOOK_PREVIOUS_SECRET'
      | 'RETAINER_SPEECH_API_KEY'
      | 'RETAINER_SPEECH_ORIGIN'
      | 'RETAINER_MODEL_API_KEY'
      | 'RETAINER_MODEL_ORIGIN'
      | 'RETAINER_EXTENSION_DRIVER'
      | 'RETAINER_EXTENSION_RUN_PRIVATE_KEY'
      | 'RETAINER_NOTES_FUNCTION'
      | 'RETAINER_EXTENSION_RUN_PUBLIC_KEY'
      | 'RETAINER_EXTENSION_API_ORIGIN'
      | 'RETAINER_PUBLIC_ORIGIN'
    >
  > = {},
): RecordingOptions {
  return {
    notes:
      config.RETAINER_NOTES_FUNCTION || config.RETAINER_EXTENSION_DRIVER === 'lambda'
        ? !!(config.RETAINER_NOTES_FUNCTION && config.RETAINER_MODEL_ORIGIN)
        : !!(
            config.RETAINER_MODEL_API_KEY &&
            config.RETAINER_EXTENSION_RUN_PUBLIC_KEY &&
            config.RETAINER_EXTENSION_RUN_PRIVATE_KEY &&
            (config.RETAINER_MODEL_ORIGIN ||
              config.RETAINER_EXTENSION_API_ORIGIN ||
              config.RETAINER_PUBLIC_ORIGIN)
          ),
    maxBytes: config.RETAINER_RECORDING_MAX_BYTES ?? 314572800,
    quotaBytes: config.RETAINER_RECORDING_QUOTA_BYTES ?? 10737418240,
    // What this process can check of what the transcribe job needs: a
    // speech key or route, the run key that checks its tokens, and an
    // address for the route. The worker logs anything else it lacks.
    transcription:
      !!(config.RETAINER_SPEECH_API_KEY || config.RETAINER_SPEECH_ORIGIN) &&
      !!config.RETAINER_EXTENSION_RUN_PUBLIC_KEY &&
      !!(
        config.RETAINER_SPEECH_ORIGIN ||
        config.RETAINER_EXTENSION_API_ORIGIN ||
        config.RETAINER_PUBLIC_ORIGIN
      ),
    provider: 'ElevenLabs',
    recall: recallFrom(config),
    recallWebhookSecrets: [
      config.RETAINER_RECALL_WEBHOOK_SECRET,
      config.RETAINER_RECALL_WEBHOOK_PREVIOUS_SECRET,
    ].filter((secret): secret is string => !!secret),
  };
}

export type AppDeps = {
  webhooks?: Webhooks | undefined;
  whatsappProvider?: KapsoProvider;
  fileStorage?: FileStorage | undefined;
  fileQuota?: number | undefined;
  /** Recording (recording spec §9, §13): limits, and whether this server transcribes. */
  recordings?: RecordingOptions;
  /** A pool connected as the runtime role, so RLS applies to every query. */
  sql: Sql;
  extensionCatalog?: ExtensionCatalog;
  extensionActivation?: ReadonlySet<string>;
  /** RESEND_INBOX_DOMAIN: the domain workspace email addresses are on (Resend Inbox spec §11). */
  inboxDomain?: string | undefined;
  runTokens?: RunTokens;
  jobRuntime?: JobRuntime | undefined;
  /** Agents of the rebuild, when `RETAINER_AGENTS` is on (agents-rebuild-step-1). */
  agents?:
    | {
        service: Agents;
        whatsapp?: AgentWhatsApp | undefined;
        calls?: AgentCalls | undefined;
        runtime(host?: RetainerToolHost): AgentRuntime;
      }
    | undefined;
  extensionSecrets?: SecretBroker;
  /** Operator OAuth clients for member connections (Tamloot connect spec 4.1). */
  extensionOAuthClients?: ExtensionOAuthClients;
  webDir?: string;
  publicOrigin?: string;
  /**
   * RETAINER_PAGES_ORIGIN, where visitors open pages. This app never serves that
   * host (`withPagesHost` does); without it nothing is previewed or published.
   */
  pagesOrigin?: string | undefined;
  /**
   * RETAINER_AUTH_SECRET, in accounts mode: people's signed session cookies
   * reach /v1, and the key-mode sign-in at /auth/session is gone (4.1).
   */
  accountsSecret?: string;
  platformAdmin?: boolean;
  /** The per-workspace rate limit on /v1 and /mcp (accounts spec 4.8); none if unset. */
  rateLimit?: RateLimit;
  /** Use read-only pools and an independently admitted limiter during a write pause. */
  restricted?: { rateLimit: MiddlewareHandler<AppEnv> };
  /** Scope is selected by a trusted caller only after workspace isolation is established. */
  workspacePause?: {
    workspaceId: string;
    reader: (request: Request) => Response | Promise<Response>;
  };
  /** The caller's address, for the webhook ingress limiter; never read from a client header. */
  clientIp?: (c: Context<AppEnv>) => string | undefined;
  /**
   * Serve the model proxy in this process (self-hosted; model calls spec 3.6).
   * The hosted service runs it as its own `model` function instead.
   */
  model?: { apiKey: string | undefined; upstream: string };
  /**
   * Serve the speech route in this process (self-hosted; recording spec
   * §6.2). The hosted service serves it from its `model` function.
   */
  speech?: Omit<import('../model/speech.js').SpeechOptions, 'tokens'>;
  /** Speech deliveries (recording spec §6.2): the provider's signing secret. */
  speechWebhookSecret?: string | undefined;
  /** RETAINER_MODEL_USAGE_SECRET: mounts the hosted `model` function's usage report. */
  modelUsageSecret?: string | undefined;
  /**
   * The workspace agent (agent spec §6.1, §13): chats and the runtime routes.
   * Off without the runtime credential.
   */
  agent?: {
    runtimeSecret?: string | undefined;
    /** Hosted: the agent function URL's origin, where clients stream. */
    origin?: string | undefined;
    /** Self-hosted: the agent container this server forwards the stream to. */
    upstream?: string | undefined;
    /** The `retainer_mastra` login for the chat read endpoint. */
    readStoreUrl?: string | undefined;
    personDailySteps?: number;
    workspaceDailySteps?: number;
    /** How long one extension tool request waits before answering `pending`. */
    extensionWaitMs?: number;
    /** Whether task jobs reach a runtime (agent spec §9.3); defaults to true. */
    tasks?: boolean;
  };
  voiceAgents?: Omit<VoiceAgentOptions, 'accounts' | 'catalog'> & {
    /** Hosted: runs typed previews by invoking the agent function, not over HTTP. */
    textPreview?: CustomerPreviewRunner;
  };
  /** The workspace agent's private WhatsApp channel; needs `agent` with a read store. */
  agentWhatsApp?: WhatsAppChannelConfig | undefined;
  jobs?: (JobsApi & JobDraftTools) | undefined;
  execution?: {
    modelAvailable?: boolean;
    wake?: (() => Promise<void>) | undefined;
  };
};

/** Extension `read` tools for agent sessions run as jobs on the extension queue (agent spec §8.1). */
function agentExtensions(sql: Sql, catalog: ExtensionCatalog) {
  return { catalog: catalog.runtime, queue: new ExtensionQueue(sql, catalog.runtime) };
}

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>();
  const publicOrigin = deps.publicOrigin ? publicOriginSchema.parse(deps.publicOrigin) : undefined;

  app.onError((error, c) =>
    deps.restricted && readOnlyViolation(error)
      ? maintenanceResponse(false, 'reads')
      : errorResponse(c, toAppError(error, /^\/v1\/whatsapp(?:\/|$)/.test(c.req.path))),
  );
  if (deps.restricted) app.use('*', admitRestrictedApi);

  app.notFound((c) =>
    errorResponse(c, new AppError(404, 'not_found', `no route for ${c.req.method} ${c.req.path}`)),
  );

  app.get('/health', async (c) => {
    try {
      await deps.sql`select 1`;
      return c.json({
        status: 'ok',
        version: VERSION,
        database: 'ok',
        ...(deps.restricted ? { restrictedServingProtocol: 1 } : {}),
      });
    } catch {
      return c.json({ status: 'error', version: VERSION, database: 'unreachable' }, 503);
    }
  });

  const extensions = new Extensions(
    deps.sql,
    deps.extensionCatalog,
    deps.extensionSecrets,
    deps.extensionActivation,
    deps.extensionOAuthClients,
    deps.inboxDomain,
  );
  const customerOrigin = deps.agent?.upstream ?? deps.agent?.origin;
  const { textPreview, ...customerOptions } = deps.voiceAgents ?? {};
  const runtimeSecret = deps.agent?.runtimeSecret;
  const preview =
    textPreview ??
    (runtimeSecret && customerOrigin
      ? httpCustomerPreview(customerOrigin, runtimeSecret)
      : undefined);
  const voiceAgents = new VoiceAgents(deps.sql, {
    catalog: extensions.catalog.runtime,
    accounts: !!deps.accountsSecret,
    ...customerOptions,
    speechAvailable: !!deps.fileStorage && !!deps.voiceAgents?.speechAvailable,
    ...(runtimeSecret &&
      preview && {
        text: { secret: runtimeSecret, model: CUSTOMER_TEXT_MODEL, preview },
      }),
  });
  const calls = deps.restricted
    ? undefined
    : outboundCalls(deps.sql, voiceAgents, publicOrigin, jobRules);
  const phone = !!(
    publicOrigin &&
    !deps.restricted &&
    voiceAgents.options.voice &&
    voiceAgents.options.twilio
  );
  const jobService = new Jobs(deps.sql, {
    approvalSecret: deps.accountsSecret,
    publicOrigin,
    catalog: extensions.catalog.runtime,
  });
  const jobCapabilityOptions = {
    catalog: extensions.catalog.runtime,
    model: deps.execution?.modelAvailable ?? !!deps.model?.apiKey,
    agent: !!deps.jobRuntime?.agentTool,
    ...(calls && { calls }),
    messages: !!deps.jobRuntime?.whatsapp,
    inboundCalls: phone,
  };
  const jobs = deps.restricted
    ? undefined
    : (deps.jobs ??
      (deps.jobRuntime && deps.accountsSecret && deps.runTokens
        ? createJobsApi(deps.sql, jobService, jobCapabilityOptions)
        : undefined));
  const jobsAvailable = !!jobs;
  const agentsAvailable = !!deps.agents && !deps.restricted;
  const web = !!(
    publicOrigin &&
    !deps.restricted &&
    voiceAgents.options.voice &&
    voiceAgents.options.turnstile
  );
  const calling = phone || web;
  const builds = new FeatureBuilds(deps.sql, !!deps.accountsSecret, publicOrigin, voiceAgents);
  const automationAvailability = {
    jobs: jobsAvailable,
    calling,
    phone,
    web,
    chat: !!deps.agent?.readStoreUrl && !!runtimeSecret && !!customerOrigin,
  };
  const automations = deps.restricted
    ? undefined
    : new Automations(
        deps.sql,
        jobService,
        voiceAgents,
        builds,
        automationAvailability,
        jobsAvailable
          ? (caller) =>
              jobCapabilities(deps.sql, caller, { ...jobCapabilityOptions, calls: !!calls })
          : undefined,
        !!deps.accountsSecret,
        publicOrigin,
      );
  const pagesAvailable = !!deps.pagesOrigin;
  const toolOptions: InProcessMcpOptions = {
    publicOrigin,
    pagesOrigin: deps.pagesOrigin,
    extensionCatalog: deps.extensionCatalog,
    extensionActivation: deps.extensionActivation,
    inboxDomain: deps.inboxDomain,
    fileStorage: deps.fileStorage,
    fileQuota: deps.fileQuota,
    jobs,
    automationAvailability,
    automations,
    agents: deps.restricted ? undefined : deps.agents?.service,
    accounts: !!deps.accountsSecret,
  };

  // Before /v1's authentication: these routes take their own credentials.
  const agentTools = deps.agent?.runtimeSecret
    ? agentToolHost(deps.sql, { ...toolOptions, buildSurface: 'chat' })
    : undefined;
  const whatsapp =
    agentTools &&
    deps.accountsSecret &&
    !deps.restricted &&
    deps.agent?.readStoreUrl &&
    deps.agentWhatsApp
      ? agentWhatsAppIngress(app, deps.sql, deps.agentWhatsApp, deps.agent.readStoreUrl)
      : undefined;
  const agent =
    deps.agent?.runtimeSecret && agentTools
      ? new AgentSessions(
          deps.sql,
          agentTools,
          {
            runtimeSecret: deps.agent.runtimeSecret,
            agentOrigin: deps.agent.origin,
            readStoreUrl: deps.agent.readStoreUrl,
            personDailySteps: deps.agent.personDailySteps ?? 2000,
            workspaceDailySteps: deps.agent.workspaceDailySteps ?? 20000,
            keys: !deps.accountsSecret,
            platformAdmin: !!deps.accountsSecret && deps.platformAdmin === true && !deps.restricted,
            extensionWaitMs: deps.agent.extensionWaitMs,
            jobs: jobsAvailable,
            agents: agentsAvailable,
          },
          {
            ...agentExtensions(deps.sql, deps.extensionCatalog ?? new ExtensionCatalog()),
            ...(!deps.restricted && deps.jobRuntime?.agentTool
              ? { jobTool: deps.jobRuntime.agentTool }
              : {}),
            react:
              whatsapp &&
              ((turn, input) => reactToMessage(deps.sql, whatsapp.provider, turn, input)),
          },
        )
      : undefined;
  if (agent) agentRuntimeRoutes(app, agent, whatsapp?.worker);
  const recordings = deps.recordings ?? recordingOptions();
  const customerConversations = new CustomerConversations(voiceAgents);
  const customerLines = new CustomerLines(
    deps.sql,
    voiceAgents.options,
    {
      send: voiceAgents.options.lineSender,
      driver: voiceAgents.options.lineDriver,
      mediaLink: voiceAgents.options.mediaLink,
      typing: voiceAgents.options.lineTyping,
    },
    customerConversations,
  );
  if (publicOrigin && !deps.restricted) {
    const { twilio } = voiceAgents.options;
    if (twilio && deps.jobRuntime?.whatsapp)
      whatsappStatusWebhook(
        app,
        publicOrigin,
        twilio,
        deps.jobRuntime.whatsapp,
        whatsappStatusPath,
      );
    if (twilio && deps.agents) agentPhoneWebhooks(app, deps.sql, publicOrigin, twilio, deps.agents);
    customerPhoneWebhook(app, customerConversations, customerLines, publicOrigin, calls);
    customerLinkRoutes(
      app,
      new CustomerLinks(customerConversations, new URL(publicOrigin).origin),
      deps.clientIp,
    );
  }
  const agentRuntime =
    deps.agents && !deps.restricted
      ? deps.agents.runtime(agentToolHost(deps.sql, { ...toolOptions, buildSurface: 'mcp' }))
      : undefined;
  const callRecordings = new Recordings(deps.sql, deps.fileStorage, recordings);
  if (agentRuntime && deps.agents?.calls)
    agentCallRoutes(
      app,
      new PhoneLine(
        deps.sql,
        deps.agents.calls,
        agentRuntime,
        voiceAgents.options.speechAvailable === true,
      ),
      callRecordings,
    );
  customerRuntimeRoutes(
    app,
    customerConversations,
    new CustomerActions(customerConversations, deps.execution?.wake),
    callRecordings,
    customerLines,
  );
  if (!deps.agent?.origin) agentStreamForward(app, agent ? deps.agent?.upstream : undefined);

  webhookIngress(app, deps.webhooks, deps.clientIp);
  speechDeliveryRoute(app, deps.sql, deps.speechWebhookSecret);
  recallDeliveryRoute(app, deps.sql, recordings.recallWebhookSecrets ?? []);
  mountModelRoutes(app, deps);
  if (deps.jobRuntime && deps.runTokens && !deps.restricted)
    jobRuntimeRoutes(app, deps.runTokens, deps.jobRuntime);
  if (agentRuntime && deps.runTokens) agentRunRoutes(app, deps.runTokens, agentRuntime);
  // Chat works only with its read store and somewhere to stream to: the agent's own
  // origin (hosted) or the container this server forwards to (self-hosted).
  const agentAvailable =
    agent !== undefined &&
    !!deps.agent?.readStoreUrl &&
    !!(deps.agent.origin || deps.agent.upstream);
  if (!deps.accountsSecret)
    sessionRoutes(app, deps.sql, publicOrigin, {
      jobsAvailable,
      agentsAvailable,
      voiceAvailable: calling,
      agentAvailable,
      pagesAvailable,
    });
  const v1 = new Hono<AppEnv>();
  const workspaceLimit = deps.restricted
    ? admitRestrictedCredential(deps.restricted.rateLimit)
    : rateLimit(deps.sql, deps.rateLimit ?? { limit: 0 });
  const limit: MiddlewareHandler<AppEnv> = async (c, next) => {
    const pause = deps.workspacePause;
    if (pause && c.get('caller').workspaceId === pause.workspaceId) return pause.reader(c.req.raw);
    return workspaceLimit(c, next);
  };
  if (deps.runTokens)
    v1.use('/extensions/calendar/copies', acknowledgeFencedCalendarCopy(deps.sql, deps.runTokens));
  authenticateV1(v1, deps.sql, {
    publicOrigin,
    accountsSecret: deps.accountsSecret,
    platformAdmin: deps.platformAdmin,
    restricted: deps.restricted,
    runTokens: deps.runTokens,
  });
  v1.use('*', async (c, next) => {
    if (
      c.get('caller').staff &&
      /^\/v1\/(?:agent\/whatsapp|calendar\/sources)(?:\/|$)/.test(c.req.path)
    )
      throw new AppError(404, 'not_found', 'This resource is unavailable in staff context.');
    await next();
  });
  v1.use('*', limit);
  meRoute(v1, deps.sql, {
    jobsAvailable,
    agentsAvailable,
    voiceAvailable: calling,
    agentAvailable,
    pagesAvailable,
    restricted: deps.restricted !== undefined,
  });
  webReadRoutes(v1, deps.sql, jobsAvailable);
  automationRoutes(v1, deps.sql, { ...automationAvailability, chat: agentAvailable }, automations);
  undoRoutes(v1, deps.sql, automations);
  workspaceTimeZoneRoutes(v1, deps.sql);
  workspaceSimpleSidebarRoutes(v1, deps.sql);
  if (deps.agents && !deps.restricted) agentRoutes(v1, deps.agents.service);
  if (jobs) {
    jobRoutes(v1, jobs);
    reviewAnswerRoutes(v1, jobs);
  }
  schemaRoutes(v1, deps.sql);
  templateRoutes(v1, deps.sql);
  recordRoutes(v1, deps.sql);
  memberRoutes(v1, deps.sql);
  recordActionRoutes(v1, deps.sql, publicOrigin);
  deletionRequestRoutes(v1, deps.sql, publicOrigin);
  memoryRoutes(v1, deps.sql);
  commentRoutes(v1, deps.sql);
  retrievalRoutes(v1, deps.sql);
  viewRoutes(v1, deps.sql);
  dashboardRoutes(v1, deps.sql);
  pageRoutes(v1, {
    sql: deps.sql,
    origin: deps.pagesOrigin,
    appOrigin: publicOrigin,
    storage: deps.fileStorage,
  });
  whatsappChatRoutes(v1, { sql: deps.sql, whatsappNumbers });
  buildRoutes(v1, builds);
  voiceAgentRoutes(v1, customerConversations, builds);
  featureActivityRoutes(v1, deps.sql);
  agentChatRoutes(v1, agent, publicOrigin);
  agentWhatsAppRoutes(v1, whatsapp?.links);
  extensionRoutes(v1, extensions, !deps.accountsSecret);
  changeRoutes(v1, deps.sql, extensions.catalog);
  runtimeRoutes(
    v1,
    deps.sql,
    extensions.catalog,
    deps.extensionSecrets,
    extensions.oauthClients,
    deps.agent?.tasks === false ? undefined : agentTools,
  );
  const whatsappProvider = deps.whatsappProvider ?? localKapso;
  extensionDataRoutes(
    v1,
    deps.sql,
    extensions.catalog,
    deps.extensionSecrets,
    publicOrigin,
    whatsappProvider,
  );
  calendarProviderRoutes(v1, deps.sql, extensions.catalog);
  calendarReadRoutes(v1, deps.sql);
  webhookRuntime(v1, deps.webhooks);
  if (!deps.restricted)
    whatsappRoutes(v1, deps.sql, extensions, publicOrigin, deps.execution?.wake, whatsappProvider);
  fileRoutes(v1, deps.sql, deps.fileStorage, deps.fileQuota);
  recordingRoutes(v1, deps.sql, deps.fileStorage, recordings);
  // The briefing lists the tools of the same external server as /mcp.
  const mcpOptions: InProcessMcpOptions = {
    ...toolOptions,
    publicOrigin,
    buildSurface: 'mcp',
  };
  agentBriefingRoutes(v1, deps.sql, mcpOptions);
  app.route('/v1', v1);

  // Accounts mode: apps connect to /mcp over OAuth as well as with API keys
  // (accounts spec 4.7). The authorization server is Better Auth, under
  // /account; this function only checks its tokens.
  const oauth = deps.accountsSecret && publicOrigin ? oauthSettings(publicOrigin) : undefined;
  if (oauth && publicOrigin) {
    const setupUrl = `${publicOrigin}/mcp/setup`;
    app.get('/mcp/setup', (c) => c.text(hostedSetup(publicOrigin)));
    const help: MiddlewareHandler<AppEnv> = async (c, next) => {
      c.header('Link', `<${setupUrl}>; rel="help"`);
      const accept = c.req.header('accept') ?? '';
      // MCP GET requests ask for SSE. A plain, anonymous GET is an agent or
      // person looking up what to do with this URL.
      if (
        c.req.method === 'GET' &&
        !c.req.header('authorization') &&
        !accept.includes('text/event-stream') &&
        !accept.includes('application/json')
      ) {
        return accept.includes('text/html')
          ? c.redirect(setupUrl)
          : c.text(hostedSetup(publicOrigin));
      }
      await next();
    };
    app.use('/mcp', help);
    app.use(PINNED_MCP_ROUTE, help);
    const rest = installationOAuthSettings(publicOrigin);
    app.get('/.well-known/oauth-protected-resource/recorder', (c) => {
      const recorder = recorderOAuthSettings(publicOrigin);
      return c.json({
        resource: recorder.resource,
        authorization_servers: [recorder.issuer],
        scopes_supported: [RECORDER_SCOPE, 'offline_access'],
        bearer_methods_supported: ['header'],
      });
    });
    app.get('/.well-known/oauth-protected-resource/cli', (c) => {
      const cli = cliOAuthSettings(publicOrigin);
      return c.json({
        resource: cli.resource,
        authorization_servers: [cli.issuer],
        scopes_supported: ['read', 'offline_access'],
        bearer_methods_supported: ['header'],
      });
    });
    app.get('/.well-known/oauth-protected-resource/v1', (c) => {
      c.header('Cache-Control', 'public, max-age=3600');
      return c.json({
        resource: rest.resource,
        authorization_servers: [rest.issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['read', 'write', 'offline_access'],
        resource_name: 'Retainer workspace apps',
      });
    });
    // RFC 9728 protected resource metadata: static, so the API serves it.
    const metadata = {
      resource: oauth.resource,
      authorization_servers: [oauth.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [...OAUTH_SCOPES],
      resource_name: 'Retainer',
      resource_documentation: setupUrl,
    };
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      app.get(path, (c) => {
        c.header('Cache-Control', 'public, max-age=3600');
        return c.json(metadata);
      });
    }
    // A pinned address is a resource of its own (accounts spec 4.7).
    app.get(`/.well-known/oauth-protected-resource${PINNED_MCP_ROUTE}`, (c) => {
      c.header('Cache-Control', 'public, max-age=3600');
      return c.json({
        ...metadata,
        resource: pinnedMcpAddress(publicOrigin, c.req.param('workspace')),
      });
    });
  }
  mcpRoute(app, deps.sql, { ...mcpOptions, oauth, rateLimit: limit });

  if (deps.webDir) {
    const root = resolve(deps.webDir);
    // No other site may frame the app: the consent page, where a person lets
    // an app in, must not be clickjacked (accounts spec 4.7). Requests from
    // the app send only the origin as Referer: an OAuth page's address is
    // long, and API Gateway refuses headers over 10 KB, which cookies other
    // apps set on a parent domain can already come close to.
    // Files under assets/ have a content hash in their names, so a browser
    // can keep them for good. Everything else, index.html above all (served
    // here for /app/ too), is checked on every load, so a new build's
    // index.html, which names the new files, is seen at once.
    const isAsset = (path: string) => path.startsWith('/app/assets/');
    app.use('/app/*', async (c, next) => {
      await next();
      c.header('Content-Security-Policy', "frame-ancestors 'none'");
      c.header('X-Frame-Options', 'DENY');
      c.header('Referrer-Policy', 'strict-origin');
      if (c.res.status !== 200) return;
      c.header(
        'Cache-Control',
        isAsset(c.req.path) ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
      // The file sent depends on Accept-Encoding even when it is the plain one:
      // without this, a shared cache could keep the plain copy for every browser.
      if (!/accept-encoding/i.test(c.res.headers.get('Vary') ?? ''))
        c.header('Vary', 'Accept-Encoding', { append: true });
    });
    app.get('/app', (c) => c.redirect('/app/'));
    app.use(
      '/app/*',
      serveStatic({
        root,
        precompressed: true,
        rewriteRequestPath: (path) => path.replace(/^\/app/, ''),
      }),
    );
    app.get('/app/*', async (c, next) => {
      if (isAsset(c.req.path)) return next();
      return serveStatic({ path: resolve(root, 'index.html'), precompressed: true })(c, next);
    });
  }
  return app;
}
