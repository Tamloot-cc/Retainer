import { agentTaskDriver } from '../agent-sessions/dispatch.js';
import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import { JobEngine } from '../job-runtime/engine.js';
import { JobActionBroker } from '../jobs/action-broker.js';
import { enqueueJobAgent, jobAgentTool } from '../jobs/agent-bridge.js';
import { jobExtensionTools } from '../jobs/extension-tools.js';
import { reserveModelAction } from '../jobs/model-actions.js';
import { jobRecordActions } from '../jobs/record-actions.js';
import { jobRules } from '../jobs/rules.js';

export function jobRuntimeFrom(
  config: Config,
  sql: Sql,
  catalog: RuntimeCatalog,
  wakeTools?: () => Promise<void>,
) {
  const secret = config.RETAINER_JOB_ENDING_SECRET;
  if (!secret) return undefined;
  const agent = !!agentTaskDriver(config);
  const broker = new JobActionBroker({
    sql,
    engine: new JobEngine(sql, secret, {
      concurrency: config.RETAINER_JOBS_CONCURRENCY,
      rules: jobRules,
    }),
    tool: jobExtensionTools(catalog, new ExtensionQueue(sql, catalog)),
    ...(wakeTools ? { wakeTools } : {}),
    recordWrite: jobRecordActions(sql),
    ...(agent ? { agent: { enqueue: enqueueJobAgent } } : {}),
    ...(config.RETAINER_MODEL_ORIGIN || config.RETAINER_MODEL_API_KEY
      ? { model: { enqueue: reserveModelAction } }
      : {}),
  });
  return Object.assign(broker, agent ? { agentTool: jobAgentTool(sql, broker) } : {});
}
