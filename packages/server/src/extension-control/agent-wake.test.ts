import { afterEach, expect, it, vi } from 'vitest';
import { setAgentWake, wakeNow, wakesAgents } from '../assignment-runtime/wake.js';
import type { Config } from '../config.js';
import { registerAgentWake } from './agent-wake.js';

afterEach(() => setAgentWake(undefined));

const config = (values: Partial<Config>) => values as Config;
const invoke = () => vi.fn(async (_target: string, _payload: Uint8Array) => 202);
const sent = (call: unknown[] | undefined) =>
  JSON.parse(new TextDecoder().decode(call?.[1] as Uint8Array));

it('wakes the hosted function for one assignment, or for a workspace', async () => {
  const fake = invoke();
  registerAgentWake(config({ RETAINER_AGENTS_FUNCTION: 'retainer-agents' }), fake);
  await wakeNow('w1', 'a1');
  await wakeNow('w1');
  expect(fake.mock.calls.map(([target]) => target)).toEqual(['retainer-agents', 'retainer-agents']);
  expect(sent(fake.mock.calls[0])).toEqual({
    task: 'run-assignment',
    workspaceId: 'w1',
    assignmentId: 'a1',
  });
  expect(sent(fake.mock.calls[1])).toEqual({ task: 'run-workspace', workspaceId: 'w1' });
});

it('leaves the work to the schedule when there is no function', () => {
  registerAgentWake(config({}), invoke());
  expect(wakesAgents()).toBe(false);
});
