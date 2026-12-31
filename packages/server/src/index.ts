import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { agentTaskDriver } from './agent-sessions/dispatch.js';
import { whatsAppChannelConfig, whatsAppWorker } from './agent-sessions/whatsapp-configuration.js';
import { createApp, recordingOptions } from './api/app.js';
import { withPagesHost } from './api/pages-host.js';
import {
  accountsMode,
  accountsOrigin,
  agentApiConfig,
  customerApiConfig,
  forwardedClient,
  loadConfig,
  mailConfigured,
  ownerDatabaseUrl,
  rateLimitPerMinute,
} from './config.js';
import {
  createApiSql,
  createControlSql,
  createRuntimeSql,
  createSql,
  type Sql,
} from './db/client.js';
import { applyLogins } from './db/logins.js';
import {
  agentCodeWorkerFrom,
  agentsFrom,
  agentWorkerFrom,
  jobDiscoverySql,
} from './extension-control/agents.js';
import { createExtensionControlApp } from './extension-control/app.js';
import { extensionServices } from './extension-control/configuration.js';
import { createJobExecutor, jobExecutable } from './extension-control/job-execution.js';
import { jobRuntimeFrom } from './extension-control/job-runtime.js';
import { setAgentWake } from './job-runtime/wake.js';
import { log, setLogLevel } from './log.js';
import { bootstrap, firstBootBanner } from './operator/bootstrap.js';
import { rebuildLinkedInIdentifiers } from './records/rebuild-linkedin.js';
import { rebuildSearchText } from './records/rebuild-search.js';
import { sweepAgentCalls } from './worker/agent-calls.js';
import { startWorker } from './worker/index.js';
import { startMailer } from './worker/mail.js';
import { startPurger } from './worker/purge.js';
import { customerWorkerLines, sweepVoiceAgents } from './worker/voice-agents.js';
import { upgradeWorkspaces } from './workspaces/upgrade.js';

// The agent runtime (docs/specs/agent.md §4.3, §13) runs alone: it opens no
// pool but the `mastra` role's and runs no migrations, so it branches before
// anything below loads the configuration or connects as the owner.
if (process.env.RETAINER_ROLE === 'agent') {
  const { serveAgentRuntime } = await import('@retainer/agent/runtime');
  await serveAgentRuntime();
}

const config = loadConfig();
setLogLevel(config.LOG_LEVEL);

// Boot tasks run as the migration role: only it can create workspaces and keys,
// and it rebuilds stale search text and upgrades workspaces across the database.
const owner = createSql(ownerDatabaseUrl(config), { max: 1 });
try {
  // The runtime and control roles log in themselves when their URLs are set.
  await applyLogins(config, owner);
  const firstBoot = await bootstrap(owner);
  // Printed whatever LOG_LEVEL is: it holds the only copy of the first key.
  if (firstBoot) console.log(firstBootBanner(firstBoot));
  // A migration that changes how search text is built leaves it null (5.1).
  const rebuilt = await rebuildSearchText(owner);
  if (rebuilt > 0) log.info(`Rebuilt the search text of ${rebuilt} records.`);
  // Opaque LinkedIn IDs used to be lowercased; their identifiers regain case (companion-linkedin-sync.md §2).
  const linkedIn = await rebuildLinkedInIdentifiers(owner);
  if (linkedIn > 0) log.info(`Rederived the LinkedIn identifiers of ${linkedIn} fields.`);
  // A release that adds built-in objects, fields or protection brings older
  // workspaces up to it (3); it logs what it did.
  await upgradeWorkspaces(owner);
} finally {
  await owner.end({ timeout: 5 });
}

// Everything else runs as the runtime role, so row-level security applies.
// The API and the worker each get their own pool: only the API's has the
// statement timeout, and a long consolidator pass does not take the API's
// connections (accounts spec 4.8).
const stops: Array<() => Promise<void>> = [];
const pools: Sql[] = [];
const role = config.RETAINER_ROLE;
const pool = (sql: Sql) => {
  pools.push(sql);
  return sql;
};

