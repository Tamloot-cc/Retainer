import type { AgentSummary } from '@retainer/shared';
import { expect, it } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { createRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { agentClients } from '../helpers/agent-clients.js';
import { required } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** The button an agent puts on records (docs/specs/agents-rebuild-step-5.md §4.4). */
const db = useTestDatabase();

async function world() {
  const f = await agentClients(db);
  const { w } = f;
  const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
  const typeOf = (name: string) => required(schema.objectsByName.get(name)).id;
  const recordAction = { objectTypeId: typeOf('person'), label: 'Start follow-up', goal: 'Ask.' };
  const agent = await w.agent({ recordAction });
  const dana = (
    await createRecord(w.sql, w.caller, 'person', { name: { first: 'Dana', last: 'Levi' } })
  ).id;
  return { ...f, typeOf, recordAction, agent, dana };
}

it('names the active agents with a button on a type, the same in every interface', async () => {
  const f = await world();
  const { w, typeOf, agent, recordAction } = f;
  const other = await w.agent({
    recordAction: { ...recordAction, objectTypeId: typeOf('company') },
  });
  await w.agent();
  const paused = await w.agent({ recordAction });
  await w.agents.setState(w.caller, paused.id, { state: 'paused' });

  const mcp = await f.mcp(w.ada, true);
  const cli = await f.cli(w.ada, true);
  for (const [name, ids] of [
    ['person', [agent.id]],
    ['company', [other.id]],
    ['task', []],
  ] as const) {
    const objectType = typeOf(name);
    const answers: { items: AgentSummary[] }[] = [
      await w.agents.list(w.caller, { objectType }),
      (await mcp.call<{ items: AgentSummary[] }>('list_agents', { objectType })).body,
      (await (await cli.request(`/v1/agents?objectType=${objectType}`)).json()) as {
        items: AgentSummary[];
      },
    ];
    for (const { items } of answers) expect(items.map(({ id }) => id)).toEqual(ids);
  }
  const { items } = await w.agents.list(w.caller, { objectType: typeOf('person').toUpperCase() });
  expect(items[0]?.recordAction).toEqual(recordAction);
  const named = await cli.request('/v1/agents?objectType=person');
  expect(((await named.json()) as { items: AgentSummary[] }).items).toEqual(items);
  expect((await cli.request('/v1/agents?objectType=nothing')).status).toBe(404);
  await mcp.close();
});

it('starts on a record with no history, and once when two people press together', async () => {
  const { w, agent, dana, recordAction } = await world();
  const press = (caller: typeof w.caller, idempotencyKey: string, goal = recordAction.goal) =>
    w.agents.start(caller, agent.id, { goal, about: dana, key: 'record', idempotencyKey });
  const both = await Promise.all([press(w.caller, 'a'), press(w.caller, 'b')]);
  expect(both.map(({ created }) => created).sort()).toEqual([false, true]);
  const [id, ...more] = [...new Set(both.map(({ assignment }) => assignment.id))];
  expect(more).toEqual([]);
  // A third press finds the work, and its words do not reach it.
  const third = await press(w.caller, 'c', 'Something else.');
  expect(third).toMatchObject({ created: false, assignment: { id, goal: recordAction.goal } });
  expect((await w.inbox(required(id))).map(({ kind }) => kind)).toEqual(['start']);
  // Pressing again after a lost answer finds it too.
  expect(await press(w.caller, 'a')).toMatchObject({ assignment: { id } });
});

it('gives a reader no way to start', async () => {
  const { w, agent, dana } = await world();
  const reader = { ...w.caller, scopes: ['read' as const] };
  await expect(
    w.agents.start(reader, agent.id, {
      goal: 'Ask.',
      about: dana,
      key: 'record',
      idempotencyKey: 'r',
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect((await w.agents.listAssignments(w.caller, { agent: agent.id })).items).toEqual([]);
});
