import {
  decodeInvocation,
  type ExecutionResult,
  executionResultSchema,
  type Invocation,
} from '@retainer/extension';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { extensionAiConsent } from '../db/extension-ai.js';
import { inWorkspace, lockSchemaShared } from '../db/tx.js';
import { AppError } from '../errors.js';
import { presentBindingPlan, type StoredBindingPlan } from '../extension-runtime/bindings.js';
import { cleanGmailAuthorizations } from '../extension-runtime/gmail-cleanup.js';
import { type ClaimedJob, ExtensionQueue } from '../extension-runtime/queue.js';
import { MODEL_PROXY_PATH, type RunTokens } from '../extension-runtime/tokens.js';
import type { ExtensionCatalog } from '../extensions/catalog.js';
import type { Extensions } from '../extensions/service.js';
import { loadSchemaState } from '../schema/load.js';

const executableSchema = z.strictObject({
  registrationId: z.uuid(),
  releaseDigest: z.string().regex(/^[a-f0-9]{64}$/),
  functionId: z.uuid(),
  handlerDigest: z.string().regex(/^[a-f0-9]{64}$/),
  packageDigest: z.string().regex(/^[a-f0-9]{64}$/),
  runtimeVersion: z.literal('node24'),
  driverTarget: z.string().regex(/^[a-zA-Z0-9_:/@.-]{1,500}$/),
});
export type Executable = z.infer<typeof executableSchema>;
export type ExecutionDriver = {
  /** Must invoke an isolated execution; target is from the release registry, never invocation JSON. */
  invoke: (
    executable: Executable,
    invocation: Invocation,
    signal: AbortSignal,
  ) => Promise<ExecutionResult>;
};
export class ExecutionRegistry {
  private readonly entries = new Map<string, Executable>();
  constructor(entries: readonly Executable[]) {
    for (const entry of entries) {
      const value = executableSchema.parse(entry),
        key = `${value.registrationId}:${value.releaseDigest}:${value.functionId}`;
      if (this.entries.has(key)) throw new Error('duplicate executable registration');
      this.entries.set(key, structuredClone(value));
    }
  }
  lookup(registrationId: string, releaseDigest: string, functionId: string) {
    const value = this.entries.get(`${registrationId}:${releaseDigest}:${functionId}`);
    if (!value)
      throw new AppError(
        409,
        'incompatible_runtime',
        'no immutable executable is deployed for this release',
      );
    return structuredClone(value);
  }
  /** The one entry a first-party registration has, such as the routine runner. */
  find(registrationId: string) {
    const value = [...this.entries.values()].find(
      (entry) => entry.registrationId === registrationId,
    );
    return value ? structuredClone(value) : undefined;
  }
  get(job: ClaimedJob) {
    return this.lookup(job.registrationId, job.releaseDigest, job.functionId);
  }
}

/** Matches retainer_extension_slot_available's per-workspace limit. */
const WORKSPACE_RUN_CAP = 4,
  DISCOVERY_WINDOW = 100;

