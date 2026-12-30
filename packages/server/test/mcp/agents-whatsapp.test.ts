import type {
  AgentCapabilities,
  AgentDetail,
  AgentPage,
  AgentTriggerActivity,
  AssignmentAction,
  AssignmentDetail,
  AssignmentSummary,
} from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { agentClients } from '../helpers/agent-clients.js';
import { type FakeText, newPhone, whatsappWorld } from '../helpers/agent-whatsapp.js';
import { call, required } from '../helpers/agents.js';
import { callTool } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

/** A WhatsApp agent built and followed from outside with only the guide (agents-rebuild-step-3 §11). */
const db = useTestDatabase();

/** What an outside agent does, whichever way it is connected. */
type Outside = {
  guide(): Promise<string>;
  capabilities(): Promise<AgentCapabilities>;
  create(body: Record<string, unknown>): Promise<AgentDetail>;
  turnOn(agentId: string): Promise<AgentDetail>;
  activity(agentId: string): Promise<AgentPage<AgentTriggerActivity>>;
  assignments(agentId: string): Promise<AgentPage<AssignmentSummary>>;
  assignment(id: string): Promise<AssignmentDetail>;
  actions(id: string): Promise<AgentPage<AssignmentAction>>;
};

async function scenario(
  connect: (f: Awaited<ReturnType<typeof agentClients>>) => Promise<Outside>,
) {
  const w = await whatsappWorld(db);
  const template = await w.template();
  const f = await agentClients(db, { world: w });
  const outside = await connect(f);

  const guide = await outside.guide();
  const example = JSON.parse(
    required(
      [...guide.matchAll(/```json\n([\s\S]+?)\n```/g)].find(([, json]) =>
        json?.includes('whatsapp'),
      )?.[1],
    ),
  );
  const capabilities = await outside.capabilities();
  expect(capabilities).toMatchObject({
    numbers: [{ ...w.line, whatsapp: true }],
    templates: [{ id: template.id, name: 'visit_reminder', body: template.content.body }],
    missing: [],
  });
  expect(capabilities.types).toContain('whatsapp_send');
  example.channels.whatsapp.numberId = required(capabilities.numbers[0]).id;
  const agent = await outside.create({ name: 'Front desk', definition: example });
  await outside.turnOn(agent.id);

  const from = newPhone();
  const dana = await w.person(from);
  await w.write(from, 'Can I come on Friday?');
  const activity = await outside.activity(agent.id);
  const id = required(activity.items[0]?.assignmentId);
  expect(activity.items).toMatchObject([
    { from, record: { id: dana }, trigger: { name: 'whatsapp' } },
  ]);
  await w.run(id, [
    call('whatsapp_send', { to: from, text: 'Yes, at 10:00.' }),
    call('wait', { for: 'reply', note: 'Offered Friday at 10.' }),
  ]);
  await w.report(w.twilio.accepted[0] as FakeText, 'read');
  expect(await outside.assignment(id)).toMatchObject({
    state: 'waiting',
    about: { id: dana },
    addresses: [
      {
        channel: 'whatsapp',
        number: w.line.number,
        person: from,
        freeTextUntil: expect.any(String),
      },
    ],
  });
  const { items } = await outside.actions(id);
  expect(items.find(({ tool }) => tool === 'whatsapp_send')).toMatchObject({
    status: 'done',
    input: { to: from, text: 'Yes, at 10:00.' },
    delivery: { status: 'read', reason: null },
  });
  expect((await outside.assignments(agent.id)).items).toHaveLength(1);
}

describe('a WhatsApp agent from outside', () => {
  it('is built and followed over MCP', () =>
    scenario(async (f) => {
      const client = await f.mcp(f.w.ada, true);
      const ask = async <T>(name: string, args: Record<string, unknown> = {}) => {
        const answer = await callTool<T>(client, name, args);
        expect(answer.isError, JSON.stringify(answer.body)).toBeFalsy();
        return answer.body;
      };
      return {
        guide: () => ask('get_guide', { name: 'agents' }),
        capabilities: () => ask('get_agent_capabilities'),
        create: (body) => ask('create_agent', body),
        turnOn: (agentId) => ask('set_agent_state', { agentId, state: 'on' }),
        activity: (agentId) => ask('list_agent_trigger_activity', { agentId }),
        assignments: (agentId) => ask('list_assignments', { agentId }),
        assignment: (assignmentId) => ask('get_assignment', { assignmentId }),
        actions: (assignmentId) => ask('list_assignment_actions', { assignmentId }),
      };
    }));

  it('is built and followed over the CLI', () =>
    scenario(async (f) => {
      const cli = await f.cli(f.w.ada, true);
      const ask = async <T>(path: string, body?: unknown) => {
        const response = await cli.request(path, body);
        expect(response.status, `${path}: ${await response.clone().text()}`).toBeLessThan(300);
        return (await response.json()) as T;
      };
      return {
        guide: async () =>
          required(
            (
              await ask<{ guides: { name: string; markdown: string }[] }>('/v1/agent-briefing')
            ).guides.find(({ name }) => name === 'agents'),
          ).markdown,
        capabilities: () => ask('/v1/agents/capabilities'),
        create: (body) => ask('/v1/agents', body),
        turnOn: (id) => ask(`/v1/agents/${id}/state`, { state: 'on' }),
        activity: (id) => ask(`/v1/agents/${id}/triggers/activity`),
        assignments: (id) => ask(`/v1/agents/${id}/assignments`),
        assignment: (id) => ask(`/v1/assignments/${id}`),
        actions: (id) => ask(`/v1/assignments/${id}/actions`),
      };
    }));
});
