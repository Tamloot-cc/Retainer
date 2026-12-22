import { setTimeout as delay } from 'node:timers/promises';
import { type ExecutionResult, executionResultSchema } from '@retainer/extension';
import {
  type JobInvocation,
  type JobReport,
  type JobRunnerArtifact,
  jobReportSchema,
} from '@retainer/shared';
import { z } from 'zod';
import { AppError } from '../errors.js';
import type { JobTokenLease, RunTokens } from '../extension-runtime/tokens.js';
import type { Executable } from './extensions.js';

export type JobExecution = {
  lease: JobTokenLease;
  attempt: number;
  effectsUntil: Date;
  artifact: JobRunnerArtifact;
};

type Options = {
  discover: (limit: number, after: string | null) => Promise<string[]>;
  claim: (workspaceId: string, signal: AbortSignal) => Promise<JobExecution | null>;
  validate?: (workspaceId: string, signal: AbortSignal) => Promise<boolean>;
  preview?: (workspaceId: string, signal: AbortSignal) => Promise<boolean>;
  /** Takes a prepared automation live once its checks are done (agent-trust spec 7). */
  advance?: (workspaceId: string, signal: AbortSignal) => Promise<boolean>;
  /** Where `advance` has work, so an idle worker does not repeat the wider query. */
  discoverAdvance?: Options['discover'];
  settle: (lease: JobTokenLease, report: JobReport) => Promise<unknown>;
  fail: (lease: JobTokenLease, code: string, message?: string) => Promise<unknown>;
  tokens: Pick<RunTokens, 'issueJob'>;
  runActions?: (claim: JobExecution, signal: AbortSignal) => Promise<void>;
  driver: {
    invoke(
      executable: Executable,
      invocation: JobInvocation,
      signal: AbortSignal,
    ): Promise<ExecutionResult>;
  };
  executable: Executable;
  apiOrigin: string;
  concurrency: number;
  onError: (error: unknown) => void;
};

const outputSchema = z.strictObject({ report: jobReportSchema, logs: z.array(z.string()) });
const alreadyFenced = (error: unknown) => error instanceof AppError && error.code === 'stale_lease';
const checks = ['validate', 'preview', 'advance'] as const;
type Check = (typeof checks)[number];

/** Claims durable work and drives sandboxes outside any database transaction. */
export class JobExecutor {
  private after: string | null = null;
  private readonly checkAfter: Record<Check, string | null> = {
    validate: null,
    preview: null,
    advance: null,
  };

  constructor(private readonly options: Options) {}

  async execute(claim: JobExecution, stop: AbortSignal) {
    if (stop.aborted) return;
    const { lease, effectsUntil } = claim;
    const remaining = effectsUntil.getTime() - Date.now();
    let result: ExecutionResult;
    if (remaining < 1) result = { status: 'failed', code: 'execution_timeout' };
    else {
      const actions = new AbortController();
      const signal = AbortSignal.any([stop, AbortSignal.timeout(remaining), actions.signal]);
      const pending = this.options.runActions?.(claim, signal).catch((error) => {
        if (!signal.aborted) this.options.onError(error);
        actions.abort();
      });
      try {
        const runToken = await this.options.tokens.issueJob(lease, effectsUntil);
        signal.throwIfAborted();
        const invocation: JobInvocation = {
          kind: 'job_plan',
          protocolVersion: 1,
          releaseDigest: this.options.executable.releaseDigest,
          jobId: lease.jobId,
          runId: lease.runId,
          attempt: claim.attempt,
          deadline: effectsUntil.toISOString(),
          apiOrigin: new URL(this.options.apiOrigin).origin,
          runToken,
          artifact: claim.artifact,
        };
        result = executionResultSchema.parse(
          await this.options.driver.invoke(this.options.executable, invocation, signal),
        );
      } catch (error) {
        if (!signal.aborted) this.options.onError(error);
        result = {
          status: 'failed',
          code: signal.aborted ? 'execution_timeout' : 'execution_unavailable',
        };
      } finally {
        actions.abort();
        await pending;
      }
    }
    // Container shutdown leaves the current attempt for lease recovery.
    if (stop.aborted) return;
    try {
      const output =
        result.status === 'succeeded' ? outputSchema.safeParse(result.output) : undefined;
      if (output?.success) await this.options.settle(lease, output.data.report);
      else await this.options.fail(lease, result.code ?? 'invalid_job_report', result.message);
    } catch (error) {
      if (!alreadyFenced(error)) throw error;
    }
  }

  /**
   * A finished run frees its slot while the others keep running. Hosted
   * callers stop claiming early enough to settle their full last run.
   */
  async run({
    signal,
    claimUntil = Number.POSITIVE_INFINITY,
    idleMs = 1_000,
    idleTimeoutMs = Number.POSITIVE_INFINITY,
  }: {
    signal: AbortSignal;
    claimUntil?: number;
    idleMs?: number;
    idleTimeoutMs?: number;
  }) {
    const active = new Set<Promise<void>>();
    const canClaim = () => !signal.aborted && Date.now() < claimUntil;
    const activeChecks = new Map<Check, Promise<void>>();
    let lastWorkAt = Date.now();
    let claimed = 0;
    const runCheck = async (name: Check, check: NonNullable<Options[Check]>) => {
      const { discover, discoverAdvance = discover } = this.options;
      const workspaces = await (name === 'advance' ? discoverAdvance : discover)(
        this.options.concurrency * 4,
        this.checkAfter[name],
      );
      for (const workspace of workspaces) {
        if (!canClaim()) return;
        this.checkAfter[name] = workspace;
        if (await check(workspace, signal)) {
          lastWorkAt = Date.now();
          return;
        }
      }
    };
    try {
      while (canClaim()) {
        if (!active.size && !activeChecks.size && Date.now() - lastWorkAt >= idleTimeoutMs) break;
        for (const name of checks) {
          const check = this.options[name];
          if (!check || activeChecks.has(name)) continue;
          const pending = runCheck(name, check)
            .catch(this.options.onError)
            .finally(() => activeChecks.delete(name));
          activeChecks.set(name, pending);
        }
        if (active.size < this.options.concurrency) {
          const workspaces: string[] = await this.options
            .discover(this.options.concurrency * 4, this.after)
            .catch((error) => {
              this.options.onError(error);
              return [];
            });
          for (const workspaceId of workspaces) {
            if (!canClaim() || active.size >= this.options.concurrency) break;
            this.after = workspaceId;
            const run = await this.options.claim(workspaceId, signal).catch((error) => {
              this.options.onError(error);
              return null;
            });
            if (!run) continue;
            claimed++;
            const work = this.execute(run, signal)
              .catch(this.options.onError)
              .finally(() => {
                active.delete(work);
                lastWorkAt = Date.now();
              });
            active.add(work);
          }
        }
        const sleep = delay(idleMs, undefined, { signal }).catch((error) => {
          if (!signal.aborted) throw error;
        });
        await Promise.race([...active, sleep]);
      }
    } finally {
      await Promise.allSettled([...active, ...activeChecks.values()]);
    }
    return { claimed };
  }
}