/** Trusted coordinator only. It holds no DB transaction while an execution is running. */
export class ExtensionExecutor {
  readonly queue: ExtensionQueue;
  private readonly active = new Map<AbortController, () => void>();
  private stopped = false;
  private draining = false;
  /** When this executor last checked automatic upgrades; the first pass always checks. */
  private upgradedAt = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly options: {
      sql: Sql;
      discoverySql: Sql;
      catalog: ExtensionCatalog;
      registry: ExecutionRegistry;
      tokens: RunTokens;
      driver: ExecutionDriver;
      apiOrigin: string;
      /**
       * The model proxy's base URL a run with `model` receives (model calls
       * spec 3.2). Defaults to the self-hosted route under the API origin.
       */
      modelOrigin?: string;
      owner: string;
      concurrency?: number;
      /** Release digests with a deployed executable (extensionServices' activationReady). */
      activation?: ReadonlySet<string>;
      /** Automatic upgrades (extensions/auto-upgrade.ts), checked about once a minute. */
      upgrades?: Pick<Extensions, 'upgradeDue'>;
    },
  ) {
    const origin = new URL(options.apiOrigin);
    if (
      !['http:', 'https:'].includes(origin.protocol) ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      origin.pathname !== '/'
    )
      throw new Error('executor API origin must be an origin without credentials or path');
    if (!options.owner || options.owner.length > 200) throw new Error('invalid executor owner');
    const concurrency = options.concurrency ?? 4;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)
      throw new Error('executor concurrency must be 1–32');
    this.queue = new ExtensionQueue(
      options.sql,
      options.catalog.runtime,
      undefined,
      options.activation,
    );
  }
  async execute(job: ClaimedJob) {
    if (job.system) return this.acknowledge(job, { status: 'succeeded' });
    const controller = new AbortController();
    // Why the run was cut short decides whether it costs an attempt.
    let reason: 'timeout' | 'stopped' | 'lease' | undefined;
    const abort = (why: 'timeout' | 'stopped' | 'lease') => {
      reason ??= why;
      controller.abort();
    };
    this.active.set(controller, () => abort('stopped'));
    if (this.stopped) abort('stopped');
    let started = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined,
      timeout: ReturnType<typeof setTimeout> | undefined;
    let result: ExecutionResult;
    try {
      if (controller.signal.aborted) throw new Error('executor stopped');
      const executable = this.options.registry.get(job);
      const release = this.options.catalog.byDigest(job.registrationId, job.releaseDigest);
      const fn = release?.manifest.functions.find((f) => f.universalId === job.functionId);
      if (
        release?.runtimeEnabled !== true ||
        !fn ||
        release.manifest.packageDigest !== executable.packageDigest ||
        fn.handlerDigest !== executable.handlerDigest ||
        release.manifest.runtimeVersion !== executable.runtimeVersion
      )
        throw new AppError(
          409,
          'incompatible_runtime',
          'executable metadata differs from pinned release',
        );
      const apiOrigin = new URL(this.options.apiOrigin).origin;
      // Only a run whose function declares `model` and whose grant includes it.
      const [runToken, modelToken] = await Promise.all([
        this.options.tokens.issue(this.options.sql, job, job.registrationId, job.scopes),
        job.uses.includes('model')
          ? inWorkspace(this.options.sql, job.workspaceId, async (tx) =>
              (await extensionAiConsent(tx, job.workspaceId))
                ? this.options.tokens.issueModel(job)
                : undefined,
            )
          : undefined,
      ]);
      const model = modelToken
        ? { origin: this.options.modelOrigin ?? apiOrigin + MODEL_PROXY_PATH, token: modelToken }
        : undefined;
      const bindings = await inWorkspace(this.options.sql, job.workspaceId, async (tx) => {
        await lockSchemaShared(tx, job.workspaceId);
        const [row] = await tx<{ bindings: StoredBindingPlan | null; bindings_revision: number }[]>`
          select bindings, bindings_revision from extension_installations
          where id = ${job.installationId} and generation = ${job.generation}`;
        if (!row)
          throw new AppError(409, 'installation_disabled', 'Installation generation changed.');
        if (!row.bindings) return undefined;
        return presentBindingPlan(
          await loadSchemaState(tx, job.workspaceId),
          row.bindings,
          row.bindings_revision,
        );
      });
      // A child job of an agent task carries its answer (agent spec §9.2).
      const agentResult = await inWorkspace(this.options.sql, job.workspaceId, async (tx) => {
        const [task] = await tx<
          { session_id: string; state: string; answer: unknown; code: string | null }[]
        >`
          select t.session_id, t.state, t.answer, t.code from extension_jobs j
          join agent_tasks t on t.session_id = j.agent_task_id
          where j.id = ${job.jobId} and j.dedupe_key = 'agent-result:' || t.session_id::text
            and t.state in ('completed', 'failed')`;
        if (!task) return undefined;
        return task.state === 'completed'
          ? { taskId: task.session_id, status: 'completed' as const, answer: task.answer ?? null }
          : { taskId: task.session_id, status: 'failed' as const, code: task.code ?? 'failed' };
      });
      const invocation = decodeInvocation(
        JSON.stringify({
          protocolVersion: 1,
          runId: job.jobId,
          ...(job.registrationId === GOOGLE_CALENDAR_REGISTRATION_ID && job.toolKey
            ? { toolKey: job.toolKey }
            : {}),
          attempt: job.attempt,
          installationId: job.installationId,
          releaseDigest: job.releaseDigest,
          functionId: job.functionId,
          input: job.input,
          ...(bindings ? { bindings } : {}),
          apiOrigin,
          runToken,
          deadline: job.deadline.toISOString(),
          ...(model
            ? { model }
            : job.uses.includes('model')
              ? { modelError: 'ai_consent_required' }
              : {}),
          ...(agentResult ? { agentResult } : {}),
        }),
      );
      // Preparing the invocation also uses the handler budget.
      const remaining = job.deadline.getTime() - Date.now();
      if (remaining <= 0) throw new AppError(409, 'execution_timeout', 'run deadline passed');
      // The lease's grace lets the timeout be recorded.
      timeout = setTimeout(() => abort('timeout'), remaining);
      let renewing = false;
      heartbeat = setInterval(() => {
        if (renewing) return;
        renewing = true;
        void this.queue
          .renew(job)
          .catch(() => abort('lease'))
          .finally(() => {
            renewing = false;
          });
      }, 20000);
      const stopped = new Promise<never>((_resolve, reject) =>
        controller.signal.addEventListener('abort', () => reject(new Error('execution stopped')), {
          once: true,
        }),
      );
      result = executionResultSchema.parse(
        await Promise.race([
          Promise.resolve().then(() => {
            if (controller.signal.aborted) throw new Error('execution stopped');
            started = true;
            return this.options.driver.invoke(executable, invocation, controller.signal);
          }),
          stopped,
        ]),
      );
    } catch (error) {
      // Handler exceptions are classified by the runner; anything reaching here is the
      // platform's own failure (launcher, network, deadline) and is retried.
      const code = error instanceof AppError ? error.code : undefined;
      result =
        code === 'incompatible_runtime'
          ? { status: 'failed', code: 'incompatible_runtime' }
          : {
              status: 'retry',
              code:
                reason === 'lease'
                  ? 'lease_lost'
                  : reason === 'timeout' || code === 'execution_timeout'
                    ? 'execution_timeout'
                    : 'execution_unavailable',
            };
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (timeout) clearTimeout(timeout);
      controller.abort();
      this.active.delete(controller);
    }
    if (reason === 'stopped') return this.release(job, !started);
    return this.acknowledge(job, result, !started);
  }
  /** A graceful shutdown hands the run back without consuming an attempt. */
  private async release(job: ClaimedJob, unstarted: boolean) {
    try {
      await this.queue.release(job, unstarted);
      return 'released' as const;
    } catch (error) {
      if (
        error instanceof AppError &&
        ['lease_expired', 'installation_disabled'].includes(error.code)
      )
        return 'fenced';
      throw error;
    }
  }
  private async acknowledge(job: ClaimedJob, result: ExecutionResult, unstarted = false) {
    try {
      const completed = await this.queue.complete(job, result, unstarted);
      if (completed.activated) await this.queue.scheduleTick(job.workspaceId, job.installationId);
      return result.status;
    } catch (error) {
      if (
        error instanceof AppError &&
        ['lease_expired', 'installation_disabled'].includes(error.code)
      )
        return 'fenced';
      // Persistence outage leaves the lease reclaimable; never pretend the acknowledgement succeeded.
      throw error;
    }
  }
  /** Planned hand-off: finish and acknowledge every claim already in flight. */
  drain() {
    this.draining = true;
    this.wake();
  }
  stop() {
    this.stopped = true;
    for (const abort of this.active.values()) abort();
    this.wake();
  }
  // A run that finishes while the loop is not sleeping must still cut the next sleep short.
  private woken = false;
  private wake = () => {
    this.woken = true;
  };
  /**
   * Long-running coordinator loop. Each free slot is refilled as soon as a run finishes, so a
   * long run never holds back other installations' work; maintenance runs on its own cadence
   * beside claims instead of before each batch. Resolves after stop() once runs settle.
   */
  async run(
    options: {
      idleMs?: number;
      maintenanceMs?: number;
      /** How often to check automatic upgrades; the first pass always checks. */
      upgradeMs?: number;
      onError?: (error: unknown) => void;
      idleTimeoutMs?: number;
      /** Other running work can still enqueue extension tool jobs. */
      hasDependentWork?: () => boolean;
      /** Runs after the last claim settles, before waiting for executions to acknowledge. */
      onClaimingStopped?: () => Promise<void>;
    } = {},
  ) {
    const idleMs = options.idleMs ?? 1000,
      maintenanceMs = options.maintenanceMs ?? 1000,
      upgradeMs = options.upgradeMs ?? 60_000,
      report = options.onError ?? (() => {}),
      concurrency = this.options.concurrency ?? 4,
      running = new Set<Promise<void>>(),
      // Our own runs per workspace, to skip candidates the workspace cap would refuse anyway.
      perWorkspace = new Map<string, number>();
    let maintaining: Promise<void> | undefined,
      maintainedAt = 0,
      idleSince: number | undefined;
    const maintain = () => {
      if (maintaining || Date.now() - maintainedAt < maintenanceMs) return;
      maintainedAt = Date.now();
      maintaining = this.maintain()
        .then(() => this.upgrade(upgradeMs))
        .catch(report)
        .finally(() => {
          maintaining = undefined;
        });
    };
    const sleep = async (ms: number) => {
      if (!this.woken)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      this.woken = false;
      this.wake = () => {
        this.woken = true;
      };
    };
    while (!this.stopped && !this.draining) {
      maintain();
      let claimed = 0;
      const free = concurrency - running.size;
      if (free > 0) {
        try {
          // Discovery is one candidate per idle installation but ignores the per-workspace cap,
          // which only claim enforces. A wide window keeps a capped workspace's older jobs from
          // hiding every other workspace's work.
          const due = await this.queue.discover(this.options.discoverySql, DISCOVERY_WINDOW);
          if (due.length || options.hasDependentWork?.()) idleSince = undefined;
          else idleSince ??= Date.now();
          if (
            options.idleTimeoutMs !== undefined &&
            idleSince !== undefined &&
            Date.now() - idleSince >= options.idleTimeoutMs
          )
            this.drain();
          for (const item of due) {
            if (this.stopped || this.draining || running.size >= concurrency) break;
            if ((perWorkspace.get(item.workspace_id) ?? 0) >= WORKSPACE_RUN_CAP) continue;
            let job: ClaimedJob | null;
            try {
              job = await this.queue.claim(item.workspace_id, item.job_id, this.options.owner);
            } catch (error) {
              report(error);
              continue;
            }
            if (!job) continue;
            // A DB lock can outlast the claim window. Hand this unstarted claim
            // back instead of launching a fresh handler inside the drain budget.
            if (this.draining) {
              await this.release(job, true);
              break;
            }
            claimed++;
            const workspace = job.workspaceId;
            perWorkspace.set(workspace, (perWorkspace.get(workspace) ?? 0) + 1);
            const execution: Promise<void> = this.execute(job)
              .then(() => {})
              .catch(report)
              .finally(() => {
                running.delete(execution);
                const left = (perWorkspace.get(workspace) ?? 1) - 1;
                if (left > 0) perWorkspace.set(workspace, left);
                else perWorkspace.delete(workspace);
                this.wake();
              });
            running.add(execution);
          }
        } catch (error) {
          report(error);
        }
      }
      // Rescan at once while slots stay free and work keeps coming; otherwise wait for a
      // finished run or the idle interval.
      if (!this.stopped && !this.draining && (claimed === 0 || running.size >= concurrency))
        await sleep(idleMs);
    }
    try {
      await options.onClaimingStopped?.();
    } finally {
      await Promise.allSettled([...running, maintaining]);
    }
  }
  /** Runs an automatic-upgrade pass when the last one is at least `intervalMs` old. */
  private async upgrade(intervalMs = 60_000) {
    if (!this.options.upgrades || Date.now() - this.upgradedAt < intervalMs) return;
    this.upgradedAt = Date.now();
    await this.options.upgrades.upgradeDue(this.options.discoverySql);
  }
  private async maintain() {
    await Promise.all([
      this.queue.maintain(this.options.discoverySql),
      cleanGmailAuthorizations(this.options.discoverySql),
    ]);
  }
  async tick(limit = 1000) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new Error('executor pass limit must be 1–1000');
    if (this.stopped || this.draining) return { executed: 0, fenced: 0 };
    await this.maintain();
    await this.upgrade();
    const due = await this.queue.discover(this.options.discoverySql, limit);
    let next = 0,
      executed = 0,
      fenced = 0;
    let firstFailure: unknown;
    let hasFailure = false;
    const worker = async () => {
      for (;;) {
        if (this.stopped || this.draining) return;
        const item = due[next++];
        if (!item) return;
        try {
          const job = await this.queue.claim(item.workspace_id, item.job_id, this.options.owner);
          if (!job) continue;
          const status = await this.execute(job);
          if (status === 'released') continue;
          executed++;
          if (status === 'fenced') fenced++;
        } catch (error) {
          // Keep this worker draining peers; report an operational failure only after the pass.
          if (!hasFailure) firstFailure = error;
          hasFailure = true;
        }
      }
    };
    const outcomes = await Promise.allSettled(
      Array.from({ length: Math.min(this.options.concurrency ?? 4, due.length) }, worker),
    );
    const failure = outcomes.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    if (hasFailure) throw firstFailure;
    return { executed, fenced };
  }
}