// Accounts mode (accounts spec 4.1): /account runs as the control role, in
// this process with `all` or alone with `control`. Loaded only then, so key
// mode never loads Better Auth.
let accounts:
  | { fetch: (request: Request, env: Record<string, unknown>) => Response | Promise<Response> }
  | undefined;
if (accountsMode(config) && (role === 'all' || role === 'control')) {
  const { createAccountsServer } = await import('./accounts/index.js');
  const { removeEndedConnections } = await import('./accounts/logins.js');
  // Ended after every stop, so the purger finishes a removal first.
  const control = pool(createControlSql(config, { max: config.RETAINER_DB_POOL_MAX }));
  const authControl = pool(createControlSql(config, { max: config.RETAINER_DB_POOL_MAX }));
  const accountApp = createAccountsServer({
    config,
    sql: control,
    authSql: authControl,
    clientIp: (c) => getConnInfo(c).remote.address,
  });
  await accountApp.initializeCli();
  accounts = accountApp;
  // Removes deleted workspaces for good once their grace period ends (4.5).
  stops.push(startPurger({ sql: control, removeEndedConnections }).stop);
  if (mailConfigured(config)) stops.push(startMailer({ sql: control, settings: config }).stop);
}

const extensionApiSql =
  role === 'api' || role === 'all' || role === 'extensions'
    ? pool(createApiSql(config, { max: config.RETAINER_DB_POOL_MAX }))
    : undefined;
const extensionWorkerSql =
  role === 'worker' || role === 'all' || role === 'files'
    ? pool(createRuntimeSql(config, { max: config.RETAINER_DB_POOL_MAX }))
    : undefined;
const agentWhatsApp = whatsAppChannelConfig(config);
const extensions = await extensionServices(config, {
  broker: role === 'all' || role === 'api' || role === 'extensions',
  ...(extensionApiSql && ['all', 'api', 'extensions'].includes(role)
    ? { ingressSql: extensionApiSql }
    : {}),
  ...(extensionWorkerSql ? { workerSql: extensionWorkerSql } : {}),
});
if (role === 'api' || role === 'all' || role === 'control' || role === 'extensions') {
  const clientIp = (c: Context) =>
    forwardedClient(c.req.header('x-forwarded-for'), config.RETAINER_TRUSTED_PROXY_HOPS) ??
    getConnInfo(c).remote.address;
  const app =
    role === 'control'
      ? undefined
      : (role === 'extensions' ? createExtensionControlApp : createApp)({
          sql: extensionApiSql as Sql,
          fileStorage: extensions.fileStorage,
          fileQuota: config.RETAINER_FILE_QUOTA_BYTES,
          recordings: recordingOptions(config),
          extensionCatalog: extensions.catalog,
          extensionActivation: extensions.activationReady,
          inboxDomain: config.RESEND_INBOX_DOMAIN,
          webhooks: extensions.webhooks,
          ...(extensions.tokens ? { runTokens: extensions.tokens } : {}),
          jobRuntime: jobRuntimeFrom(config, extensionApiSql as Sql, extensions.catalog.runtime),
          agents: agentsFrom(config, extensionApiSql as Sql, extensions.catalog.runtime),
          ...(extensions.broker ? { extensionSecrets: extensions.broker } : {}),
          extensionOAuthClients: extensions.oauthClients,
          webDir: config.RETAINER_WEB_DIR,
          // The same origin /account issues OAuth tokens for, even in its own container.
          publicOrigin: accountsMode(config)
            ? accountsOrigin(config)
            : config.RETAINER_PUBLIC_ORIGIN,
          accountsSecret: config.RETAINER_AUTH_SECRET,
          rateLimit: { limit: rateLimitPerMinute(config) },
          pagesOrigin: config.RETAINER_PAGES_ORIGIN,
          clientIp,
          // Self-hosted serves the model proxy in this process (model calls spec 3.6).
          model: {
            apiKey: config.RETAINER_MODEL_API_KEY,
            upstream: config.RETAINER_MODEL_UPSTREAM_ORIGIN,
          },
          modelUsageSecret: config.RETAINER_MODEL_USAGE_SECRET,
          ...(config.RETAINER_SPEECH_API_KEY
            ? {
                speech: {
                  apiKey: config.RETAINER_SPEECH_API_KEY,
                  upstream: config.RETAINER_SPEECH_UPSTREAM_ORIGIN,
                  webhookId: config.RETAINER_SPEECH_WEBHOOK_ID,
                  send: config.RETAINER_SPEECH_SEND,
                },
              }
            : {}),
          speechWebhookSecret: config.RETAINER_SPEECH_WEBHOOK_SECRET,
          agent: agentApiConfig(config),
          voiceAgents: { ...customerApiConfig(config), lineDriver: agentTaskDriver(config) },
          agentWhatsApp,
          execution: {
            modelAvailable: !!(config.RETAINER_MODEL_API_KEY || config.RETAINER_MODEL_ORIGIN),
          },
        });
  const serveApp = (request: Request, env: Record<string, unknown>) => {
    if (accounts) {
      const { pathname } = new URL(request.url);
      if (
        pathname === '/account' ||
        pathname.startsWith('/account/') ||
        pathname.startsWith('/.well-known/oauth-authorization-server')
      ) {
        return accounts.fetch(request, env);
      }
    }
    if (app) return app.fetch(request, env);
    return Response.json({ error: { code: 'not_found', message: 'not found' } }, { status: 404 });
  };
  const fetch = withPagesHost(serveApp, {
    origin: config.RETAINER_PAGES_ORIGIN,
    sql: role === 'api' || role === 'all' ? extensionApiSql : undefined,
    storage: extensions.fileStorage,
    appOrigin: accountsOrigin(config),
    clientIp,
  });
  const server = serve({ fetch, port: config.PORT }, (info) => {
    log.info(`Retainer ${role} listening on http://localhost:${info.port}`);
  });
  stops.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
}

