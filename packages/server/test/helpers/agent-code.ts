import { type ChildProcess, fork } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import type { AgentDefinition, AgentStepRequest } from '@retainer/shared';
import { Hono } from 'hono';
import { afterAll, expect, vi } from 'vitest';
import { FunctionQueue } from '../../src/agents/functions.js';
import { jobModelWorker } from '../../src/agents/model-actions.js';
import { codeSurface } from '../../src/agents/surface.js';
import { AgentChecks } from '../../src/agents/versions.js';
import { agentRunRoutes } from '../../src/api/routes/agents.js';
import { type AppEnv, errorResponse, toAppError } from '../../src/http/response.js';
import { AgentCodeWorker } from '../../src/worker/agent-code.js';
import { runnerFor } from './agent-code-runner.js';
import { agentWorld, required } from './agents.js';
import type { TestDatabase } from './db.js';
import { testRunTokens } from './model.js';

type Options = Parameters<typeof agentWorld>[3] & {
  can?: { lookup: boolean; repeatKey: boolean };
  /** Answers the model requests of the code, as the model proxy would. */
  model?: typeof fetch;
  price?: Parameters<typeof jobModelWorker>[0]['price'];
};

/**
 * An agent world whose code runs as deployed: the code worker beside the
 * server, the real sandbox, and its steps over HTTP with the call's credential.
 */
export async function codeWorld(db: TestDatabase, options: Options = {}) {
  const w = await agentWorld(db, 'resend_inbox', options.can, options);
  const { tokens } = await testRunTokens();
  /** Every step the sandbox asked for, and what a test does once one is served. */
  const steps: AgentStepRequest[] = [];
  const hooks: {
    before?: (step: AgentStepRequest) => Promise<unknown> | undefined;
    after?: (step: AgentStepRequest) => Promise<unknown> | undefined;
  } = {};
  const api = new Hono<AppEnv>();
  api.onError((error, c) => errorResponse(c, toAppError(error, false)));
  api.use('/v1/assignments/functions/step', async (c, next) => {
    const step = (await c.req.raw.clone().json()) as AgentStepRequest;
    steps.push(step);
    await hooks.before?.(step);
    await next();
    await hooks.after?.(step);
  });
  agentRunRoutes(api, tokens, w.runtime);
  const server: Server = createServer(getRequestListener(api.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const errors: unknown[] = [];
  const checks = new AgentChecks(w.sql, { mailboxes: w.mailboxes, extensions: w.extensions });
  const functions = new FunctionQueue(w.sql);
  const make = (changes: Partial<ConstructorParameters<typeof AgentCodeWorker>[0]> = {}) =>
    new AgentCodeWorker({
      discover: async () => [w.workspaceId],
      functions,
      checks,
      tokens,
      fail: (lease, code, message) => w.engine.fail(lease, code, message),
      surface: codeSurface({ sql: w.sql, host: w.host, extensions: w.extensions }),
      runner: runnerFor(origin),
      model: jobModelWorker({
        sql: w.sql,
        tokens,
        // Without one it answers as an installation that has no model proxy.
        origin: options.model && new URL('http://models.test'),
        model: 'claude-sonnet-5-6',
        dailyLimit: 100,
        ...(options.model && { transport: options.model }),
        price: options.price ?? ((usage) => usage.output_tokens / 1000),
      }),
      concurrency: 4,
      onError: (error) => errors.push(error),
      ...changes,
    });
  const worker = make();
  const stops: (() => Promise<unknown>)[] = [];
  /** Starts a worker that runs until the returned function is called, or the file ends. */
  function work(which = worker) {
    const stop = new AbortController();
    const running = which.run({ signal: stop.signal, idleMs: 25 });
    const end = async () => {
      stop.abort();
      await running;
    };
    stops.push(end);
    return end;
  }
  afterAll(async () => {
    await Promise.all(stops.map((stop) => stop()));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const waitFor = <T>(what: () => Promise<T>) =>
    vi.waitFor(what, { timeout: 20_000, interval: 25 });
  /** Saves an agent with code, checks it and turns it on. */
  async function codeAgent(code: string, changes: Partial<AgentDefinition> = {}) {
    const created = await w.agents.create(w.caller, {
      name: 'Coded',
      definition: w.definition({ code, ...changes }),
    });
    await worker.check(w.workspaceId, AbortSignal.timeout(20_000));
    const checked = await waitFor(async () => {
      const now = await w.agents.get(w.caller, created.id);
      expect(now.pendingVersion?.check).not.toBe('checking');
      return now;
    });
    expect(checked.pendingVersion, JSON.stringify(checked.pendingVersion)).toBeNull();
    return w.agents.setState(w.caller, created.id, { state: 'on' });
  }

  /** A worker in a process of its own, which a test can end with SIGKILL. */
  async function childWorker(): Promise<ChildProcess> {
    const child = fork(fileURLToPath(new URL('./agent-code-worker.ts', import.meta.url)), {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      execArgv: ['--import', 'tsx'],
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: fileURLToPath(new URL('./agent-worker-tsconfig.json', import.meta.url)),
      },
    });
    stops.push(async () => child.kill('SIGKILL'));
    child.on('message', (message: { id?: number; issue?: { call: never; until: string } }) => {
      // The signing key stays in the test's process.
      if (message.issue)
        void tokens
          .issueFunction(message.issue.call, new Date(message.issue.until))
          .then((token) => child.send({ id: message.id, token }));
    });
    await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('exit', () => reject(new Error('the worker process ended')));
    });
    child.send({ start: { url: db.url, workspaceId: w.workspaceId, origin } });
    return child;
  }

  /** As if the lease of a dead worker or role had run out. */
  const expireLease = (assignmentId: string) => w.owner`update assignment_runs
    set lease_until=clock_timestamp()-interval '1 second',
      effects_until=clock_timestamp()-interval '1 second'
    where assignment_id=${assignmentId} and state='leased'`;
  const callOf = async (assignmentId: string) =>
    required((await w.actions(assignmentId)).find((action) => action.kind === 'function'));
  return {
    ...w,
    tokens,
    origin,
    steps,
    hooks,
    errors,
    checks,
    functions,
    worker,
    make,
    work,
    codeAgent,
    childWorker,
    expireLease,
    callOf,
    waitFor,
  };
}
export type CodeWorld = Awaited<ReturnType<typeof codeWorld>>;
