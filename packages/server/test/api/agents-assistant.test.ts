import { randomUUID } from 'node:crypto';
import { AGENT_TOOLS } from '@retainer/shared';
import { expect, it } from 'vitest';
import { pinnedTools } from '../../src/agent-sessions/tools.js';
import { agentToolHost } from '../../src/mcp/agent-tools.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { agentWorld, call, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase({ perTestPools: true });

async function served(on = true) {
  const w = await agentWorld(db);
  const app = startAccountsApp(db, {
    ...(on && { agents: { service: w.agents, runtime: () => w.runtime } }),
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url, upstream: ORIGIN },
  });
  const { cookie } = await app.signIn({
    sub: randomUUID(),
    email: w.ada.email,
    name: w.ada.name,
  });
  const v1 = async (path: string, body?: unknown) => {
    const response = await app.v1(path, {
      cookie,
      workspace: w.workspaceId,
      ...(body === undefined ? {} : { method: 'POST', body }),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  async function chat(beside?: string) {
    const { body: made } = beside
      ? await v1(`/v1/agent/agent-chats/${beside}`, {})
      : await v1('/v1/agent/chats', { client: 'web' });
    const { body: stream } = await v1(`/v1/agent/chats/${made.id}/token`, {});
    const runtime = async (path: string, token: string, body: unknown) => {
      const response = await app.api.request(
        `${ORIGIN}/v1/agent/runtime/sessions/${made.id}/${path}`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      return (await response.json()) as any;
    };
    const claim = await runtime('claim', RUNTIME_SECRET, { streamToken: stream.token });
    return {
      tools: (claim.session.tools as { name: string }[]).map(({ name }) => name),
      parts: (claim.addedParts as string[]).join('\n'),
      act: (name: string, input: object) =>
        runtime(`tools/${name}`, claim.turnToken, { toolCallId: randomUUID(), input }),
    };
  }
  return { w, v1, chat };
}

const agentTools = (names: string[]) =>
  names.filter((name) => (AGENT_TOOLS as readonly string[]).includes(name));

it('lets the Assistant build an agent, test it, turn it on and give it work', async () => {
  const { w, v1, chat } = await served();
  expect((await v1('/v1/me')).body).toMatchObject({ agentsAvailable: true });
  const { tools, parts, act } = await chat();
  expect(agentTools(tools)).toEqual(AGENT_TOOLS);
  expect(parts).toContain('get_guide("agents")');
  expect(await act('get_guide', { name: 'agents' })).toMatchObject({ ok: true });

  const { recordTypes } = (await act('get_agent_capabilities', {})).output;
  const recordAction = {
    objectTypeId: required(
      (recordTypes as { id: string; name: string }[]).find(({ name }) => name === 'person'),
    ).id,
    label: 'Start follow-up',
    goal: 'Ask how the visit went.',
  };
  const made = required(
    await act('create_agent', {
      name: 'Visit follow-up',
      description: 'Someone starts it for a patient after a visit.',
      definition: w.definition({ recordAction }),
    }),
  );
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true, output: { state: 'draft' } });
  const { id: agentId, versionId } = made.output;
  const person = await act('upsert_record', {
    object: 'person',
    values: { name: { first: 'Dana', last: 'L' } },
  });
  expect(person, JSON.stringify(person)).toMatchObject({ ok: true });
  const dana = person.output.record.id;
  const test = await act('test_agent', {
    agentId,
    versionId,
    idempotencyKey: 'one',
    goal: 'Ask Dana how the visit went.',
    about: dana,
  });
  expect(test, JSON.stringify(test)).toMatchObject({ ok: true });
  await w.run(test.output.assignmentId, [
    call('email_send', {
      to: ['dana@example.com'],
      subject: 'Your visit',
      text: 'How did it go?',
    }),
    (turn) => {
      expect(result(turn).error).toBeUndefined();
      return finish();
    },
  ]);
  expect(w.mail.accepted).toEqual([]);
  expect(await act('get_assignment', { assignmentId: test.output.assignmentId })).toMatchObject({
    ok: true,
    output: { test: { ending: { kind: 'finish' } } },
  });

  expect(await act('set_agent_state', { agentId, state: 'on' })).toMatchObject({
    ok: true,
    output: { state: 'on' },
  });
  const { objectTypeId: objectType } = recordAction;
  expect(await act('list_agents', { objectType })).toMatchObject({
    output: { items: [{ id: agentId, recordAction }] },
  });
  expect(
    await act('start_assignment', {
      agentId,
      goal: 'Ask Dana.',
      about: dana,
      idempotencyKey: 'two',
    }),
  ).toMatchObject({ ok: true });
});

it('tells a chat opened beside an agent which one it is', async () => {
  const { w, v1, chat } = await served();
  const agent = await w.agent({}, 'Visit follow-up');
  const { tools, parts } = await chat(agent.id);
  expect(agentTools(tools)).toEqual(AGENT_TOOLS);
  expect(parts).toContain(`beside the agent "Visit follow-up" (agent ID ${agent.id})`);
  expect((await v1(`/v1/agent/agent-chats/${randomUUID()}`, {})).status).toBe(404);
  await w.agents.setState(w.caller, agent.id, { state: 'archived' });
  expect((await v1(`/v1/agent/agent-chats/${agent.id}`, {})).status).toBe(404);
});

it('has none of it where agents are off', async () => {
  const { v1, chat } = await served(false);
  expect((await v1('/v1/me')).body).not.toHaveProperty('agentsAvailable');
  const { tools, parts, act } = await chat();
  expect(agentTools(tools)).toEqual([]);
  expect(parts).not.toContain('get_guide("agents")');
  expect(await act('get_guide', { name: 'agents' })).toMatchObject({ ok: false });
  expect((await v1(`/v1/agent/agent-chats/${randomUUID()}`, {})).status).toBe(404);
  for (const path of ['conversations', 'conversations/x', 'versions'])
    expect((await v1(`/v1/agents/${randomUUID()}/${path}`)).status).toBe(404);
});

it('keeps agents out of a WhatsApp chat', async () => {
  const { w } = await served();
  const host = agentToolHost(w.sql, { agents: w.agents, buildSurface: 'chat' });
  const caller = {
    ...w.caller,
    person: {
      id: w.ada.id,
      name: w.ada.name,
      check: { kind: 'agent' as const, userId: w.ada.id, surface: { whatsapp: randomUUID() } },
    },
  };
  await expect(host.list(caller, ['create_agent'])).rejects.toThrow('create_agent is missing');
  const { tools } = await w.sql.begin((tx) =>
    pinnedTools(tx as never, caller, host, undefined, false, false),
  );
  expect(agentTools(tools.map(({ name }) => name))).toEqual([]);
});
