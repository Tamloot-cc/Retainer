import { createHash } from 'node:crypto';
import {
  JOB_CHECK_SECONDS,
  JOB_RUNNER_FUNCTION_ID,
  JOB_RUNNER_REGISTRATION_ID,
  jobCheckResultSchema,
  jobRunnerArtifactSchema,
} from '@retainer/shared';
import { agentTaskDriver } from '../agent-sessions/dispatch.js';
import { type Config, EXECUTOR_ROLE, ownerDatabaseUrl } from '../config.js';
import { createSql, type Sql } from '../db/client.js';
import { AppError } from '../errors.js';
import { MODEL_PROXY_PATH, type RunTokens } from '../extension-runtime/tokens.js';
import { parseExtensionCatalog } from '../extensions/catalog.js';
import { discoverJobWorkspaces, JobEngine } from '../job-runtime/engine.js';
import { jobAgentWorker } from '../jobs/agent-bridge.js';
import { jobSdkDescription } from '../jobs/check.js';
import { jobModelWorker } from '../jobs/model-actions.js';
import { processJobPreview } from '../jobs/previews.js';
import { Jobs } from '../jobs/service.js';
import { JobSources } from '../jobs/sources.js';
import { log } from '../log.js';
import { type Executable, ExecutionRegistry } from '../worker/extensions.js';
import { JobExecutor } from '../worker/jobs.js';
import { LambdaDriver } from '../worker/lambda-driver.js';
import { LauncherDriver } from '../worker/launch-driver.js';
import { jobRuntimeFrom } from './job-runtime.js';

const MAX_VALIDATION_ATTEMPTS = 3;

export function jobExecutable(config: Config) {
  if (!config.RETAINER_EXTENSION_EXECUTABLES) return undefined;
  const entries: unknown = JSON.parse(config.RETAINER_EXTENSION_EXECUTABLES);
  if (!Array.isArray(entries)) throw new Error('invalid executable registry');
  const executable = new ExecutionRegistry(entries as Executable[]).find(
    JOB_RUNNER_REGISTRATION_ID,
  );
  if (executable && executable.functionId !== JOB_RUNNER_FUNCTION_ID)
    throw new Error('job runner has an invalid function ID');
  return executable;
}

export function jobDiscoverySql(config: Config) {
  return config.RETAINER_EXECUTOR_DATABASE_URL
    ? createSql(config.RETAINER_EXECUTOR_DATABASE_URL, { max: 1, statementTimeoutMs: 5_000 })
    : createSql(ownerDatabaseUrl(config), {
        role: EXECUTOR_ROLE,
        max: 1,
        statementTimeoutMs: 5_000,
      });
}

