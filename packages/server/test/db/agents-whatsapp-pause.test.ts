import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { routeJobDelivery } from '../../src/assignment-runtime/delivery.js';
import { scheduleUnread } from '../../src/assignment-runtime/state.js';
import { setAgentWake } from '../../src/assignment-runtime/wake.js';
import { inWorkspace } from '../../src/db/tx.js';
import { AgentWorker } from '../../src/worker/agents.js';
import { newPhone, whatsappWorld } from '../helpers/agent-whatsapp.js';
import { required } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';
import { testRunTokens } from '../helpers/model.js';

/** Waiting until a person finished writing (agents-rebuild-step-3 §5.3). */
const db = useTestDatabase();
afterEach(() => setAgentWake(undefined));

async function world() {
  const w = await whatsappWorld(db);
  const from = newPhone();
  const agent = await w.agent(w.answering);
  const { tokens } = await testRunTokens();
  const delivered: string[] = [];
  const worker = () =>
    new AgentWorker({
      discover: async () => [w.workspaceId],
      engine: w.engine,
      tokens,
      driver: { deliver: async ({ runToken }) => void delivered.push(runToken) },
      onError: (error) => {
        throw error;
      },
    });
  /** The person wrote this many seconds ago, once for each. */
  async function wrote(...ago: number[]) {
    for (const _ of ago) await w.write(from, 'Hello');
    const id = required((await w.assignments(agent.id))[0]).id;
    const rows = await w.inbox(id);
    for (const [index, seconds] of ago.entries())
      await db.owner`update assignment_inbox set received_at=clock_timestamp()-${`${seconds} seconds`}::interval
        where assignment_id=${id} and seq=${required(rows.at(index - ago.length)).seq}::bigint`;
    // As if they had arrived then.
    await inWorkspace(w.sql, w.workspaceId, (tx) =>
      scheduleUnread(tx, { workspace_id: w.workspaceId, id }),
    );
    return id;
  }
  const runs = (id: string) => db.owner`select 1 from assignment_runs where assignment_id=${id}`;
  return { ...w, from, agentId: agent.id, delivered, worker, wrote, runs };
}
const near = (seconds: number) => ({
  low: seconds * 1000 - 1500,
  high: seconds * 1000 + 50,
});
function expectNear(ms: number | null, seconds: number) {
  const { low, high } = near(seconds);
  expect(ms).toBeGreaterThan(low);
  expect(ms).toBeLessThanOrEqual(high);
}

describe('the pause', () => {
  it('ends four seconds after the last message', async () => {
    const w = await world();
    // Written at 0, 3 and 6 seconds: at 7 there are 3 left, so the run starts at 10.
    const id = await w.wrote(7, 4, 1);
    expectNear(await w.engine.pause(w.workspaceId, id), 3);
    expect(await w.claim(id)).toBeUndefined();
  });

  it('ends 15 seconds after the first message, however long they write', async () => {
    const w = await world();
    const id = await w.wrote(13, 10, 7, 4, 1);
    expectNear(await w.engine.pause(w.workspaceId, id), 2);
  });

  it('is waited out by two workers and the schedule, which start one run', async () => {
    const w = await world();
    const id = await w.wrote(2);
    await Promise.all([
      w.worker().take(w.workspaceId, id),
      w.worker().take(w.workspaceId, id),
      w.worker().passOver(w.workspaceId),
    ]);
    expect(w.delivered).toHaveLength(1);
    expect(await w.runs(id)).toHaveLength(1);
  });

  it('is moved by a message that comes while a worker sleeps', async () => {
    const w = await world();
    const id = await w.wrote(3);
    const taken = w.worker().take(w.workspaceId, id);
    await w.write(w.from, 'And another thing');
    const written = Date.now();
    await taken;
    expect(Date.now() - written).toBeGreaterThan(3_500);
    expect(await w.runs(id)).toHaveLength(1);
  }, 15_000);

  it('goes on after a restart: the schedule finds it once it is over', async () => {
    const w = await world();
    const id = await w.wrote(1);
    expect(await w.worker().passOver(w.workspaceId)).toBe(0);
    await db.owner`update assignment_inbox set received_at=received_at-interval '10 seconds'
      where assignment_id=${id}`;
    await db.owner`update assignments set next_run_at=next_run_at-interval '10 seconds' where id=${id}`;
    expect(await w.worker().passOver(w.workspaceId)).toBe(1);
  });

  it('is handed to another worker when there is too little time left', async () => {
    const w = await world();
    const id = await w.wrote(0);
    const woken: unknown[] = [];
    setAgentWake(async (...what) => void woken.push(what));
    expect(await w.worker().take(w.workspaceId, id, Date.now() + 500)).toBe(0);
    expect(woken).toEqual([[w.workspaceId, id]]);
  });

  it('applies to a message that came after the last look of a run that then failed', async () => {
    const w = await world();
    const id = await w.wrote(20);
    await db.owner`update assignments set next_run_at=clock_timestamp() where id=${id}`;
    const session = required(await w.claim(id));
    await session.open();
    const woken: unknown[] = [];
    setAgentWake(async (...what) => void woken.push(what));
    await w.write(w.from, 'Thanks');
    // The run has the assignment, so nothing else takes it up yet.
    expect(await w.claim(id)).toBeUndefined();
    woken.length = 0;
    await w.engine.fail(session.lease, 'run_no_ending');
    const [message] = await db.owner<
      { run_id: string | null }[]
    >`select run_id from assignment_inbox
      where assignment_id=${id} order by seq desc limit 1`;
    expect(message?.run_id).toBeNull();
    expect(woken).toContainEqual([w.workspaceId, id]);
    expectNear(await w.engine.pause(w.workspaceId, id), 4);
  });

  it('applies to a message that came once a run settled', async () => {
    const w = await world();
    const id = await w.wrote(20);
    await db.owner`update assignments set next_run_at=clock_timestamp() where id=${id}`;
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save({
      calls: [{ tool: 'wait', input: { for: 'reply', note: 'Waiting.' } }],
    });
    if (saved.ended) throw new Error('the answer was not saved');
    const { ended } = await w.runtime.carry(session.lease, required(saved.calls[0]).actionId);
    expect(ended).toMatchObject({ state: 'waiting' });
    await w.write(w.from, 'Thanks');
    expectNear(await w.engine.pause(w.workspaceId, id), 4);
  });

  it('does not hold what a member says', async () => {
    const w = await world();
    const id = await w.wrote(20);
    await w.run(id, [{ calls: [{ tool: 'wait', input: { for: 'reply', note: 'Waiting.' } }] }]);
    await w.agents.messageAssignment(w.caller, id, { text: 'Be brief.', idempotencyKey: 'one' });
    expect(await w.engine.pause(w.workspaceId, id)).toBeNull();
    expect(await w.claim(id)).toBeDefined();
  });
});

