import { randomUUID } from 'node:crypto';
import { checkAgentCode } from '@retainer/runner/agent';
import type { AgentDefinition } from '@retainer/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindAgentAccounts } from '../../src/agents/definition.js';
import { extensionMailboxes, senderAddress } from '../../src/agents/mail.js';
import { jobRules } from '../../src/agents/rules.js';
import { AgentRuntime } from '../../src/agents/runtime.js';
import { Agents } from '../../src/agents/service.js';
import { codeSurface } from '../../src/agents/surface.js';
import { AgentTriggers } from '../../src/agents/triggers.js';
import { AgentChecks } from '../../src/agents/versions.js';
import { AssignmentEngine } from '../../src/assignment-runtime/engine.js';
import { promptingDelivery } from '../../src/assignment-runtime/rules.js';
import type { Caller } from '../../src/caller.js';
import { agentToolHost } from '../../src/mcp/agent-tools.js';
import { createRecord } from '../../src/records/service.js';
import { repeated, required } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';
import { addMember } from '../helpers/members.js';
import { DOMAIN, resendDeployment } from '../helpers/resend-inbox.js';

/** New email that starts an agent's work, through the real import (docs/specs/agents-rebuild-step-2.md §8.3). */
const db = useTestDatabase();
beforeEach(() => {
  vi.stubEnv('RESEND_INBOX_API_KEY', 'team-key');
  vi.stubEnv('RETAINER_AGENTS', 'true');
});
afterEach(() => vi.unstubAllEnvs());

const DANA = 'dana@example.com';

async function world() {
  const d = await resendDeployment(db);
  const w = await d.workspace(`Clinic ${randomUUID().slice(0, 8)}`);
  await w.drain();
  const workspaceId = w.workspace.id;
  const ada = await addMember(db.owner, workspaceId, 'Ada Admin', 'admin');
  const caller: Caller = {
    workspaceId,
    actor: { type: 'user', id: ada.id, name: ada.name },
    userId: ada.id,
    scopes: ['admin', 'read', 'write', 'schema:write'],
  };
  const { sql } = d.app;
  const mailboxes = extensionMailboxes(sql, d.catalog.runtime, d.queue);
  const agents = new Agents(sql, mailboxes);
  const triggers = new AgentTriggers(sql, mailboxes);
  const engine = new AssignmentEngine(sql, {
    bindMailbox: bindAgentAccounts(mailboxes),
    rules: jobRules,
  });
  const runtime = new AgentRuntime({ sql, engine, mailboxes });
  const definition = (changes: Partial<AgentDefinition> = {}): AgentDefinition => ({
    instructions: 'You answer the clinic’s email.',
    tools: ['email_reply'],
    channels: { email: { provider: 'resend_inbox', accountId: w.id } },
    limits: { days: 30, runs: 20, sends: 5, modelUsd: 5 },
    triggers: [
      { name: 'new_email', on: { kind: 'email' }, do: { start: { goal: 'Answer the email.' } } },
    ],
    ...changes,
  });
  const draft = async (name = 'Front desk', changes: Partial<AgentDefinition> = {}) =>
    (await agents.create(caller, { name, definition: definition(changes) })).id;
  /** On since a minute ago, or `at`, by the mailbox's clock. The database's is another one. */
  const turnOn = async (id: string, at = new Date(Date.now() - 60_000)) => {
    const agent = await agents.setState(caller, id, { state: 'on' });
    await db.owner`update agent_triggers set enabled_at=${at}
      where agent_id=${id}`;
    return agent;
  };
  const address = `${w.workspace.slug}@${DOMAIN}`;
  const inbox = required(await w.kvInbox()).id;
  const receive = (
    text: string,
    thread?: string,
    direction: 'inbound' | 'outbound' = 'inbound',
    at = new Date(),
  ) =>
    d.resend.deliver(
      inbox,
      {
        direction,
        from: direction === 'inbound' ? `Dana Levi <${DANA}>` : address,
        to: [direction === 'inbound' ? address : DANA],
        cc: [],
        reply_to: [],
        subject: 'A question',
        text,
        html: null,
        attachments: [],
        received_at: at.toISOString(),
      },
      thread,
    );
  const assignments = (planId: string) =>
    db.owner<{ id: string; about_id: string | null; state: string }[]>`
      select id,about_id,state from assignments where agent_id=${planId} order by started_at,id`;
  const events = (jobId: string) =>
    db.owner<{ kind: string; payload: Record<string, unknown> }[]>`
      select kind,payload from assignment_inbox where assignment_id=${jobId} order by seq`;
  const process = () => triggers.process(workspaceId);
  /** Opens the next run and returns the prompt the model would get. */
  const prompt = async (id: string) => {
    const { lease } = required(await engine.claim(workspaceId, id));
    const load = await runtime.load(lease);
    if ('pending' in load && load.pending) throw new Error('unexpected pending load');
    return (load as { context: string }).context;
  };
  return {
    ...d,
    ...w,
    imported: w.events,
    sql,
    caller,
    agents,
    triggers,
    mailboxes,
    workspaceId,
    definition,
    draft,
    turnOn,
    address,
    receive,
    assignments,
    events,
    process,
    prompt,
    engine,
    runtime,
  };
}

