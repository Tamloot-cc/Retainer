/**
 * The code worker in a process of its own, with the real sandbox. A test ends
 * it with SIGKILL between two steps of a function (agents-rebuild-step-2 §12).
 */
import { FunctionQueue } from '../../src/agents/functions.js';
import { codeSurface } from '../../src/agents/surface.js';
import { AgentChecks } from '../../src/agents/versions.js';
import { createSql, RUNTIME_ROLE } from '../../src/db/client.js';
import { agentToolHost } from '../../src/mcp/agent-tools.js';
import { AgentCodeWorker } from '../../src/worker/agent-code.js';
import { runnerFor } from './agent-code-runner.js';

let asked = 0;
const waiting = new Map<number, (token: string) => void>();
process.on(
  'message',
  (message: {
    start?: { url: string; workspaceId: string; origin: string };
    id?: number;
    token?: string;
  }) => {
    if (message.id && message.token) return waiting.get(message.id)?.(message.token);
    if (!message.start) return;
    const { url, workspaceId, origin } = message.start;
    const sql = createSql(url, { role: RUNTIME_ROLE, max: 3 });
    const host = agentToolHost(sql, {});
    void new AgentCodeWorker({
      discover: async () => [workspaceId],
      functions: new FunctionQueue(sql),
      checks: new AgentChecks(sql, { mailboxes: {} }),
      tokens: {
        issueFunction: (call, until) =>
          new Promise((resolve) => {
            const id = ++asked;
            waiting.set(id, resolve);
            process.send?.({ id, issue: { call, until: until.toISOString() } });
          }),
      },
      fail: async () => {},
      surface: (ws, definition) => codeSurface({ sql, host }, ws, definition),
      runner: runnerFor(origin),
      concurrency: 2,
      onError: (error) => console.error(error),
    }).run({ signal: new AbortController().signal, idleMs: 25 });
  },
);
process.send?.({ kind: 'ready' });