export function createJobExecutor(config: Config, sql: Sql, discovery: Sql, tokens: RunTokens) {
  const executable = jobExecutable(config);
  if (!executable) throw new Error('job runner is not registered');
  const secret = config.RETAINER_JOB_ENDING_SECRET;
  const apiOrigin = config.RETAINER_EXTENSION_API_ORIGIN ?? config.RETAINER_PUBLIC_ORIGIN;
  if (!secret || !apiOrigin || !config.RETAINER_EXTENSION_RUN_PRIVATE_KEY)
    throw new Error('job execution configuration is incomplete');
  const engine = new JobEngine(sql, secret);
  const sources = new JobSources(sql);
  const plans = new Jobs(sql);
  const catalog = parseExtensionCatalog(config.RETAINER_EXTENSION_CATALOG).runtime;
  const modelOrigin = config.RETAINER_MODEL_ORIGIN
    ? new URL(config.RETAINER_MODEL_ORIGIN)
    : config.RETAINER_EXTENSION_DRIVER === 'launcher'
      ? new URL(MODEL_PROXY_PATH, apiOrigin)
      : undefined;
  const agentDriver = agentTaskDriver(config);
  const runtime = agentDriver && jobRuntimeFrom(config, sql, catalog);
  const actionWorkers = [
    ...(modelOrigin
      ? [
          jobModelWorker({
            sql,
            tokens,
            origin: modelOrigin,
            model: config.RETAINER_ROUTINE_MODEL,
            dailyLimit: config.RETAINER_ROUTINE_MODEL_CALLS_PER_DAY,
          }),
        ]
      : []),
    ...(agentDriver && runtime
      ? [jobAgentWorker({ sql, driver: agentDriver, context: (lease) => runtime.context(lease) })]
      : []),
  ];
  const driver = (() => {
    if (config.RETAINER_EXTENSION_DRIVER === 'lambda')
      return new LambdaDriver(config.RETAINER_EXTENSION_LAMBDA_PREFIX, undefined, sql);
    if (!config.RETAINER_EXTENSION_LAUNCHER_ORIGIN || !config.RETAINER_LAUNCHER_TOKEN)
      throw new Error('job runner needs the closed launcher');
    return new LauncherDriver(
      config.RETAINER_EXTENSION_LAUNCHER_ORIGIN,
      config.RETAINER_LAUNCHER_TOKEN,
    );
  })();

  const validate = async (workspaceId: string, signal: AbortSignal) => {
    const version = await plans.claimValidation(workspaceId);
    if (!version) return false;
    const { attempt } = version.validation;
    const identity = { sourceDigest: version.source_digest, sdkVersion: version.sdk_version };
    let result: Parameters<Jobs['recordValidation']>[3] | undefined;
    if (attempt <= MAX_VALIDATION_ATTEMPTS) {
      try {
        const description = await jobSdkDescription(sql, workspaceId, version, catalog, {
          model: !!modelOrigin,
          agent: !!runtime,
        });
        const duration = JOB_CHECK_SECONDS * 1000;
        const response = await driver.invoke(
          executable,
          {
            kind: 'job_check',
            protocolVersion: 1,
            releaseDigest: executable.releaseDigest,
            apiOrigin: new URL(apiOrigin).origin,
            deadline: new Date(Date.now() + duration).toISOString(),
            source: version.source,
            description,
          },
          AbortSignal.any([signal, AbortSignal.timeout(duration)]),
        );
        if (response.status === 'succeeded') {
          const checked = jobCheckResultSchema.parse(response.output);
          if (checked.artifact && !checked.problems.length)
            result = { status: 'valid', ...identity, artifact: checked.artifact };
          else if (checked.problems.length)
            result = { status: 'invalid', ...identity, problems: checked.problems };
        }
      } catch (error) {
        if (error instanceof AppError && error.status === 422)
          result = {
            status: 'invalid',
            ...identity,
            problems: [{ part: 'manifest', code: error.code, message: error.message }],
          };
        else if (!signal.aborted) log.warn('Job plan check failed');
      }
    }
    if (!result && !signal.aborted && attempt >= MAX_VALIDATION_ATTEMPTS) {
      result = {
        status: 'invalid',
        ...identity,
        problems: [
          {
            part: 'source',
            code: 'check_unavailable',
            message:
              'The sandbox could not complete the plan check. Draft a new version to try again.',
          },
        ],
      };
    }
    if (result) {
      try {
        await plans.recordValidation(workspaceId, version.plan_id, version.id, result, attempt);
      } catch (error) {
        if (!(error instanceof AppError && error.code === 'stale_version')) throw error;
      }
    }
    return true;
  };
  const preview = (workspaceId: string, signal: AbortSignal) =>
    processJobPreview(sql, workspaceId, async ({ version, preview }) => {
      const failure = (code: string) => ({
        evidence: { status: 'failed' as const, code, operations: [] },
      });
      try {
        const description = await jobSdkDescription(sql, workspaceId, version, catalog, {
          model: !!modelOrigin,
          agent: !!runtime,
        });
        const duration = JOB_CHECK_SECONDS * 1000;
        const result = await driver.invoke(
          executable,
          {
            kind: 'job_check',
            protocolVersion: 1,
            releaseDigest: executable.releaseDigest,
            apiOrigin: new URL(apiOrigin).origin,
            deadline: new Date(Date.now() + duration).toISOString(),
            source: version.source,
            description,
            preview,
          },
          AbortSignal.any([signal, AbortSignal.timeout(duration)]),
        );
        if (result.status !== 'succeeded') return failure('preview_runner_failed');
        const checked = jobCheckResultSchema.parse(result.output);
        if (checked.problems.length)
          return {
            ...failure('preview_invalid_plan'),
            problems: checked.problems
              .slice(0, 40)
              .map((problem) => problem.message.slice(0, 1024)),
          };
        if (!checked.preview) return failure('preview_runner_unavailable');
        return { evidence: checked.preview };
      } catch (error) {
        if (error instanceof AppError && error.status === 422)
          return { ...failure(error.code), problems: [error.message.slice(0, 1024)] };
        if (signal.aborted) throw error;
        return failure('preview_runner_unavailable');
      }
    });
  return new JobExecutor({
    discover: (limit, after) => discoverJobWorkspaces(discovery, limit, after),
    validate,
    preview,
    claim: async (workspaceId) => {
      await sources.process(workspaceId, 10);
      await engine.tick(workspaceId, 10);
      const claimed = await engine.claim(workspaceId);
      if (!claimed) return null;
      const { lease, run, version } = claimed;
      const validation = version.validation;
      const artifact = jobRunnerArtifactSchema.safeParse(
        validation.status === 'valid' ? validation.artifact : null,
      );
      if (
        validation.status !== 'valid' ||
        !artifact.success ||
        !run.effects_until ||
        artifact.data.sourceDigest !== version.source_digest ||
        artifact.data.sourceDigest !== createHash('sha256').update(version.source).digest('hex') ||
        artifact.data.sdkVersion.toString() !== version.sdk_version
      ) {
        await engine.fail(lease, 'invalid_job_artifact');
        return null;
      }
      return {
        lease,
        attempt: run.attempt,
        effectsUntil: run.effects_until,
        artifact: artifact.data,
      };
    },
    settle: (lease, report) => engine.settle(lease, report),
    fail: (lease, code) => engine.fail(lease, code),
    concurrency: Math.min(4, config.RETAINER_EXECUTOR_CONCURRENCY),
    tokens,
    runActions: async (claim, signal) => {
      const workers = new AbortController();
      const workerSignal = AbortSignal.any([signal, workers.signal]);
      const results = await Promise.allSettled(
        actionWorkers.map(async (worker) => {
          try {
            await worker(claim, workerSignal);
          } catch (error) {
            workers.abort();
            throw error;
          }
        }),
      );
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
    executable,
    driver,
    apiOrigin,
    onError: () => log.warn('Job execution pass failed'),
  });
}
