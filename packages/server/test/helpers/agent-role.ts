import { createAgentApp } from '@retainer/agent/runtime';
import { Hono } from 'hono';
import { expect, vi } from 'vitest';
import { agentRunRoutes } from '../../src/api/routes/agents.js';
import { type AppEnv, errorResponse, toAppError } from '../../src/http/response.js';
import { AgentWorker, HttpAgentRunDriver } from '../../src/worker/agents.js';
import { agentWorld } from './agents.js';
import type { TestDatabase } from './db.js';
import { testRunTokens } from './model.js';

export const ROLE_SECRET = 's'.repeat(32);

/**
 * The whole path of a run as it is deployed self-hosted: the worker claims
 * and hands the run to the agent role over HTTP, the role's Mastra loop asks
 * the model, and every step comes back through the run routes with the run's
 * credential. Only the model and the mailbox are fakes.
 */
export async function deployedAgents(db: TestDatabase, timeout = 20_000) {
  const w = await agentWorld(db);
  const { tokens } = await testRunTokens();
  const api = new Hono<AppEnv>();
  api.onError((error, c) => errorResponse(c, toAppError(error, false)));
  agentRunRoutes(api, tokens, w.runtime);
  const role = createAgentApp({
    apiOrigin: 'http://retainer.test',
    runtimeSecret: ROLE_SECRET,
    mastraUrl: 'postgres://unused',
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      return Promise.resolve(api.request(`${url.pathname}${url.search}`, init));
    }) as typeof fetch,
  });
  const errors: unknown[] = [];
  const worker = new AgentWorker({
    discover: async () => [w.workspaceId],
    engine: w.engine,
    tokens,
    driver: new HttpAgentRunDriver('http://agent.test', ROLE_SECRET, ((
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise.resolve(role.request(new URL(String(input)).pathname, init))) as typeof fetch),
    onError: (error) => errors.push(error),
  });
  /** Waits until the run the worker started has ended on the server. */
  const ended = (assignmentId: string, runs: number) =>
    vi.waitFor(
      async () => {
        const rows =
          await w.owner`select state from assignment_runs where assignment_id=${assignmentId}
          and state in ('settled','failed') order by number`;
        expect(rows).toHaveLength(runs);
      },
      { timeout, interval: 50 },
    );
  return { w, worker, ended, errors, tokens };
}
