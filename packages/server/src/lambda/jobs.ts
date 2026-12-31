import { JOB_RUNTIME_LIMITS } from '@retainer/shared';
import { type Config, loadConfig } from '../config.js';
import { createRuntimeSql } from '../db/client.js';
import { jobDiscoverySql } from '../extension-control/agents.js';
import { runTokensFrom } from '../extension-control/configuration.js';
import { createJobExecutor } from '../extension-control/job-execution.js';
import { withPassLock } from './deploy-lock.js';
import { withWriterInvocation } from './writer-admission.js';

type LambdaDeadline = { getRemainingTimeInMillis(): number };
const REPORT_AND_DRAIN_MS = 30_000;
const TEARDOWN_MS = 5_000;

/** Hosted job coordination gets its own claim window. Extension tool workers remain independent. */
export async function createJobsHandler(config: Config) {
  const sql = createRuntimeSql(config, { max: 4, statementTimeoutMs: 10_000 });
  const discovery = jobDiscoverySql(config);
  const lock = createRuntimeSql(config, { max: 1, keepConnections: true });
  let executor: ReturnType<typeof createJobExecutor>;
  try {
    const tokens = await runTokensFrom(config, true);
    if (!tokens) throw new Error('job signing credentials are not configured');
    executor = createJobExecutor(config, sql, discovery, tokens);
  } catch (error) {
    await Promise.all([sql.end(), discovery.end(), lock.end()]);
    throw error;
  }
  return async (context: LambdaDeadline) => {
    const remaining = context.getRemainingTimeInMillis();
    const claimUntil =
      Date.now() + remaining - JOB_RUNTIME_LIMITS.maxRunSeconds * 1000 - REPORT_AND_DRAIN_MS;
    if (claimUntil <= Date.now()) return { claimed: 0 };
    await lock`select set_config('lock_timeout', ${`${Math.max(1, claimUntil - Date.now())}ms`}, false)`;
    return withPassLock(lock, () =>
      executor.run({
        signal: AbortSignal.timeout(Math.max(1, context.getRemainingTimeInMillis() - TEARDOWN_MS)),
        claimUntil,
        idleTimeoutMs: 15_000,
      }),
    );
  };
}

let cached: ReturnType<typeof createJobsHandler> | undefined;

export async function handler(event: unknown, context: LambdaDeadline) {
  if (
    !event ||
    typeof event !== 'object' ||
    (event as { task?: unknown }).task !== 'execute-job-plans'
  )
    throw new Error('invalid jobs executor event');
  return withWriterInvocation(context, async () => {
    cached ??= createJobsHandler(loadConfig()).catch((error) => {
      cached = undefined;
      throw error;
    });
    return (await cached)(context);
  });
}