describe('a new email', () => {
  it('starts one assignment about its sender, which owns the thread', async () => {
    const w = await world();
    const dana = (
      await createRecord(w.sql, w.caller, 'person', {
        name: { first: 'Dana', last: 'Levi' },
        emails: DANA,
      })
    ).record.id;
    const agent = await w.turnOn(await w.draft());
    const { thread } = w.receive('Are you open on Friday?');
    w.receive('And on Sunday?', thread);
    await w.poll();
    const other = new AgentTriggers(w.sql, w.mailboxes);
    await Promise.all([w.process(), other.process(w.workspaceId)]);
    await w.process();
    const [job, ...more] = await w.assignments(agent.id);
    expect(more).toEqual([]);
    expect(job?.about_id).toBe(dana);
    const id = required(job).id;
    expect((await w.events(id)).map((event) => event.kind)).toEqual(['start', 'message']);
    // A person wrote, so the answer does not wait for the gap between messages.
    const [begun] = await w.events(id);
    expect(promptingDelivery('start', required(begun).payload)).toBe(true);

    // A later email on the thread goes to its owner, in the import.
    w.receive('Never mind.', thread);
    await w.poll();
    expect(await w.events(id)).toHaveLength(3);
    expect(await w.assignments(agent.id)).toHaveLength(1);
    const context = await w.prompt(id);
    for (const text of ['Are you open on Friday?', 'And on Sunday?', 'Never mind.'])
      expect(context).toContain(text);

    // Once it ended, the next email starts one that takes the thread over.
    await w.agents.stop(w.caller, id);
    w.receive('One more question.', thread);
    await w.poll();
    await w.process();
    const [, next] = await w.assignments(agent.id);
    const [row] =
      await db.owner`select assignment_id from assignment_threads where workspace_id=${w.workspaceId}
      and provider_thread_id=${thread}`;
    expect(row).toMatchObject({ assignment_id: required(next).id });
  });

  it('starts once when it is delivered twice', async () => {
    const w = await world();
    const agent = await w.turnOn(await w.draft());
    w.receive('Hello');
    await w.poll();
    await w.process();
    const [job] = await w.assignments(agent.id);
    await w.agents.stop(w.caller, required(job).id);
    // Captured a second time, after the first start committed and ended.
    await db.owner`insert into agent_trigger_occurrences(workspace_id,agent_id,version_id,trigger_id,
        trigger_ids,key_mode,event_id,cause,cause_depth)
      select workspace_id,agent_id,version_id,trigger_id,trigger_ids,key_mode,event_id,cause,cause_depth
      from agent_trigger_occurrences where agent_id=${agent.id}`;
    await w.process();
    expect(await w.assignments(agent.id)).toHaveLength(1);
  });

  it('starts nothing when it is older than the trigger, or was sent from the inbox', async () => {
    const w = await world();
    const id = await w.draft();
    w.receive('From before');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await w.turnOn(id, new Date());
    w.receive('Sent by a person', undefined, 'outbound');
    await w.poll();
    await w.process();
    expect(await w.imported()).toHaveLength(2);
    expect(await w.assignments(id)).toEqual([]);
  });

  it('starts nothing with the flag off, also after it is on again', async () => {
    const w = await world();
    const agent = await w.turnOn(await w.draft());
    vi.stubEnv('RETAINER_AGENTS', 'false');
    w.receive('While it was off');
    await w.poll();
    vi.stubEnv('RETAINER_AGENTS', 'true');
    await w.process();
    expect(await w.assignments(agent.id)).toEqual([]);
    w.receive('Now it is on');
    await w.poll();
    await w.process();
    expect(await w.assignments(agent.id)).toHaveLength(1);
  });
});

