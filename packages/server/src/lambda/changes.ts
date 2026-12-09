import { whatsAppWorker } from '../agent-sessions/whatsapp-configuration.js';
import { type Config, EXECUTOR_ROLE, loadConfig, ownerDatabaseUrl } from '../config.js';
import { createRuntimeSql, createSql } from '../db/client.js';
import {
  configuredAgentMaintenance,
  extensionServices,
} from '../extension-control/configuration.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import { log } from '../log.js';
import { ChangeMaintenance } from '../worker/changes.js';
import { RoutineMaintenance } from '../worker/routines.js';
import { hostedWhatsApp } from './agent-whatsapp.js';
import { withPassLock } from './deploy-lock.js';
import { withWriterInvocation } from './writer-admission.js';

/** Hosted IAM and scheduling live in retainer-cloud. */
export async function createChangeMaintenanceHandler(config: Config) {
  const services = await extensionServices(config),
    sql = createRuntimeSql(config, { max: 2 });
  const discovery = config.RETAINER_EXECUTOR_DATABASE_URL
    ? createSql(config.RETAINER_EXECUTOR_DATABASE_URL, { max: 1 })
    : createSql(ownerDatabaseUrl(config), { role: EXECUTOR_ROLE, max: 1 });
  const queue = new ExtensionQueue(
    sql,
    services.catalog.runtime,
    {
      queued: 10000,
      kvBytes: 1048576,
      changesPerMinute: config.RETAINER_TRIGGER_ENQUEUES_PER_MINUTE,
    },
    services.activation,
  );
  // Routine matching and schedules run here too, with their own budget (routines spec §11.3).
  const worker = new ChangeMaintenance(
      sql,
      discovery,
      queue,
      undefined,
      new RoutineMaintenance(sql, discovery, services.routinesAvailable),
      configuredAgentMaintenance(config, sql, discovery),
    ),
    deployLock = createRuntimeSql(config, { max: 1, keepConnections: true });
  const whatsapp = whatsAppWorker(
    config,
    sql,
    hostedWhatsApp(config.RETAINER_AGENT_WHATSAPP_FUNCTION),
  );
  return async () => {
    const result = await withPassLock(deployLock, async () => {
      const deadline = Date.now() + 20_000;
      const [changes, channel] = await Promise.allSettled([
        worker.tick(),
        whatsapp?.tick(deadline),
      ]);
      if (channel.status === 'rejected') log.warn('WhatsApp maintenance pass failed');
      if (changes.status === 'rejected') throw changes.reason;
      return changes.value;
    });
    if (result.failed) throw new Error('change dispatch or retention remains pending');
    return result;
  };
}
let cached: ReturnType<typeof createChangeMaintenanceHandler> | undefined;
export async function handler(event: unknown, context: { getRemainingTimeInMillis(): number }) {
  if (
    !event ||
    typeof event !== 'object' ||
    (event as { task?: unknown }).task !== 'dispatch-record-changes'
  )
    throw new Error('invalid change maintenance event');
  return withWriterInvocation(context, async () => {
    cached ??= createChangeMaintenanceHandler(loadConfig());
    return (await cached)();
  });
}
