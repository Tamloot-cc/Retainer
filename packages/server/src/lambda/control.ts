import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import type { Hono } from 'hono';
import { createAccountsServer } from '../accounts/index.js';
import { removeEndedConnections } from '../accounts/logins.js';
import { type Config, loadConfig, mailConfigured } from '../config.js';
import { createControlSql, type Sql } from '../db/client.js';
import { setLogLevel } from '../log.js';
import { deliverMailBySmtp, isMailEvent, type MailEvent } from '../worker/mail.js';
import { isPurgeEvent, type PurgeEvent } from '../worker/purge.js';
import { type PurgeReport, purgeDeletedWorkspaces } from '../workspaces/deletion.js';
import { withPassLock } from './deploy-lock.js';
import { clientIpOf, requireEdge } from './edge.js';
import { withHttpWriter, withWriterInvocation } from './writer-admission.js';

/**
 * The control function (accounts spec 4.6): /account behind API Gateway,
 * with Better Auth and the control role's login. It is the only function
 * with a route to the internet, through a NAT gateway, because Google and
 * Microsoft sign-in need one. The api function never loads this code.
 *
 * EventBridge also invokes it with `{ "task": "purge-deleted-workspaces" }`
 * to remove deleted workspaces for good (4.5) and ended connections (4.7). That run holds the deploy
 * lock shared, like a consolidator pass, so a migration waits for it; the
 * pool `openPurgeSql` makes must have `max: 1` and keep its connection
 * (deploy-lock.ts). It is opened for each run and closed after, so a warm
 * instance that also serves /account holds only its two pools' connections.
 * `{ "task": "deliver-cli-mail" }` sends queued CLI mail the same way.
 */
export function createControlHandler(
  config: Config,
  // One request at a time per instance, like the api function.
  sql: Sql = createControlSql(config, { max: config.RETAINER_DB_POOL_MAX }),
  authSql: Sql = createControlSql(config, { max: config.RETAINER_DB_POOL_MAX }),
  openPurgeSql: () => Sql = () => createControlSql(config, { max: 1, keepConnections: true }),
  restricted = false,
) {
  setLogLevel(config.LOG_LEVEL);
  const app = createAccountsServer({
    config,
    hostedOnboarding: true,
    platformAdmin: true,
    restricted,
    sql,
    authSql,
    // API Gateway's or, behind CloudFront, CloudFront's view of the caller;
    // a header the client sent is ignored (edge.ts).
    clientIp: (c) => clientIpOf((c.env as { event?: unknown }).event, config.RETAINER_EDGE_SECRET),
  });
  const http = requireEdge(config.RETAINER_EDGE_SECRET, handle(app as unknown as Hono));
  let cliReady: Promise<void> | undefined;
  function control(event: MailEvent, context?: LambdaContext): Promise<number>;
  function control(event: PurgeEvent, context?: LambdaContext): Promise<PurgeReport>;
  function control(event: LambdaEvent, context: LambdaContext): ReturnType<typeof http>;
  function control(event: LambdaEvent | PurgeEvent | MailEvent, context?: LambdaContext) {
    if (isMailEvent(event)) {
      if (restricted) throw new Error('Mail delivery requires the writer function.');
      if (!mailConfigured(config)) return Promise.resolve(0);
      const connection = openPurgeSql();
      // Reserve enough time for the final SMTP handshake and delivery acknowledgement.
      const budget = Math.min(20_000, (context?.getRemainingTimeInMillis() ?? 65_000) - 45_000);
      return withPassLock(connection, () =>
        deliverMailBySmtp(connection, config, Date.now() + budget),
      ).finally(() => connection.end());
    }
    if (isPurgeEvent(event)) {
      if (restricted) throw new Error('Purge requires the writer function.');
      return purge(openPurgeSql());
    }
    if (restricted) return http(event, context as LambdaContext);
    cliReady ??= app.initializeCli().catch((error) => {
      cliReady = undefined;
      throw error;
    });
    return cliReady.then(() => http(event, context as LambdaContext));
  }
  return control;
}

async function purge(sql: Sql): Promise<PurgeReport> {
  const report = await withPassLock(sql, async () => {
    // Independent of each other: one failing does not skip the other.
    const [workspaces, connections] = [
      await purgeDeletedWorkspaces(sql).catch((error: unknown) => error as Error),
      await removeEndedConnections(sql).catch((error: unknown) => error as Error),
    ];
    if (workspaces instanceof Error) throw workspaces;
    if (connections instanceof Error) throw connections;
    return workspaces;
  }).finally(() => sql.end());
  // Fail the run so the function's error metric sees it; the rest were removed.
  if (report.failed > 0) {
    throw new Error(
      `Removing ${report.failed} deleted workspace(s) failed; ${report.purged} were removed.`,
    );
  }
  return report;
}

let cached: ReturnType<typeof createControlHandler> | undefined;
const warmHandler = () => (cached ??= createControlHandler(loadConfig()));

/** The Lambda entry point (`dist/lambda/control.handler`). */
export const handler = (event: LambdaEvent | PurgeEvent | MailEvent, context: LambdaContext) => {
  if (isMailEvent(event)) return withWriterInvocation(context, () => warmHandler()(event, context));
  if (isPurgeEvent(event)) return withWriterInvocation(context, () => warmHandler()(event));
  return withHttpWriter(event, context, () => warmHandler()(event, context));
};
