import { deliverTask } from '../agent-runtime/tasks.js';
import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { log } from '../log.js';

/**
 * Hands task jobs to the agent runtime (agent spec §9.3, §13). Each
 * delivery carries a fresh job token the runtime trades, with the runtime
 * credential, for a turn; a delivery that never claims or closes is handed
 * out again once its lease runs out, up to the task's attempts.
 */
export type AgentTaskDriver = {
  deliver(task: { sessionId: string; jobToken: string }): Promise<void>;
  /** One customer message or close job (voice agents spec §5.4). */
  deliverCustomer(job: { conversationId: string; admission: string }): Promise<void>;
};

/** The self-hosted `agent` container: `POST /tasks/:id/run`, answered at once, run in the background. */
export class HttpTaskDriver implements AgentTaskDriver {
  constructor(
    private readonly upstream: string,
    private readonly runtimeSecret: string,
    private readonly transport: typeof fetch = fetch,
  ) {}
  deliver(task: { sessionId: string; jobToken: string }) {
    return this.post(`/tasks/${task.sessionId}/run`, { job: task.jobToken });
  }
  deliverCustomer(job: { conversationId: string; admission: string }) {
    return this.post(`/customers/${job.conversationId}/line`, { admission: job.admission });
  }
  private async post(path: string, body: unknown) {
    const response = await this.transport(new URL(path, this.upstream).toString(), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.runtimeSecret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    await response.body?.cancel().catch(() => {});
    if (response.status !== 202) throw new Error(`the agent runtime answered ${response.status}`);
  }
}

/** Invokes a Lambda function asynchronously; tests replace AWS. */
export type LambdaEventInvoke = (
  target: string,
  payload: Uint8Array,
) => Promise<number | undefined>;

let lambdaClient: Promise<LambdaEventInvoke> | undefined;
export const invokeEvent: LambdaEventInvoke = async (target, payload) => {
  lambdaClient ??= import('@aws-sdk/client-lambda').then(({ LambdaClient, InvokeCommand }) => {
    const lambda = new LambdaClient({ maxAttempts: 1 });
    return async (FunctionName, Payload) =>
      (await lambda.send(new InvokeCommand({ FunctionName, Payload, InvocationType: 'Event' })))
        .StatusCode;
  });
  return (await lambdaClient)(target, payload);
};

/** How long a request waits on a wake before it answers anyway. */
const WAKE_WAIT_MS = 2000;

/**
 * Wakes a hosted function whose schedule would find the work anyway. Await it
 * before answering: Lambda freezes a process once it has answered, so a wake
 * left in the background is sent late or never. It waits at most `waitMs`, and
 * a failure is logged, never thrown.
 */
export async function wakeFunction(
  what: string,
  target: string,
  payload: unknown,
  invoke: LambdaEventInvoke = invokeEvent,
  waitMs = WAKE_WAIT_MS,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const status = await Promise.race([
      invoke(target, new TextEncoder().encode(JSON.stringify(payload))),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), waitMs);
      }),
    ]);
    if (status !== 202)
      log.warn(`Waking ${what} answered ${status}; the next scheduled pass runs it.`);
  } catch (error) {
    log.warn(
      `Waking ${what} failed (${error instanceof Error ? error.message : String(error)}); the next scheduled pass runs it.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The hosted `agent` function: invoked asynchronously with its native
 * payload, under this function's own IAM role (the launcher's credential).
 * The payload holds the job token, which the runtime presents to the API.
 */
export class LambdaTaskDriver implements AgentTaskDriver {
  constructor(
    private readonly functionName: string,
    private readonly invoke: LambdaEventInvoke = invokeEvent,
  ) {}
  deliver(task: { sessionId: string; jobToken: string }) {
    return this.send({ kind: 'agent-task', sessionId: task.sessionId, job: task.jobToken });
  }
  deliverCustomer(job: { conversationId: string; admission: string }) {
    return this.send({
      kind: 'customer-line',
      conversationId: job.conversationId,
      admission: job.admission,
    });
  }
  private async send(payload: unknown) {
    const status = await this.invoke(
      this.functionName,
      new TextEncoder().encode(JSON.stringify(payload)),
    );
    if (status !== 202) throw new Error(`the agent function answered ${status}`);
  }
}

/**
 * One pass over due task jobs, and over tasks and waiting runs past their
 * expiry. `sql` is the runtime role; `discovery` the executor role, which
 * finds due work across workspaces.
 */
export class AgentTaskDispatcher {
  constructor(
    private readonly sql: Sql,
    private readonly discovery: Sql,
    private readonly driver: AgentTaskDriver,
  ) {}

  async tick(deadline = Date.now() + 10_000) {
    let delivered = 0;
    const due = await this.discovery<{ workspace_id: string; session_id: string }[]>`
      select * from retainer_agent_tasks_due(50)`;
    for (const { workspace_id: workspace, session_id: sessionId } of due) {
      if (Date.now() >= deadline) break;
      const handed = await inWorkspace(this.sql, workspace, (tx) => deliverTask(tx, sessionId));
      if (!handed) continue;
      try {
        await this.driver.deliver({ sessionId, jobToken: handed.jobToken });
        delivered++;
      } catch {
        // The delivery's short lease runs out and the job is handed out again.
        log.warn(`Delivering agent task ${sessionId} failed; it will be retried.`);
      }
    }
    return { delivered };
  }
}

/**
 * Where task jobs go (agent spec §9.3, §13): the hosted `agent` function, or
 * the self-hosted `agent` container. None without the runtime credential.
 */
export function agentTaskDriver(
  config: Pick<
    Config,
    'RETAINER_AGENT_RUNTIME_SECRET' | 'RETAINER_AGENT_FUNCTION' | 'RETAINER_AGENT_UPSTREAM'
  >,
): AgentTaskDriver | undefined {
  const secret = config.RETAINER_AGENT_RUNTIME_SECRET;
  if (!secret) return undefined;
  if (config.RETAINER_AGENT_FUNCTION) return new LambdaTaskDriver(config.RETAINER_AGENT_FUNCTION);
  if (config.RETAINER_AGENT_UPSTREAM)
    return new HttpTaskDriver(config.RETAINER_AGENT_UPSTREAM, secret);
  return undefined;
}
