import { AGENT_RUNNER_FUNCTION_ID, AGENT_RUNNER_REGISTRATION_ID } from '@retainer/shared';
import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import { MODEL_PROXY_PATH } from '../extension-runtime/tokens.js';
import { type Executable, ExecutionRegistry } from '../worker/extensions.js';
import { LambdaDriver } from '../worker/lambda-driver.js';
import { LauncherDriver } from '../worker/launch-driver.js';

/** The sandbox that compiles and runs the code of Jobs and of agents. */

export function jobExecutable(config: Config) {
  if (!config.RETAINER_EXTENSION_EXECUTABLES) return undefined;
  const entries: unknown = JSON.parse(config.RETAINER_EXTENSION_EXECUTABLES);
  if (!Array.isArray(entries)) throw new Error('invalid executable registry');
  const executable = new ExecutionRegistry(entries as Executable[]).find(
    AGENT_RUNNER_REGISTRATION_ID,
  );
  if (executable && executable.functionId !== AGENT_RUNNER_FUNCTION_ID)
    throw new Error('job runner has an invalid function ID');
  return executable;
}

/** Whether this process is set up to reach the sandbox. */
export const reachesRunner = (config: Config) =>
  config.RETAINER_EXTENSION_DRIVER === 'lambda'
    ? !!config.RETAINER_EXTENSION_LAMBDA_PREFIX
    : !!(config.RETAINER_EXTENSION_LAUNCHER_ORIGIN && config.RETAINER_LAUNCHER_TOKEN);

/** How this installation reaches the sandbox. */
export function jobRunnerDriver(config: Config, sql: Sql) {
  if (config.RETAINER_EXTENSION_DRIVER === 'lambda')
    return new LambdaDriver(config.RETAINER_EXTENSION_LAMBDA_PREFIX, undefined, sql);
  if (!config.RETAINER_EXTENSION_LAUNCHER_ORIGIN || !config.RETAINER_LAUNCHER_TOKEN)
    throw new Error('job runner needs the closed launcher');
  return new LauncherDriver(
    config.RETAINER_EXTENSION_LAUNCHER_ORIGIN,
    config.RETAINER_LAUNCHER_TOKEN,
  );
}

/** Where the code reaches the server. */
export const runnerApiOrigin = (config: Config) =>
  config.RETAINER_EXTENSION_API_ORIGIN ?? config.RETAINER_PUBLIC_ORIGIN;

/** The model proxy, if this installation has one. */
export function runnerModelOrigin(config: Config) {
  const apiOrigin = runnerApiOrigin(config);
  if (config.RETAINER_MODEL_ORIGIN) return new URL(config.RETAINER_MODEL_ORIGIN);
  return config.RETAINER_EXTENSION_DRIVER === 'launcher' && apiOrigin
    ? new URL(MODEL_PROXY_PATH, apiOrigin)
    : undefined;
}