describe('a routine beside a chat', () => {
  /** A routine's delivery, as a wake-up of its own would bring it. */
  const routineDue = (w: Awaited<ReturnType<typeof world>>, id: string) =>
    inWorkspace(w.sql, w.workspaceId, (tx) =>
      routeJobDelivery(tx, w.workspaceId, {
        planId: w.agentId,
        sourceKind: 'wakeup',
        sourceScope: id,
        sourceId: randomUUID(),
        kind: 'wakeup',
        payload: { routine: 'confirm', reason: 'the visit' },
        jobIds: [id],
      }),
    );

  it('waits its turn when the message came first', async () => {
    const w = await world();
    const id = await w.wrote(1);
    await routineDue(w, id);
    expectNear(await w.engine.pause(w.workspaceId, id), 3);
    expect(await w.claim(id)).toBeUndefined();
  });

  it('runs at once when it was due first, and the message keeps its time', async () => {
    const w = await world();
    const id = await w.wrote(20);
    await w.run(id, [{ calls: [{ tool: 'wait', input: { for: 'reply', note: 'Waiting.' } }] }]);
    await routineDue(w, id);
    await w.write(w.from, 'Thanks');
    expect(await w.engine.pause(w.workspaceId, id)).toBeNull();
    expect(await w.claim(id)).toBeDefined();
    const [left] = await db.owner<{ kind: string }[]>`select kind from assignment_inbox
      where assignment_id=${id} and handled_at is null and run_id is null`;
    expect(left).toEqual({ kind: 'message' });
  });
});

describe('a chat past the workspace’s limit of live runs', () => {
  it('starts when one of the others is over', async () => {
    const w = await world();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) await w.write(newPhone(), 'Hello');
    for (const job of await w.assignments(w.agentId)) ids.push(job.id);
    expect(ids).toHaveLength(5);
    await db.owner`update assignment_inbox set received_at=received_at-interval '1 minute'
      where assignment_id=any(${ids}::uuid[])`;
    await db.owner`update assignments set next_run_at=clock_timestamp() where id=any(${ids}::uuid[])`;
    expect(await w.worker().passOver(w.workspaceId)).toBe(4);
    const [held] = await db.owner<{ assignment_id: string; id: string; fence: string }[]>`
      select assignment_id,id,fence::text from assignment_runs where assignment_id=any(${ids}::uuid[]) limit 1`;
    const woken: (string | undefined)[] = [];
    setAgentWake(async (_workspace, assignment) => void woken.push(assignment));
    const run = required(held);
    await w.engine.fail(
      { workspaceId: w.workspaceId, jobId: run.assignment_id, runId: run.id, fence: run.fence },
      'run_no_ending',
    );
    expect(woken.length).toBeGreaterThan(0);
    expect(await w.worker().passOver(w.workspaceId)).toBe(1);
  });
});