// A split API process holds the agent runtime and Twilio settings the
// workers lack, so it moves WhatsApp conversations along itself.
if (config.RETAINER_ROLE === 'api') {
  const linesSql = pool(createRuntimeSql(config, { max: 2 }));
  const lines = customerWorkerLines(config, linesSql);
  if (lines.available) {
    let stopped = false;
    let running = Promise.resolve();
    const timer = setInterval(() => {
      running = running
        .then(() => sweepVoiceAgents(linesSql, () => stopped, lines))
        .then(() => sweepAgentCalls(linesSql, () => stopped))
        .catch((error: unknown) =>
          log.error(`Customer conversation maintenance failed: ${(error as Error).message}`),
        );
    }, 30_000);
    stops.push(async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    });
  }
}

if (
  config.RETAINER_ROLE === 'worker' ||
  config.RETAINER_ROLE === 'all' ||
  config.RETAINER_ROLE === 'files'
) {
  const workerSql = pool(createRuntimeSql(config, { max: config.RETAINER_DB_POOL_MAX }));
  const worker = await startWorker({
    sql: workerSql,
    intervalMinutes: config.RETAINER_CONSOLIDATE_INTERVAL_MINUTES,
    lines: customerWorkerLines(config, workerSql),
  });
  stops.push(worker.stop);
  const executor = extensions.executor;
  if (executor) {
    // Continuous loop: a finished run frees its slot at once, so one long run never stalls dispatch.
    const running = executor.run({
      onError: () => log.error('Extension executor pass failed.'),
    });
    stops.push(async () => {
      executor.stop();
      await running;
    });
  }
}

// The agent Compose overlay configures WhatsApp on Retainer itself. When
// other overlays make it API-only, run this channel with a separate pool.
const whatsAppSql =
  extensionWorkerSql ??
  (role === 'api' && agentWhatsApp
    ? pool(createRuntimeSql(config, { max: config.RETAINER_DB_POOL_MAX }))
    : undefined);
