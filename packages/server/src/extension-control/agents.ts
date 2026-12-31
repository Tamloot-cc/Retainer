import { invokeEvent, type LambdaEventInvoke, wakeFunction } from '../agent-sessions/dispatch.js';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import { AgentCalls } from '../agents/calls.js';
import { logQuietChats } from '../agents/chat-log.js';
import { bindAgentAccounts } from '../agents/definition.js';
import { ExtensionTools } from '../agents/extension-tools.js';
import { FunctionQueue } from '../agents/functions.js';
import { extensionMailboxes } from '../agents/mail.js';
import { jobModelWorker } from '../agents/model-actions.js';
import { modelUsd } from '../agents/prices.js';
import { jobRules } from '../agents/rules.js';
import { AgentRuntime } from '../agents/runtime.js';
import { Agents } from '../agents/service.js';
import { codeSurface } from '../agents/surface.js';
import { AgentTriggers } from '../agents/triggers.js';
import { AgentChecks } from '../agents/versions.js';
import { AgentWhatsApp, type AgentWhatsAppProvider } from '../agents/whatsapp-send.js';
import { AssignmentEngine, discoverJobWorkspaces } from '../assignment-runtime/engine.js';
import type { CustomerDialer } from '../channel-runtime/provider.js';
import { twilioDialer, twilioTyping } from '../channel-runtime/twilio.js';
import { twilioTemplates, twilioTexts } from '../channel-runtime/whatsapp-provider.js';
import {
  accountsMode,
  accountsOrigin,
  type Config,
  customerApiConfig,
  EXECUTOR_ROLE,
  ownerDatabaseUrl,
} from '../config.js';
import { createSql, type Sql } from '../db/client.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import type { RunTokens } from '../extension-runtime/tokens.js';
import { log } from '../log.js';
import { agentToolHost } from '../mcp/agent-tools.js';
import { AgentCodeWorker } from '../worker/agent-code.js';
import {
  type AgentRunDriver,
  AgentWorker,
  HttpAgentRunDriver,
  LambdaAgentRunDriver,
} from '../worker/agents.js';
import {
  jobExecutable,
  jobRunnerDriver,
  reachesRunner,
  runnerApiOrigin,
  runnerModelOrigin,
} from './agent-runner.js';
import { registerAgentWake } from './agent-wake.js';

/** What reaches Twilio: messages, and calls. */
type AgentPhoneProvider = AgentWhatsAppProvider & { dialer: CustomerDialer };

function directTwilio(config: Config): AgentPhoneProvider | undefined {
  const { RETAINER_TWILIO_ACCOUNT_SID: account, RETAINER_TWILIO_AUTH_TOKEN: token } = config;
  return account && token
    ? {
        text: twilioTexts(account, token),
        templates: twilioTemplates(account, token),
        typing: twilioTyping(account, token),
        dialer: twilioDialer(account, token),
      }
    : undefined;
}

/** Finds the workspaces with work that is due, across all of them. */
export function jobDiscoverySql(config: Config) {
  return config.RETAINER_EXECUTOR_DATABASE_URL
    ? createSql(config.RETAINER_EXECUTOR_DATABASE_URL, { max: 1, statementTimeoutMs: 5_000 })
    : createSql(ownerDatabaseUrl(config), {
        role: EXECUTOR_ROLE,
        max: 1,
        statementTimeoutMs: 5_000,
      });
}

