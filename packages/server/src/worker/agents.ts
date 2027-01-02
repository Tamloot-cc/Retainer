import { setTimeout as delay } from 'node:timers/promises';
import type { AgentRunDelivery } from '@retainer/shared';
import { invokeEvent, type LambdaEventInvoke } from '../agent-sessions/dispatch.js';
import { AppError } from '../errors.js';
import type { RunTokens } from '../extension-runtime/tokens.js';
import type { JobEngine } from '../job-runtime/engine.js';
import { REPORT_GRACE_MS } from '../job-runtime/state.js';
import { wakeNow, withoutWakes } from '../job-runtime/wake.js';

/**
 * Hands a claimed run to the agent role (agents-rebuild-step-1 §10, §13), as
 * agent tasks are handed over: answered at once, run in the background. The
 * role reaches the server with the run's own credential. A run the role never
 * finishes loses its lease, and the next claim continues it.
 */
export type AgentRunDriver = { deliver(run: AgentRunDelivery): Promise<void> };

/** The self-hosted `agent` container: `POST /assignments/run`. */
export class HttpAgentRunDriver implements AgentRunDriver {
  constructor(
    private readonly upstream: string,
    private readonly runtimeSecret: string,
    private readonly transport: typeof fetch = fetch,
  ) {}
  async deliver(run: AgentRunDelivery) {
    const response = await this.transport(new URL('/assignments/run', this.upstream).toString(), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.runtimeSecret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(run),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    await response.body?.cancel().catch(() => {});
    if (response.status !== 202) throw new Error(`the agent runtime answered ${response.status}`);
  }
}

/** The hosted `agent` function, invoked asynchronously with its native payload. */
export class LambdaAgentRunDriver implements AgentRunDriver {
  constructor(
    private readonly functionName: string,
    private readonly invoke: LambdaEventInvoke = invokeEvent,
  ) {}
  async deliver(run: AgentRunDelivery) {
    const status = await this.invoke(
      this.functionName,
      new TextEncoder().encode(JSON.stringify({ kind: 'agent-run', ...run })),
    );
    if (status !== 202) throw new Error(`the agent function answered ${status}`);
  }
}

/** After a run could not be handed to the agent role, no run is claimed for this long. */
const ROLE_DOWN_PAUSE_MS = 15_000;

type Options = {
  /** Workspaces with due work, after the given one. */
  discover(limit: number, after: string | null): Promise<string[]>;
  engine: Pick<JobEngine, 'claim' | 'tick' | 'fail' | 'pause'>;
  /** Starts what the agents' triggers caught. */
  triggers?: { process(workspaceId: string): Promise<number> };
  /** Logs the chats that went quiet on the timeline. */
  logChats?: (workspaceId: string) => Promise<unknown>;
  tokens: Pick<RunTokens, 'issueJob'>;
  driver: AgentRunDriver;
  onError(error: unknown): void;
};

/** Finds assignments that are due, claims each and starts its run. */
export class AgentWorker {
  private after: string | null = null;
  private pausedUntil = 0;
  private woken = new AbortController();

  constructor(private readonly options: Options) {}

  /** Claims and starts every due run of one workspace. With `assignmentId`, only that one. */
  async start(workspaceId: string, assignmentId?: string, deadline = Number.POSITIVE_INFINITY) {
    const { engine, tokens, driver } = this.options;
    let started = 0;
    while (Date.now() < deadline) {
      const claimed = await engine.claim(workspaceId, assignmentId, 'agent');
      if (!claimed) break;
      // Until the reporting deadline, not only the time for effects: a run that used all of that time
      // still reports its failure. `admitJob` refuses an effect after `effects_until`.
      const until =
        claimed.run.effects_until &&
        new Date(claimed.run.effects_until.getTime() + REPORT_GRACE_MS);
      try {
        if (!until) throw new Error('a claimed run has no deadline');
        await driver.deliver({ runToken: await tokens.issueJob(claimed.lease, until, 'agent') });
        started++;
      } catch (error) {
        this.options.onError(error);
        // The attempt is spent and the run is due again at once, so nothing more is claimed
        // until the agent role has had time to come back: its outage would use up every attempt.
        await engine.fail(claimed.lease, 'execution_unavailable').catch((failure: unknown) => {
          if (!(failure instanceof AppError && failure.code === 'stale_lease')) throw failure;
        });
        this.pausedUntil = Date.now() + ROLE_DOWN_PAUSE_MS;
        break;
      }
      if (assignmentId) break;
    }
    return started;
  }

  /**
   * Starts an assignment that was woken, once its person has finished writing
   * (agents-rebuild-step-3 §5.3). It sleeps with no connection, transaction or
   * lease, and reads the time again after: a newer message moves it. With too
   * little time left it hands the wait to another worker.
   */
  async take(workspaceId: string, assignmentId: string, deadline = Number.POSITIVE_INFINITY) {
    for (;;) {
      const ms = await this.options.engine.pause(workspaceId, assignmentId);
      if (ms === null) return this.start(workspaceId, assignmentId, deadline);
      if (Date.now() + ms >= deadline) {
        await wakeNow(workspaceId, assignmentId);
        return 0;
      }
      await delay(Math.max(ms, 1));
    }
  }

  /** One pass: wake-ups, expiry and retries come due in `tick`, then the due runs start. */
  async pass(deadline = Date.now() + 10_000) {
    let started = 0;
    const workspaces = await this.options.discover(50, this.after);
    this.after = workspaces.at(-1) ?? null;
    for (const workspaceId of workspaces) {
      if (Date.now() >= deadline) break;
      try {
        started += await this.passOver(workspaceId, deadline);
      } catch (error) {
        this.options.onError(error);
      }
    }
    return started;
  }

  /** The pass over one workspace, also for what was just caught there and has no assignment yet. */
  async passOver(workspaceId: string, deadline = Number.POSITIVE_INFINITY) {
    const { engine, triggers, logChats, onError } = this.options;
    // What these leave due is started right below.
    await withoutWakes(async () => {
      await engine.tick(workspaceId, 50, 'agent');
      // A trigger that cannot start its work leaves the runs that are due to go on.
      await triggers?.process(workspaceId).catch(onError);
      await logChats?.(workspaceId).catch(onError);
    });
    // Triggers and wake-ups come due while the agent role is away. Its runs wait for it.
    if (Date.now() < this.pausedUntil) return 0;
    return this.start(workspaceId, undefined, deadline);
  }

  /** Ends the idle time of `run`, in the process that also delivers events. */
  signal() {
    this.woken.abort();
  }

  async run({ signal, idleMs = 1_000 }: { signal: AbortSignal; idleMs?: number }) {
    while (!signal.aborted) {
      // Before the pass: a signal during it means one more.
      this.woken = new AbortController();
      const started = await this.pass().catch((error: unknown) => {
        this.options.onError(error);
        return 0;
      });
      if (!started)
        await delay(idleMs, undefined, {
          signal: AbortSignal.any([signal, this.woken.signal]),
        }).catch(() => {});
    }
  }
}
