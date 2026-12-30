import { checkAgentCode } from '@retainer/runner/agent';
import type { AgentCapabilities } from '@retainer/shared';
import { FIELD_TYPES } from '@retainer/shared';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { codeSurface } from '../../src/agents/surface.js';
import { AgentChecks } from '../../src/agents/versions.js';
import { agentBriefing } from '../../src/mcp/briefing.js';
import { GUIDE_NAMES, guideText } from '../../src/mcp/guides.js';
import { createRecord, patchRecord } from '../../src/records/service.js';
import { agentClients } from '../helpers/agent-clients.js';
import { call, finish, required, result } from '../helpers/agents.js';
import type { McpTestClient } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const clients: McpTestClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});
const keep = (client: McpTestClient) => {
  clients.push(client);
  return client;
};

const AGENT_TOOLS = [
  'list_agents',
  'get_agent',
  'get_agent_capabilities',
  'get_agent_version',
  'list_agent_trigger_activity',
  'create_agent',
  'save_agent_version',
  'restore_agent_version',
  'set_agent_state',
  'start_assignment',
  'message_agent',
  'list_assignments',
  'get_assignment',
  'list_assignment_runs',
  'list_assignment_actions',
  'message_assignment',
  'answer_assignment_question',
  'resolve_assignment_action',
  'stop_assignment',
];
const READS = AGENT_TOOLS.filter((name) => /^(?:list|get)_/.test(name));

/** Calls a tool that must work, and gives back its answer. */
async function ok<T = any>(client: McpTestClient, name: string, args?: Record<string, unknown>) {
  const answer = await client.call<T>(name, args);
  expect(answer.isError, JSON.stringify(answer.body)).toBe(false);
  return answer.body;
}
async function refusal(client: McpTestClient, name: string, args: Record<string, unknown>) {
  const answer = await client.call(name, args);
  expect(answer.isError, JSON.stringify(answer.body)).toBe(true);
  return answer.body;
}