export function agentsFrom(
  config: Config,
  sql: Sql,
  catalog: RuntimeCatalog,
  wakeTools?: () => Promise<void>,
  invoke: LambdaEventInvoke = invokeEvent,
  /** Hosted, what reaches Twilio for a function that cannot. */
  provider: AgentPhoneProvider | undefined = directTwilio(config),
) {
  const queue = new ExtensionQueue(sql, catalog);
  const mailboxes = extensionMailboxes(sql, catalog, queue, wakeTools);
  const extensions = new ExtensionTools(sql, catalog, queue, wakeTools);
  const bind = bindAgentAccounts(mailboxes, extensions);
  const engine = new AssignmentEngine(sql, {
    concurrency: config.RETAINER_AGENTS_CONCURRENCY,
    bindMailbox: bind,
    rules: jobRules,
  });

  registerAgentWake(config, invoke);
  const target = config.RETAINER_AGENTS_FUNCTION;
  const send = target
    ? (what: string, event: Record<string, string>) => wakeFunction(what, target, event, invoke)
    : undefined;
  const origin = accountsMode(config) ? accountsOrigin(config) : config.RETAINER_PUBLIC_ORIGIN;
  // Twilio reports on a message or a call only to an https address.
  const reached = provider && origin && new URL(origin).protocol === 'https:' ? origin : undefined;
  const whatsapp = provider && reached ? new AgentWhatsApp(sql, provider, reached) : undefined;
  const { voice, twilio, outbound, limits } = customerApiConfig(config);
  const calls =
    provider && reached && twilio && voice?.origin.startsWith('https://')
      ? new AgentCalls(sql, {
          voice,
          dialer: provider.dialer,
          authToken: twilio.authToken,
          publicOrigin: reached,
          ...outbound,
          limits,
          bind,
        })
      : undefined;
  return {
    engine,
    twilio,
    whatsapp,
    calls,
    mailboxes,
    extensions,
    service: new Agents(sql, mailboxes, {
      execution: {
        ready:
          !!agentRunDriver(config) && (config.RETAINER_EXTENSION_DRIVER !== 'lambda' || !!target),
        code: !!runnerApiOrigin(config) && reachesRunner(config) && !!jobExecutable(config),
      },
      extensions,
      ...(origin && { web: { origin, slugs: accountsMode(config) } }),
      host: agentToolHost(sql),
      ...(calls && {
        voices: [
          ...new Set(
            [calls.options.voice.model.voice ?? [], calls.options.voice.voices ?? []].flat(),
          ),
        ],
        hangUp: (workspaceId, stopped) => calls.hangUp(workspaceId, stopped),
      }),
      ...(send && {
        wakeCheck: (workspaceId, versionId) =>
          send('a check', { task: 'check-version', workspaceId, versionId }),
      }),
    }),
    /** `host` is Retainer's own tools, which the interface layer builds. */
    runtime: (host?: RetainerToolHost) =>
      new AgentRuntime({
        sql,
        engine,
        mailboxes,
        extensions,
        host,
        whatsapp,
        calls,
        pagesOrigin: config.RETAINER_PAGES_ORIGIN,
        ...(send && {
          wakeFunction: (workspaceId, actionId) =>
            send('a function', { task: 'run-function', workspaceId, actionId }),
        }),
      }),
  };
}

/** How a claimed run reaches the agent role: its Lambda function, or its container. */
export function agentRunDriver(config: Config): AgentRunDriver | undefined {
  if (config.RETAINER_AGENT_FUNCTION)
    return new LambdaAgentRunDriver(config.RETAINER_AGENT_FUNCTION);
  if (config.RETAINER_AGENT_UPSTREAM && config.RETAINER_AGENT_RUNTIME_SECRET)
    return new HttpAgentRunDriver(
      config.RETAINER_AGENT_UPSTREAM,
      config.RETAINER_AGENT_RUNTIME_SECRET,
    );
  return undefined;
}

/** The worker that starts runs, or nothing when agents are off or have nowhere to run. */
export function agentWorkerFrom(
  config: Config,
  sql: Sql,
  discovery: Sql,
  catalog: RuntimeCatalog,
  tokens: Pick<RunTokens, 'issueJob'>,
) {
  const agents = agentsFrom(config, sql, catalog);
  const driver = agentRunDriver(config);
  if (!agents || !driver) return undefined;
  return new AgentWorker({
    discover: (limit, after) => discoverJobWorkspaces(discovery, limit, after),
    engine: agents.engine,
    triggers: new AgentTriggers(sql, agents.mailboxes),
    logChats: (workspaceId) => logQuietChats(sql, workspaceId),
    tokens,
    driver,
    onError: (error) => log.error('Starting an agent run failed.', error),
  });
}

/**
 * The worker that checks agents' code and runs their functions, or nothing when
 * agents are off. Without a sandbox it still answers every check, saying so.
 */
export function agentCodeWorkerFrom(
  config: Config,
  sql: Sql,
  discovery: Sql,
  catalog: RuntimeCatalog,
  tokens: RunTokens,
) {
  const agents = agentsFrom(config, sql, catalog);
  if (!agents) return undefined;
  const executable = jobExecutable(config);
  const apiOrigin = runnerApiOrigin(config);
  // Without a way to reach the sandbox only code is unavailable. Agents without it go on.
  const driver = executable && reachesRunner(config) ? jobRunnerDriver(config, sql) : undefined;
  const host = agentToolHost(sql);
  return new AgentCodeWorker({
    discover: (limit, after) => discoverJobWorkspaces(discovery, limit, after),
    functions: new FunctionQueue(sql),
    checks: new AgentChecks(sql, agents),
    tokens,
    fail: (lease, code, message) => agents.engine.fail(lease, code, message),
    surface: codeSurface({ sql, host, extensions: agents.extensions }),
    ...(executable &&
      driver &&
      apiOrigin && {
        runner: {
          executable,
          apiOrigin,
          invoke: (target, invocation, signal) => driver.invoke(target, invocation, signal),
        },
      }),
    model: jobModelWorker({
      sql,
      tokens,
      origin: runnerModelOrigin(config),
      model: config.RETAINER_AGENTS_CODE_MODEL,
      dailyLimit: config.RETAINER_AGENTS_CODE_MODEL_CALLS_PER_DAY,
      price: (usage, model) =>
        modelUsd(
          {
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            cacheReadTokens: usage.cache_read_input_tokens ?? 0,
            cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
          },
          model,
        ),
    }),
    concurrency: config.RETAINER_AGENTS_CONCURRENCY,
    onError: (error) => log.error('Running an agent’s code failed.', error),
  });
}