const whatsapp = whatsAppSql ? whatsAppWorker(config, whatsAppSql) : undefined;
if (whatsapp) {
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= whatsapp
      .tick(Date.now() + 20_000)
      .catch(() => log.warn('WhatsApp agent maintenance failed'))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, 2000);
  tick();
  stops.push(async () => {
    clearInterval(timer);
    await running;
    await whatsapp.dispose();
  });
}

if (extensions.recordingMaintenance) {
  const maintenance = extensions.recordingMaintenance;
  let running = Promise.resolve(),
    busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    running = maintenance
      .tick()
      .then(() => {})
      .catch(() => log.error('Recording maintenance failed.'))
      .finally(() => {
        busy = false;
      });
  };
  // Every few seconds: a person waits for a recording to join and log.
  const timer = setInterval(tick, 5000);
  tick();
  stops.push(async () => {
    clearInterval(timer);
    maintenance.stop();
    await running;
  });
}

if (extensions.fileMaintenance) {
  let running = Promise.resolve(),
    busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    running = (extensions.fileMaintenance as NonNullable<typeof extensions.fileMaintenance>)
      .tick()
      .then(() => {})
      .catch(() => log.error('File storage maintenance failed.'))
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(tick, 60000);
  tick();
  stops.push(async () => {
    clearInterval(timer);
    extensions.fileMaintenance?.stop();
    await running;
  });
}

if ((role === 'worker' || role === 'all') && extensionWorkerSql && jobExecutable(config)) {
  if (!extensions.tokens) throw new Error('job run credentials are not configured');
  const jobs = createJobExecutor(
    config,
    extensionWorkerSql,
    pool(jobDiscoverySql(config)),
    extensions.tokens,
  );
  const stop = new AbortController();
  const running = jobs
    .run({ signal: stop.signal })
    .catch(() => log.error('Job executor stopped unexpectedly'));
  stops.push(async () => {
    stop.abort();
    await running;
  });
}

if ((role === 'worker' || role === 'all') && extensionWorkerSql && extensions.tokens) {
  // Off unless RETAINER_AGENTS is set and the agent role is reachable.
  const agents = agentWorkerFrom(
    config,
    extensionWorkerSql,
    pool(jobDiscoverySql(config)),
    extensions.catalog.runtime,
    extensions.tokens,
  );
  // Checks agents' code and runs their functions, also while the agent role is away.
  const code = agentCodeWorkerFrom(
    config,
    extensionWorkerSql,
    pool(jobDiscoverySql(config)),
    extensions.catalog.runtime,
    extensions.tokens,
  );
  // What this process commits is taken up at once. The worker's poll finds the rest.
  if (agents) setAgentWake(async () => agents.signal());
  for (const worker of [agents, code]) {
    if (!worker) continue;
    const stop = new AbortController();
    const running = worker
      .run({ signal: stop.signal })
      .catch(() => log.error('Agent worker stopped unexpectedly'));
    stops.push(async () => {
      stop.abort();
      await running;
    });
  }
}

if (extensions.changeMaintenance) {
  let running = Promise.resolve(),
    busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    running = (extensions.changeMaintenance as NonNullable<typeof extensions.changeMaintenance>)
      .tick()
      .then((result) => {
        if (result.failed) log.error('Change dispatch or retention remains pending.');
      })
      .catch(() => log.error('Change maintenance failed.'))
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(tick, 1000);
  tick();
  stops.push(async () => {
    clearInterval(timer);
    extensions.changeMaintenance?.stop();
    await running;
  });
}

async function shutdown(signal: string) {
  log.info(`${signal} received, shutting down.`);
  await Promise.allSettled(stops.map((stop) => stop()));
  await extensions.close();
  await Promise.allSettled(pools.map((sql) => sql.end({ timeout: 5 })));
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
