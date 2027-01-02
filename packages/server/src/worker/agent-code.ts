import { setTimeout as delay } from 'node:timers/promises';
import type { ExecutionResult } from '@retainer/extension';
import {
  type AgentCheckInvocation,
  type AgentCheckResult,
  type AgentDefinition,
  type AgentFunctionInvocation,
  agentCheckResultSchema,
  JOB_CHECK_SECONDS,
} from '@retainer/shared';
import { z } from 'zod';
import type { FunctionQueue, PickedUp } from '../agents/functions.js';
import type { AgentChecks, ClaimedCheck } from '../agents/versions.js';
import { AppError } from '../errors.js';
import type { RunTokens } from '../extension-runtime/tokens.js';
import type { JobLease } from '../job-runtime/types.js';
import type { Executable } from './extensions.js';

/** What the code came to. Anything else the runner answers is about the sandbox. */
const outputSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.json() }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);

export type CodeRunner = {
  executable: Executable;
  apiOrigin: string;
  invoke(
    executable: Executable,
    invocation: AgentCheckInvocation | AgentFunctionInvocation,
    signal: AbortSignal,
  ): Promise<ExecutionResult>;
};

type Options = {
  /** Workspaces with due work, after the given one. */
  discover(limit: number, after: string | null): Promise<string[]>;
  functions: Pick<FunctionQueue, 'take' | 'finish'>;
  checks: Pick<AgentChecks, 'claim' | 'finish' | 'unavailable' | 'recompiled'>;
  tokens: Pick<RunTokens, 'issueFunction'>;
  /** Ends the run whose sandbox failed, so its next attempt carries the call on. */
  fail(lease: JobLease, code: string, message: string): Promise<unknown>;
  /** The types and the `ctx` names of an agent's code, from what its definition lists now. */
  surface: {
    types(workspaceId: string, definition: AgentDefinition): Promise<string>;
    names(definition: AgentDefinition): string[];
  };
  /** Absent where this installation has no sandbox: then every check says so. */
  runner?: CodeRunner | undefined;
  /** Makes the model requests of a call beside its sandbox. */
  model: (
    run: { lease: JobLease; attempt: number; effectsUntil: Date },
    signal: AbortSignal,
  ) => Promise<void>;
  concurrency: number;
  onError(error: unknown): void;
};

/**
 * The sandbox ends itself at its deadline. Giving up at that same moment would lose its answer,
 * and on hosted leave open that it still writes, which holds back a deploy with a migration.
 */
const SANDBOX_GRACE_MS = 5000;

/** Another worker or the assignment itself is past this: nothing is left to save. */
const over = (error: unknown) =>
  error instanceof AppError && ['stale_lease', 'stale_dispatch'].includes(error.code);

/** Checks the code of saved versions and runs their functions (agents-rebuild-step-2 §11). */
export class AgentCodeWorker {
  private after: string | null = null;
  private readonly active = new Set<Promise<void>>();

  constructor(private readonly options: Options) {}

  private async compile(
    code: string,
    types: string,
    signal: AbortSignal,
  ): Promise<AgentCheckResult | undefined> {
    const { runner } = this.options;
    if (!runner) return;
    const duration = JOB_CHECK_SECONDS * 1000;
    const result = await runner.invoke(
      runner.executable,
      {
        kind: 'agent_check',
        protocolVersion: 1,
        releaseDigest: runner.executable.releaseDigest,
        apiOrigin: new URL(runner.apiOrigin).origin,
        deadline: new Date(Date.now() + duration).toISOString(),
        code,
        types,
      },
      AbortSignal.any([signal, AbortSignal.timeout(duration)]),
    );
    return result.status === 'succeeded' ? agentCheckResultSchema.parse(result.output) : undefined;
  }

  /** Checks one saved version. False when none is waiting. */
  async check(workspaceId: string, signal: AbortSignal, versionId?: string) {
    const claimed = await this.options.checks.claim(workspaceId, versionId);
    if (!claimed) return false;
    await this.checkClaimed(claimed, signal);
    return true;
  }

  private async checkClaimed(claimed: ClaimedCheck, signal: AbortSignal) {
    const { checks, runner } = this.options;
    if (!runner)
      return checks.unavailable(
        claimed,
        'This installation cannot run code: it has no sandbox. Set up the extension launcher and the job runner (docs/self-hosting.md), then save the version again.',
        true,
      );
    try {
      const types = await this.options.surface.types(claimed.workspaceId, claimed.definition);
      const result = await this.compile(claimed.code, types, signal);
      if (result) {
        await checks.finish(claimed, result);
        return;
      }
    } catch (error) {
      if (signal.aborted) return;
      this.options.onError(error);
    }
    if (!signal.aborted)
      await checks.unavailable(
        claimed,
        'The sandbox could not finish the check. Save the version again to retry.',
      );
  }

  /** Runs one waiting call to its end. False when none is waiting. */
  async runFunction(workspaceId: string, signal: AbortSignal, actionId?: string) {
    const taken = await this.options.functions.take(workspaceId, actionId);
    if (!taken) return false;
    await this.execute(taken, signal);
    return true;
  }