describe('an inbox that was uninstalled', () => {
  it('starts nothing for what it received meanwhile, and works for what comes after', async () => {
    const w = await world();
    const agent = await w.turnOn(await w.draft(), new Date(Date.now() - 3_600_000));
    expect((await w.change('uninstall')).status).toBe(200);
    await w.drain();
    // The mailbox's clock and the database's differ a little, so it came well before.
    w.receive('While it was away', undefined, 'inbound', new Date(Date.now() - 600_000));
    expect((await w.install(w.address)).status).toBe(201);
    await w.drain();
    await w.poll();
    await w.process();
    expect(await w.imported()).toHaveLength(1);
    expect(await w.assignments(agent.id)).toEqual([]);
    w.receive('Now it is back', undefined, 'inbound', new Date(Date.now() + 60_000));
    await w.poll();
    await w.process();
    expect(await w.assignments(agent.id)).toHaveLength(1);
  });

  it('keeps what an inbox that was only disabled received', async () => {
    const w = await world();
    const agent = await w.turnOn(await w.draft(), new Date(Date.now() - 3_600_000));
    expect((await w.change('disable')).status).toBe(200);
    w.receive('While it was off', undefined, 'inbound', new Date(Date.now() - 600_000));
    expect((await w.change('enable')).status).toBe(200);
    await w.drain();
    await w.poll();
    await w.process();
    expect(await w.assignments(agent.id)).toHaveLength(1);
  });
});

