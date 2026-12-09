import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import { JobEngine } from '../job-runtime/engine.js';
import { JobActionBroker } from '../jobs/action-broker.js';
import { jobGmailActions } from '../jobs/gmail-actions.js';
import { reserveModelAction } from '../jobs/model-actions.js';
import { jobRecordActions } from '../jobs/record-actions.js';

export function jobRuntimeFrom(
  config: Config,
  sql: Sql,
  catalog: RuntimeCatalog,
  wakeTools?: () => Promise<void>,
) {
  const secret = config.RETAINER_JOB_ENDING_SECRET;
  if (!secret) return undefined;
  return new JobActionBroker({
    sql,
    engine: new JobEngine(sql, secret),
    tool: jobGmailActions(catalog, new ExtensionQueue(sql, catalog)),
    ...(wakeTools ? { wakeTools } : {}),
    recordWrite: jobRecordActions(sql),
    ...(config.RETAINER_MODEL_ORIGIN || config.RETAINER_MODEL_API_KEY
      ? { model: { enqueue: reserveModelAction } }
      : {}),
  });
}