  private async execute(taken: PickedUp, stop: AbortSignal) {
    const { functions, runner, tokens } = this.options;
    const { call, request } = taken;
    const { actionId: _action, nonce: _nonce, ...lease } = call;
    const role = request.operation.role ?? 'tool';
    const finish = (output: Parameters<FunctionQueue['finish']>[1]) =>
      functions.finish(call, output).catch((error) => {
        if (!over(error)) throw error;
      });
    /** The sandbox gave out, which says nothing about the code. */
    const gaveOut = async (code: string) => {
      // The run goes on without its context, and says so.
      if (role === 'context')
        return finish({ ok: false, code, message: 'The sandbox could not run it.' });
      await this.options
        .fail(lease, code, 'The sandbox could not run the function.')
        .catch((error) => {
          if (!over(error)) throw error;
        });
    };
    const remaining = taken.effectsUntil.getTime() - Date.now();
    if (remaining < 1) return;
    if (!runner) return gaveOut('sandbox_unavailable');
    const done = new AbortController();
    const signal = AbortSignal.any([
      stop,
      done.signal,
      AbortSignal.timeout(remaining + SANDBOX_GRACE_MS),
    ]);
    let model: Promise<void> | undefined;
    let returned = false;
    try {
      const { surface } = this.options;
      let { artifact } = taken;
      if (!artifact) {
        // A release changed the runner's protocol: the live code is compiled again.
        const result = await this.compile(
          taken.code,
          await surface.types(call.workspaceId, taken.definition),
          signal,
        );
        if (!result) return await gaveOut('sandbox_unavailable');
        if (!result.artifact || !result.manifest || result.problems.length)
          return await finish({
            ok: false,
            code: 'code_outdated',
            message: `This agent’s code no longer compiles on this release: ${result.problems[0]?.message ?? 'it exports nothing'}. Save a new version.`,
          });
        artifact = result.artifact;
        await this.options.checks.recompiled(call.workspaceId, taken.versionId, {
          artifact,
          manifest: result.manifest,
        });
      }
      const invocation: AgentFunctionInvocation = {
        kind: 'agent_function',
        protocolVersion: 1,
        releaseDigest: runner.executable.releaseDigest,
        apiOrigin: new URL(runner.apiOrigin).origin,
        deadline: taken.effectsUntil.toISOString(),
        runId: call.runId,
        actionId: call.actionId,
        token: await tokens.issueFunction(call, taken.effectsUntil),
        artifact,
        call: { kind: role, name: request.operation.operation, input: request.input },
        inputs: request.inputs,
        tools: surface.names(taken.definition),
      };
      model = this.options
        .model({ lease, attempt: taken.attempt, effectsUntil: taken.effectsUntil }, signal)
        .catch(async (error) => {
          if (signal.aborted || returned) return;
          // Nobody answers the model steps of this call any more, so it does not wait for them.
          if (!over(error)) {
            this.options.onError(error);
            await gaveOut('model_worker_failed').catch(this.options.onError);
          }
          // The sandbox sees that its call is over, and ends itself.
        });
      const result = await runner.invoke(runner.executable, invocation, signal);
      returned = true;
      if (result.status === 'succeeded') return await finish(outputSchema.parse(result.output));
      if (result.code === 'function_fenced') return;
      // The function has its own deadline. Only a still-live run can accept
      // this result. A fenced attempt leaves the call to its replacement.
      if (result.code === 'execution_timeout')
        return await finish({
          ok: false,
          code: 'function_timeout',
          message:
            'This function used its five minutes. Check the saved steps before deciding what to do next.',
        });
      const code = result.code ?? 'sandbox_unavailable';
      // The lease of a phone call cannot be failed, so nothing else would say why its tool hangs.
      this.options.onError(new Error(`The sandbox did not run a function: ${code}`));
      await gaveOut(code);
    } catch (error) {
      if (stop.aborted || signal.aborted || over(error)) return;
      this.options.onError(error);
      await gaveOut('sandbox_unavailable');
    } finally {
      done.abort();
      await model;
    }
  }

  /** Starts what waits in every workspace that has something, up to the limit. */
  async pass(signal: AbortSignal) {
    if (this.active.size >= this.options.concurrency) return 0;
    const workspaces = await this.options.discover(50, this.after);
    this.after = workspaces.at(-1) ?? null;
    let started = 0;
    const begin = (work: Promise<unknown>) => {
      started++;
      const tracked: Promise<void> = work
        .then(() => {})
        .catch(this.options.onError)
        .finally(() => this.active.delete(tracked));
      this.active.add(tracked);
    };
    for (const workspaceId of workspaces) {
      if (signal.aborted) break;
      try {
        while (this.active.size < this.options.concurrency) {
          const taken = await this.options.functions.take(workspaceId);
          if (!taken) break;
          begin(this.execute(taken, signal));
        }
        if (this.active.size < this.options.concurrency) {
          const claimed = await this.options.checks.claim(workspaceId);
          if (claimed) begin(this.checkClaimed(claimed, signal));
        }
      } catch (error) {
        this.options.onError(error);
      }
    }
    return started;
  }

  /** Waits for everything that was started. */
  async settled() {
    while (this.active.size) await Promise.allSettled(this.active);
  }

  async run({ signal, idleMs = 500 }: { signal: AbortSignal; idleMs?: number }) {
    while (!signal.aborted) {
      const started = await this.pass(signal).catch((error: unknown) => {
        this.options.onError(error);
        return 0;
      });
      if (!started) await delay(idleMs, undefined, { signal }).catch(() => {});
    }
    await this.settled();
  }
}
