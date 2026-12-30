import { z } from 'zod';
import { type Config, loadConfig } from '../config.js';
import { createRuntimeSql } from '../db/client.js';
import { agentCodeWorkerFrom, agentWorkerFrom } from '../extension-control/agents.js';
import { runTokensFrom } from '../extension-control/configuration.js';
import { jobDiscoverySql } from '../extension-control/job-execution.js';
import { parseExtensionCatalog } from '../extensions/catalog.js';
import { withWriterInvocation } from './writer-admission.js';

type LambdaDeadline = { getRemainingTimeInMillis(): number };
const TEARDOWN_MS = 5_000;

const eventSchema = z.union([
  /** One assignment, when an event was appended for it. Waits out the pause of its chat. */
  z.strictObject({
    task: z.literal('run-assignment'),
    workspaceId: z.uuid(),
    assignmentId: z.uuid(),
  }),
  /** One workspace, when a trigger caught something or a run made room for others. */
  z.strictObject({ task: z.literal('run-workspace'), workspaceId: z.uuid() }),
  /** One function call, when a run queued it. */
  z.strictObject({
    task: z.literal('run-function'),
    workspaceId: z.uuid(),
    actionId: z.uuid(),
  }),
  /** The code of one version, when it was saved. */
  z.strictObject({
    task: z.literal('check-version'),
    workspaceId: z.uuid(),
    versionId: z.uuid(),
  }),
  /** The schedule: wake-ups, expiry, retries and lost leases. */
  z.strictObject({ task: z.literal('run-agents') }),
]);

/**
 * The hosted entry for agents (agents-rebuild-step-1 §10). It claims due
 * assignments and hands each run to the agent role's function, which runs the
 * loop. It runs no model itself.
 */
export async function createAgentsHandler(config: Config) {
  const sql = createRuntimeSql(config, { max: 4, statementTimeoutMs: 10_000 });
  const discovery = jobDiscoverySql(config);
  try {
    const tokens = await runTokensFrom(config, true);
    if (!tokens) throw new Error('run signing credentials are not configured');
    const catalog = parseExtensionCatalog(config.RETAINER_EXTENSION_CATALOG).runtime;
    const worker = agentWorkerFrom(config, sql, discovery, catalog, tokens);
    const code = agentCodeWorkerFrom(config, sql, discovery, catalog, tokens);
    return async (raw: unknown, context: LambdaDeadline) => {
      // With RETAINER_AGENTS off there is no worker, and nothing runs.
      if (!worker || !code) return { started: 0 };
      const event = eventSchema.parse(raw);
      const remaining = AbortSignal.timeout(
        Math.max(1, context.getRemainingTimeInMillis() - TEARDOWN_MS),
      );
      if (event.task === 'run-function')
        return {
          started: Number(await code.runFunction(event.workspaceId, remaining, event.actionId)),
        };
      if (event.task === 'check-version')
        return {
          started: Number(await code.check(event.workspaceId, remaining, event.versionId)),
        };
      const deadline = Date.now() + context.getRemainingTimeInMillis() - TEARDOWN_MS;
      if (event.task === 'run-assignment')
        return { started: await worker.take(event.workspaceId, event.assignmentId, deadline) };
      if (event.task === 'run-workspace')
        return { started: await worker.passOver(event.workspaceId, deadline) };
      let started = 0;
      for (;;) {
        const passed = (await worker.pass(deadline)) + (await code.pass(remaining));
        started += passed;
        if (passed && Date.now() < deadline) continue;
        // Functions and checks run in this invocation. A pass that found nothing waits for them.
        await code.settled();
        return { started };
      }
    };
  } catch (error) {
    await Promise.all([sql.end(), discovery.end()]);
    throw error;
  }
}

let cached: ReturnType<typeof createAgentsHandler> | undefined;

export async function handler(event: unknown, context: LambdaDeadline) {
  return withWriterInvocation(context, async () => {
    cached ??= createAgentsHandler(loadConfig()).catch((error) => {
      cached = undefined;
      throw error;
    });
    return (await cached)(event, context);
  });
}
