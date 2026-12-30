import { invokeEvent, type LambdaEventInvoke } from '../agent-sessions/dispatch.js';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import { bindAgentMailbox } from '../agents/definition.js';
import { extensionMailboxes } from '../agents/mail.js';
import { AgentRuntime } from '../agents/runtime.js';
import { Agents } from '../agents/service.js';
import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import type { RunTokens } from '../extension-runtime/tokens.js';
import { discoverJobWorkspaces, JobEngine } from '../job-runtime/engine.js';
import { jobRules } from '../jobs/rules.js';
import { log } from '../log.js';
import {
  type AgentRunDriver,
  AgentWorker,
  HttpAgentRunDriver,
  LambdaAgentRunDriver,
} from '../worker/agents.js';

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
  const mailboxes = extensionMailboxes(sql, catalog, new ExtensionQueue(sql, catalog), wakeTools);
  const engine = new JobEngine(sql, secret, {
    concurrency: config.RETAINER_JOBS_CONCURRENCY,
    bindMailbox: bindAgentMailbox(mailboxes),
    rules: jobRules,
  });

  const target = config.RETAINER_AGENTS_FUNCTION;
  // Hosted, an assignment that was started or told something runs at once. A wake that is
  // lost costs time only: the function's schedule finds the assignment.
  const wake = target
    ? (workspaceId: string, assignmentId: string) =>
        void invoke(
          target,
          new TextEncoder().encode(
            JSON.stringify({ task: 'run-assignment', workspaceId, assignmentId }),
          ),
        ).catch((error: unknown) => log.error('Waking an assignment failed.', error))
    : undefined;
  return {
    engine,
    service: new Agents(sql, mailboxes, wake),
    /** `host` is Retainer's own tools, which the interface layer builds. */
    runtime: (host?: RetainerToolHost) => new AgentRuntime({ sql, engine, mailboxes, host }),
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
    tokens,
    driver,
    onError: (error) => log.error('Starting an agent run failed.', error),
  });
}
