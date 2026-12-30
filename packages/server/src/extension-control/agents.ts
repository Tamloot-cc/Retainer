import { invokeEvent, type LambdaEventInvoke, wakeFunction } from '../agent-sessions/dispatch.js';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import { bindAgentAccounts } from '../agents/definition.js';
import { ExtensionTools } from '../agents/extension-tools.js';
import { FunctionQueue } from '../agents/functions.js';
import { extensionMailboxes } from '../agents/mail.js';
import { modelUsd } from '../agents/prices.js';
import { AgentRuntime } from '../agents/runtime.js';
import { Agents } from '../agents/service.js';
import { codeSurface } from '../agents/surface.js';
import { AgentTriggers } from '../agents/triggers.js';
import { AgentChecks } from '../agents/versions.js';
import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import type { RunTokens } from '../extension-runtime/tokens.js';
import { discoverJobWorkspaces, JobEngine } from '../job-runtime/engine.js';
import { jobModelWorker } from '../jobs/model-actions.js';
import { jobRules } from '../jobs/rules.js';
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
  runnerApiOrigin,
  runnerModelOrigin,
} from './job-runner.js';

/**
 * Agents of the rebuild, behind `RETAINER_AGENTS` (agents-rebuild-step-1).
 * Nothing of them exists with the flag off.
 */
export function agentsFrom(
  config: Config,
  sql: Sql,
  catalog: RuntimeCatalog,
  wakeTools?: () => Promise<void>,
  invoke: LambdaEventInvoke = invokeEvent,
) {
  const secret = config.RETAINER_JOB_ENDING_SECRET;
  if (!config.RETAINER_AGENTS || !secret) return undefined;
  const queue = new ExtensionQueue(sql, catalog);
  const mailboxes = extensionMailboxes(sql, catalog, queue, wakeTools);
  const extensions = new ExtensionTools(sql, catalog, queue, wakeTools);
  const engine = new JobEngine(sql, secret, {
    concurrency: config.RETAINER_JOBS_CONCURRENCY,
    bindMailbox: bindAgentAccounts(mailboxes, extensions),
    rules: jobRules,
  });

  const target = config.RETAINER_AGENTS_FUNCTION;
  // Hosted, what a person or a run just left waiting is taken up at once. A wake that is
  // lost costs time only: the function's schedule finds the work.
  const send = target
    ? (what: string, event: Record<string, string>) => wakeFunction(what, target, event, invoke)
    : undefined;
  return {
    engine,
    mailboxes,
    extensions,
    service: new Agents(sql, mailboxes, {
      extensions,
      host: agentToolHost(sql),
      ...(send && {
        wake: (workspaceId, assignmentId) =>
          send('an assignment', { task: 'run-assignment', workspaceId, assignmentId }),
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
  const driver = executable && jobRunnerDriver(config, sql);
  const modelOrigin = runnerModelOrigin(config);
  const host = agentToolHost(sql);
  return new AgentCodeWorker({
    discover: (limit, after) => discoverJobWorkspaces(discovery, limit, after),
    functions: new FunctionQueue(sql),
    checks: new AgentChecks(sql, agents),
    tokens,
    fail: (lease, code, message) => agents.engine.fail(lease, code, message),
    surface: (workspaceId, definition) =>
      codeSurface({ sql, host, extensions: agents.extensions }, workspaceId, definition),
    ...(executable &&
      driver &&
      apiOrigin && {
        runner: {
          executable,
          apiOrigin,
          invoke: (target, invocation, signal) => driver.invoke(target, invocation, signal),
        },
      }),
    ...(modelOrigin && {
      model: jobModelWorker({
        sql,
        tokens,
        origin: modelOrigin,
        model: config.RETAINER_JOB_MODEL,
        dailyLimit: config.RETAINER_JOB_MODEL_CALLS_PER_DAY,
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
    }),
    concurrency: config.RETAINER_JOBS_CONCURRENCY,
    onError: (error) => log.error('Running an agent’s code failed.', error),
  });
}