describe('agents over MCP', () => {
  it('has no agent tool and no agents guide while RETAINER_AGENTS is off', async () => {
    const f = await agentClients(db, { off: true });
    const client = keep(await f.mcp(f.w.ada, true));
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).filter((name) => AGENT_TOOLS.includes(name))).toEqual([]);
    expect(JSON.stringify(tools)).not.toContain('get_guide(\\"agents\\")');
    const guide = required(tools.find(({ name }) => name === 'get_guide'));
    expect((guide.inputSchema.properties as { name: { enum: string[] } }).name.enum).toEqual(
      GUIDE_NAMES,
    );
    expect(GUIDE_NAMES).not.toContain('agents');
    const { prompts } = await client.listPrompts();
    expect(prompts.map(({ name }) => name)).not.toContain('agents');
    const briefing = await agentBriefing(f.w.sql)(f.w.caller);
    expect(briefing.guides.map(({ name }) => name)).not.toContain('agents');
  });

  it('offers a tool for every operation, and a guide that names only tools that exist', async () => {
    const f = await agentClients(db);
    const client = keep(await f.mcp(f.w.ada, true));
    const { tools } = await client.listTools();
    const names = tools.map(({ name }) => name);
    expect(names.filter((name) => AGENT_TOOLS.includes(name))).toEqual(AGENT_TOOLS);
    for (const tool of tools.filter(({ name }) => AGENT_TOOLS.includes(name)))
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(READS.includes(tool.name));

    const text = await ok<string>(client, 'get_guide', { name: 'agents' });
    expect(text).toBe(guideText('agents'));
    const known = new Set<string>([
      ...names,
      ...GUIDE_NAMES,
      ...FIELD_TYPES,
      // A Jobs tool, on wherever agents are: both need RETAINER_JOB_ENDING_SECRET.
      'get_job_capabilities',
      // The tools an agent itself is given, a mailbox, a state and an error.
      ...['email_send', 'email_reply', 'resend_inbox', 'needs_you', 'trust_required'],
      ...[
        'whatsapp_send',
        'whatsapp_template_send',
        'address_owned',
        'visit_reminder',
        'assignment_message',
        'phone_call',
        'call_brief_update',
        'dispatch_unconfirmed',
      ],
      // Kinds of triggers, and what blocks one.
      ...['record_change', 'member_access_lost'],
    ]);
    for (const [word] of text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g))
      expect(known.has(word), `the guide names ${word}`).toBe(true);
    // The definition it shows is one the server takes.
    const example = JSON.parse(required(/```json\n([\s\S]+?)\n```/.exec(text)?.[1]));
    example.definition.channels.email.accountId = f.w.definition().channels.email?.accountId;
    expect(await ok(client, 'create_agent', example)).toMatchObject({
      name: 'Visit follow-up',
      state: 'draft',
    });
  });

  it('builds one with code and a trigger, reads the check, and finds out why nothing started', async () => {
    const f = await agentClients(db);
    const { w } = f;
    const client = keep(await f.mcp(w.ada, true));
    const { types, recordTypes } = await ok<AgentCapabilities>(client, 'get_agent_capabilities');
    expect(types).toContain('email_send');
    const guide = await ok<string>(client, 'get_guide', { name: 'agents' });
    const code = required(/```ts\n([\s\S]+?)\n```/.exec(guide)?.[1]);
    const person = required(recordTypes.find(({ name }) => name === 'person'));
    const fieldKey = required(person.fields.find(({ name }) => name === 'jobTitle')).key;
    const booked = {
      name: 'booked',
      on: {
        kind: 'record_change',
        objectTypeId: person.id,
        operation: 'update',
        fieldKey,
        enteredValue: 'Booked',
      },
      do: { routine: 'noteBooking' },
    };
    /** The check, as the code worker makes it. */
    const checks = new AgentChecks(w.sql, { mailboxes: w.mailboxes });
    const check = async () => {
      const claimed = required(await checks.claim(w.workspaceId));
      const types = await codeSurface(w).types(w.workspaceId, claimed.definition);
      const found = await checkAgentCode(claimed.code, types, AbortSignal.timeout(20_000));
      return checks.finish(claimed, found);
    };

    const created = await ok(client, 'create_agent', {
      name: 'Bookings',
      definition: w.definition({ code: `${code}\nconst wrong: string = 5;` }),
    });
    const agentId = created.id as string;
    expect(created.pendingVersion).toMatchObject({ check: 'checking' });
    expect(await refusal(client, 'set_agent_state', { agentId, state: 'on' })).toMatchObject({
      error: { code: 'version_checking' },
    });
    expect(await check()).toBe('failed');
    const { pendingVersion: failed } = await ok(client, 'get_agent', { agentId });
    expect(failed).toMatchObject({
      check: 'failed',
      problems: [{ line: code.split('\n').length + 1, message: expect.stringContaining('string') }],
    });
    expect(await ok(client, 'get_agent_version', { agentId, versionId: failed.id })).toMatchObject({
      check: 'failed',
      number: 1,
      exports: null,
    });

    // The guide's own code passes as it stands.
    const saved = await ok(client, 'save_agent_version', {
      agentId,
      definition: w.definition({ code, triggers: [booked] as never }),
    });
    expect(saved.version).toMatchObject({ live: false, check: 'checking' });
    expect(await check()).toBe('live');
    const on = await ok(client, 'set_agent_state', { agentId, state: 'on' });
    expect(on).toMatchObject({
      pendingVersion: null,
      triggers: [{ name: 'booked', state: 'on', actsFor: { id: w.ada.id, name: w.ada.name } }],
    });

    const dana = (
      await createRecord(w.sql, w.caller, 'person', { name: { first: 'Dana', last: 'L' } })
    ).record.id;
    const book = async () => {
      for (const jobTitle of ['Patient', 'Booked'])
        await patchRecord(w.sql, w.caller, dana, { values: { jobTitle } });
      await w.triggers.process(w.workspaceId);
    };
    vi.stubEnv('RETAINER_AGENTS', 'true');
    onTestFinished(() => void vi.unstubAllEnvs());
    await book();
    await w.owner`update workspace_members set role='viewer' where workspace_id=${w.workspaceId}
      and user_id=${w.ada.id}`;
    await book();
    await w.owner`update workspace_members set role='admin' where workspace_id=${w.workspaceId}
      and user_id=${w.ada.id}`;
    const activity = await ok(client, 'list_agent_trigger_activity', { agentId });
    expect(activity.items).toMatchObject([
      {
        trigger: { name: 'booked' },
        record: { id: dana, label: 'Dana L' },
        result: 'ignored',
        assignmentId: null,
        reason: { code: 'member_access_lost', message: expect.stringContaining('Save or restore') },
      },
      { result: 'started', assignmentId: expect.any(String), reason: null },
    ]);
    const first = await ok(client, 'list_agent_trigger_activity', { agentId, limit: 1 });
    const rest = await ok(client, 'list_agent_trigger_activity', {
      agentId,
      cursor: first.nextCursor,
    });
    expect([...first.items, ...rest.items]).toEqual(activity.items);
    expect((await ok(client, 'get_agent', { agentId })).triggers).toMatchObject([
      { state: 'blocked', blocked: { code: 'member_access_lost' } },
    ]);
  }, 60_000);

  it('builds an agent, runs an assignment to its end, and changes the agent', async () => {
    const f = await agentClients(db);
    const { w } = f;
    const client = keep(await f.mcp(w.ada, true));

    const created = await ok(client, 'create_agent', {
      name: 'Follow-up',
      definition: w.definition(),
    });
    expect(created).toMatchObject({ state: 'draft', actions: expect.arrayContaining(['turn_on']) });
    const agentId = created.id as string;
    // Off, it takes no work, and the error says what to do.
    const start = {
      agentId,
      goal: 'Ask Dana how the visit went.',
      instructions: 'She prefers email in the morning.',
      idempotencyKey: 'visit-1',
    };
    expect(await refusal(client, 'start_assignment', start)).toMatchObject({
      error: { code: 'agent_not_on', details: { actions: ['turn_on'] } },
    });
    expect(await ok(client, 'set_agent_state', { agentId, state: 'on' })).toMatchObject({
      state: 'on',
    });
    expect(await ok(client, 'list_agents')).toMatchObject({
      items: [{ id: agentId, name: 'Follow-up', state: 'on' }],
    });

    const first = await ok(client, 'start_assignment', start);
    expect(first).toMatchObject({ created: true, assignment: { state: 'running' } });
    const assignmentId = first.assignment.id as string;
    // A retry returns the same assignment.
    expect(await ok(client, 'start_assignment', start)).toMatchObject({
      created: false,
      assignment: { id: assignmentId },
    });

    // Run 1 writes to Dana and waits for her reply.
    await w.run(assignmentId, [
      (turn) => {
        expect(turn.context).toContain('She prefers email in the morning.');
        return call('email_send', {
          to: ['dana@example.test'],
          subject: 'Your visit',
          text: 'How did it go?',
        });
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return call('wait', { for: 'reply', note: 'Wrote to Dana.' });
      },
    ]);
    expect(await ok(client, 'get_assignment', { assignmentId })).toMatchObject({
      state: 'waiting',
      agentName: 'Follow-up',
    });

    // Her reply wakes it, and it asks the member.
    const sent = required(w.mail.accepted[0]);
    await w.deliver({
      threadId: sent.threadId,
      from: 'dana@example.test',
      text: 'Good, but can I get a refund?',
    });
    await w.run(assignmentId, [
      (turn) => {
        expect(turn.context).toContain('can I get a refund?');
        return call('ask', { question: 'Refund Dana?', options: ['Yes', 'No'] });
      },
    ]);
    const asking = await ok(client, 'get_assignment', { assignmentId });
    expect(asking).toMatchObject({
      state: 'needs_you',
      openItems: { questions: [{ question: 'Refund Dana?', options: ['Yes', 'No'] }] },
    });
    const questionId = asking.openItems.questions[0].id as string;
    expect(
      await refusal(client, 'answer_assignment_question', {
        assignmentId,
        questionId,
        answer: { option: 'Maybe' },
      }),
    ).toMatchObject({ error: { code: 'invalid_input', details: { options: ['Yes', 'No'] } } });
    await ok(client, 'answer_assignment_question', {
      assignmentId,
      questionId,
      answer: { option: 'Yes' },
    });
    await ok(client, 'message_assignment', {
      assignmentId,
      text: 'Refunds take three days.',
      idempotencyKey: 'note-1',
    });
    await w.run(assignmentId, [
      (turn) => {
        expect(turn.context).toContain('Refunds take three days.');
        return finish('Dana gets a refund.');
      },
    ]);
    expect(await ok(client, 'list_assignments', { agentId })).toMatchObject({
      items: [{ id: assignmentId, state: 'done', outcome: 'Dana gets a refund.' }],
    });

    // What it did, and how to page through it.
    const runs = await ok(client, 'list_assignment_runs', { assignmentId, limit: 2 });
    expect(runs.items.map((run: { number: number }) => run.number)).toEqual([3, 2]);
    const older = await ok(client, 'list_assignment_runs', {
      assignmentId,
      cursor: runs.nextCursor,
    });
    expect(older.items.map((run: { number: number }) => run.number)).toEqual([1]);
    const actions = await ok(client, 'list_assignment_actions', { assignmentId });
    expect(actions.items.map((action: { tool: string }) => action.tool).reverse()).toEqual([
      'email_send',
      'wait',
      'ask',
      'finish',
    ]);

    // A change runs at once, and its undo goes back.
    const saved = await ok(client, 'save_agent_version', {
      agentId,
      definition: w.definition({ instructions: 'Write in one sentence.' }),
    });
    expect(saved).toMatchObject({
      agent: { definition: { instructions: 'Write in one sentence.' } },
      undo: { versionId: created.versionId },
    });
    expect(
      await ok(client, 'restore_agent_version', { agentId, versionId: saved.undo.versionId }),
    ).toMatchObject({ definition: { instructions: w.definition().instructions } });
  });

  it('settles an unknown send, stops an assignment and archives an agent', async () => {
    const f = await agentClients(db);
    const { w } = f;
    const client = keep(await f.mcp(w.ada, true));
    const agentId = (await w.agent()).id;
    const started = await ok(client, 'message_agent', {
      agentId,
      text: 'Write to Dana.',
      idempotencyKey: 'dana-1',
    });
    const assignmentId = started.assignment.id as string;
    w.mail.mode = 'lose';
    await w.run(assignmentId, [
      call('email_send', { to: ['dana@example.test'], subject: 'Hello', text: 'Hello Dana.' }),
      call('ask', { question: 'Did it arrive?' }),
    ]);
    const { openItems } = await ok(client, 'get_assignment', { assignmentId });
    expect(openItems.unknownActions).toHaveLength(1);
    const actionId = openItems.unknownActions[0].id as string;
    expect(
      await ok(client, 'resolve_assignment_action', {
        assignmentId,
        actionId,
        outcome: 'done',
        note: 'It is in the Sent folder.',
      }),
    ).toEqual({ actionId, status: 'done' });

    expect(await ok(client, 'stop_assignment', { assignmentId })).toMatchObject({
      state: 'stopped',
    });
    expect(
      await refusal(client, 'message_assignment', {
        assignmentId,
        text: 'Go on.',
        idempotencyKey: 'late',
      }),
    ).toHaveProperty('error.code');
    expect(await ok(client, 'set_agent_state', { agentId, state: 'archived' })).toMatchObject({
      state: 'archived',
    });
  });

  it('lets a connection its person does not trust read, and says how to let it act', async () => {
    const f = await agentClients(db);
    const agentId = (await f.w.agent()).id;
    const client = keep(await f.mcp(f.w.ada, false));
    expect(await ok(client, 'get_agent', { agentId })).toMatchObject({ name: 'Follow-up' });
    expect(await refusal(client, 'set_agent_state', { agentId, state: 'paused' })).toMatchObject({
      error: { code: 'trust_required' },
    });
    expect(await ok(client, 'get_agent', { agentId })).toMatchObject({ state: 'on' });
  });

  it('refuses a wrong shape before it reaches the service', async () => {
    const f = await agentClients(db);
    const client = keep(await f.mcp(f.w.ada, true));
    const bad = await client.call<string>('create_agent', {
      name: 'Bad',
      definition: { ...f.w.definition(), limits: { days: 1 } },
    });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.body)).toMatch(/runs/);
    expect(JSON.stringify(bad.body)).not.toContain('internal');
  });
});
