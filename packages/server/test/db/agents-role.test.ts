import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// The agent package's scripted Anthropic server: the model the role's loop talks to.
import { FakeAnthropic } from '../../../agent/test/fake-anthropic.js';
import { createRecord } from '../../src/records/service.js';
import { AgentWorker, HttpAgentRunDriver } from '../../src/worker/agents.js';
import { deployedAgents, ROLE_SECRET } from '../helpers/agent-role.js';
import { required } from '../helpers/agents.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';

let db: TestDatabase;
let anthropic: FakeAnthropic;
const DANA = 'dana@example.com';

beforeAll(async () => {
  db = await createTestDatabase();
  anthropic = await new FakeAnthropic().start();
  process.env.ANTHROPIC_BASE_URL = anthropic.url;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key';
  process.env.MASTRA_OFFLINE = 'true';
  process.env.MASTRA_TELEMETRY_DISABLED = '1';
});
afterAll(async () => {
  await anthropic?.stop();
  await db?.drop();
});
beforeEach(() => anthropic.reset());

const use = (id: string, name: string, input: unknown) => ({
  type: 'tool_use' as const,
  id,
  name,
  input,
});
const answer = (...blocks: ReturnType<typeof use>[]) => ({
  blocks,
  stopReason: 'tool_use',
  usage: { input_tokens: 1000, output_tokens: 100 },
});

describe('a run through the worker, the agent role and the run routes', () => {
  it('sends, waits, reads the reply and finishes', async () => {
    const { w, worker, ended, errors } = await deployedAgents(db);
    const person = (
      await createRecord(w.sql, w.caller, 'person', {
        name: { first: 'Dana', last: 'Levi' },
        emails: DANA,
      })
    ).id;
    const id = await w.start((await w.agent()).id, { about: person });

    anthropic.enqueue(
      answer(
        use('t1', 'email_send', { to: [DANA], subject: 'Your visit', text: 'How did it go?' }),
      ),
      answer(use('t2', 'wait', { for: 'reply', note: 'Waiting for Dana.' })),
    );
    expect(await worker.pass()).toBe(1);
    await ended(id, 1);
    expect(errors).toEqual([]);

    expect(w.mail.accepted).toHaveLength(1);
    const sent = required(w.mail.accepted[0]);
    expect(sent).toMatchObject({ to: [DANA], body: 'How did it go?' });
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({ state: 'waiting' });
    // The model was shown the prompt the server built, and then the send's result.
    const first = anthropic.requests[0]?.body as { system: unknown; messages: unknown };
    expect(JSON.stringify(first.system)).toContain('You follow up with patients of the clinic.');
    expect(JSON.stringify(first.messages)).toContain('Dana Levi');
    expect(JSON.stringify(anthropic.requests[1]?.body.messages)).toMatch(/sent\\*":true/);
    // Each answer was charged once.
    const runs = await w.agents.runs(w.caller, id);
    expect(runs.items).toHaveLength(1);
    expect(
      (
        await w.owner`select count(*)::int as n from assignment_decisions where assignment_id=${id}`
      )[0]?.n,
    ).toBe(2);

    // Nothing is due, so a pass starts nothing.
    expect(await worker.pass()).toBe(0);

    // The reply wakes the assignment, and the next pass runs it to its end.
    await w.deliver({ threadId: sent.threadId, from: DANA, text: 'It went well, thanks!' });
    anthropic.enqueue(answer(use('t3', 'finish', { outcome: 'Dana is happy.' })));
    expect(await worker.pass()).toBe(1);
    await ended(id, 2);
    expect(JSON.stringify(anthropic.requests[2]?.body.messages)).toContain('It went well, thanks!');
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
      state: 'done',
      outcome: 'Dana is happy.',
    });
    expect(w.mail.accepted).toHaveLength(1);
    expect(anthropic.pending()).toBe(0);
  });

  it('fails the attempt when the agent role cannot be reached, and retries it later', async () => {
    const { w, tokens } = await deployedAgents(db);
    const errors: unknown[] = [];
    const worker = new AgentWorker({
      discover: async () => [w.workspaceId],
      engine: w.engine,
      tokens,
      driver: new HttpAgentRunDriver(
        'http://agent.test',
        ROLE_SECRET,
        (async () => new Response(null, { status: 503 })) as typeof fetch,
      ),
      onError: (error) => errors.push(error),
    });
    const id = await w.start((await w.agent()).id, {});
    expect(await worker.pass()).toBe(0);
    // One attempt is spent, and the worker claims nothing more while the role is down.
    expect(await worker.pass()).toBe(0);
    expect(errors).toHaveLength(1);
    const [run] =
      await w.owner`select state,failure_code from assignment_runs where assignment_id=${id}`;
    expect(run).toMatchObject({ state: 'retry_due', failure_code: 'execution_unavailable' });
    expect(
      (await w.owner`select attempt from assignment_runs where assignment_id=${id}`)[0]?.attempt,
    ).toBe(1);
    expect(await w.agents.getAssignment(w.caller, id)).not.toMatchObject({ state: 'done' });
    expect(anthropic.requests).toHaveLength(0);
  });
});