it('shows an email once, before the mailbox lists it and after', async () => {
  const w = await world();
  const agent = await w.turnOn(
    await w.draft('Front desk', { tools: ['email_reply', 'email_send'] }),
  );
  const { thread } = w.receive('Are you open on Friday?');
  await w.poll();
  await w.process();
  const id = required((await w.assignments(agent.id))[0]).id;
  const list = async () => (await w.agents.conversations(w.caller, agent.id)).items;
  const read = (key: string) => w.agents.conversation(w.caller, agent.id, key);
  const [asked] = await list();
  expect(asked).toMatchObject({
    channel: 'email',
    direction: 'in',
    person: { address: DANA },
    excerpt: 'Are you open on Friday?',
    assignment: { id, goal: 'Answer the email.' },
    state: null,
  });

  const { lease } = required(await w.engine.claim(w.workspaceId, id));
  const load = await repeated(() => w.runtime.load(lease));
  if (load.ended) throw new Error('expected a run');
  const replyTo = required(/replyTo ([0-9a-f-]{36})/.exec(required(load.context))?.[1]);
  const saved = await w.runtime.save(lease, {
    number: load.nextNumber,
    calls: [
      { tool: 'email_reply', input: { replyTo, text: 'We are.' } },
      {
        tool: 'email_send',
        input: { to: ['lee@example.com'], subject: 'Friday', text: 'Please open on Friday.' },
      },
    ],
    seq: load.seq,
    usage: { model: 'claude-sonnet-5-6', inputTokens: 10, outputTokens: 10 },
  });
  if (saved.ended) throw new Error('expected two calls');
  for (const { actionId } of saved.calls) {
    let carrying = true;
    const sent = repeated(() => w.runtime.carry(lease, actionId)).finally(() => {
      carrying = false;
    });
    while (carrying) {
      await w.drainTools();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(JSON.stringify((await sent).output)).not.toContain('error');
  }
  const before = await list();
  expect(before).toMatchObject([
    { person: { address: 'lee@example.com' }, excerpt: 'Please open on Friday.', state: 'sent' },
    { key: required(asked).key, direction: 'out', excerpt: 'We are.', state: 'sent' },
  ]);
  const messages = async (key: string) =>
    (await read(key)).items.map(({ direction, text }) => [direction, text]);
  const said = [
    ['in', 'Are you open on Friday?'],
    ['out', 'We are.'],
  ];
  expect(await messages(required(asked).key)).toEqual(said);

  // The mailbox lists what was sent, and the first person writes again.
  w.receive('Thank you.', thread);
  await w.poll();
  await w.process();
  expect(await messages(required(asked).key)).toEqual([...said, ['in', 'Thank you.']]);
  const after = await list();
  expect(after).toHaveLength(2);
  expect(after.find(({ person }) => person.address === 'lee@example.com')?.eventId).toBeTruthy();
  // The key it was first listed by still finds it.
  for (const key of [required(before[0]).key, required(after[1]).key])
    expect(await messages(key)).toEqual([['out', 'Please open on Friday.']]);
  const first = await w.agents.conversation(w.caller, agent.id, required(asked).key, { limit: 2 });
  expect(first.items.map(({ text }) => text)).toEqual(['We are.', 'Thank you.']);
  const rest = await w.agents.conversation(w.caller, agent.id, required(asked).key, {
    limit: 2,
    cursor: required(first.nextCursor),
  });
  expect(rest).toMatchObject({ items: [{ text: 'Are you open on Friday?' }], nextCursor: null });
});

describe('the email trigger of a workspace', () => {
  it('belongs to one of two agents turned on together, and the other is told which', async () => {
    const w = await world();
    const ids = [await w.draft('Front desk'), await w.draft('Night desk')];
    const results = await Promise.allSettled(ids.map((id) => w.turnOn(id)));
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    const lost = results.find((result) => result.status === 'rejected');
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(lost?.reason).toMatchObject({
      code: 'email_trigger_taken',
      message: expect.stringContaining(winner === 0 ? 'Front desk' : 'Night desk'),
    });
    const loser = required(ids[1 - winner]);
    expect((await w.agents.get(w.caller, loser)).state).toBe('draft');

    // A pause keeps it, archiving gives it up.
    await w.agents.setState(w.caller, required(ids[winner]), { state: 'paused' });
    await expect(w.turnOn(loser)).rejects.toMatchObject({ code: 'email_trigger_taken' });
    await w.agents.setState(w.caller, required(ids[winner]), { state: 'archived' });
    expect((await w.turnOn(loser)).triggers).toMatchObject([{ state: 'on' }]);
  });

  it('is refused by the check when another agent took it meanwhile', async () => {
    const w = await world();
    const code = "export async function context(ctx: Ctx) { return 'Open until six.'; }";
    const late = await w.turnOn(await w.draft('Night desk', { triggers: [] }));
    const saved = await w.agents.saveVersion(w.caller, late.id, {
      definition: w.definition({ code }),
    });
    await w.turnOn(await w.draft('Front desk'));
    const checks = new AgentChecks(w.sql, { mailboxes: w.mailboxes });
    const claimed = required(await checks.claim(w.workspaceId, saved.version.id));
    const surface = codeSurface({ sql: w.sql, host: agentToolHost(w.sql, {}) });
    const types = await surface.types(w.workspaceId, claimed.definition);
    const found = await checkAgentCode(claimed.code, types, AbortSignal.timeout(20_000));
    expect(await checks.finish(claimed, found)).toBe('failed');
    const now = await w.agents.get(w.caller, late.id);
    expect(now).toMatchObject({
      state: 'on',
      triggers: [],
      pendingVersion: {
        check: 'failed',
        problems: [{ code: 'email_trigger_taken', message: expect.stringContaining('Front desk') }],
      },
    });
    expect(now.definition?.code).toBeUndefined();
  }, 30_000);
});

it('reads the sender from the header of an imported email', () => {
  expect(senderAddress('From: Dana <Dana@Example.com>\nTo: a@b.test\n\nFrom: x@y.test')).toBe(DANA);
  expect(senderAddress('From: dana@example.com\n\nHi')).toBe(DANA);
  expect(senderAddress('To: a@b.test\n\nFrom: x@y.test')).toBeUndefined();
});
