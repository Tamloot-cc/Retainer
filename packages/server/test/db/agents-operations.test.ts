import { randomUUID } from 'node:crypto';
import {
  agentDefinitionSchema,
  automationListInput,
  JOB_RUNNER_FUNCTION_ID,
  JOB_RUNNER_REGISTRATION_ID,
  storedAgentDefinitionSchema,
} from '@retainer/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extensionMailboxes } from '../../src/agents/mail.js';
import { createApiKey } from '../../src/auth/keys.js';
import { loadConfig } from '../../src/config.js';
import { inWorkspace } from '../../src/db/tx.js';
import {
  agentCodeWorkerFrom,
  agentRunDriver,
  agentsFrom,
} from '../../src/extension-control/agents.js';
import { parseExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import { listAutomations } from '../../src/reads/automations.js';
import { JobReads } from '../../src/reads/jobs.js';
import { createRecord } from '../../src/records/service.js';
import { agentWorld, call, finish, required } from '../helpers/agents.js';
import { startTestApp } from '../helpers/app.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';
import { addMember } from '../helpers/members.js';
import { testRunTokens } from '../helpers/model.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db?.drop();
});

const code = (error: unknown) => (error as { code?: string } | null)?.code;
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => 'accepted',
    (error: unknown) => code(error) ?? String(error),
  );

it.each(['lambda', 'launcher'])(
  'turns off only code where the %s that runs it is not set up',
  async (RETAINER_EXTENSION_DRIVER) => {
    const digest = 'a'.repeat(64);
    const config = loadConfig({
      DATABASE_URL: db.url,
      RETAINER_AGENTS: 'true',
      RETAINER_JOB_ENDING_SECRET: 'job-ending-test-secret-at-least-32-bytes',
      RETAINER_EXTENSION_DRIVER,
      RETAINER_EXTENSION_EXECUTABLES: JSON.stringify([
        {
          registrationId: JOB_RUNNER_REGISTRATION_ID,
          functionId: JOB_RUNNER_FUNCTION_ID,
          releaseDigest: digest,
          handlerDigest: digest,
          packageDigest: digest,
          runtimeVersion: 'node24',
          driverTarget: 'runner',
        },
      ]),
    });
    const { tokens } = await testRunTokens();
    expect(
      agentCodeWorkerFrom(config, db.owner, db.owner, parseExtensionCatalog('[]').runtime, tokens),
    ).toBeDefined();
  },
);

describe('managing an agent', () => {
  it('starts as a draft, takes assignments once it is on, and names what may be done next', async () => {
    const w = await agentWorld(db);
    const draft = await w.agents.create(w.caller, {
      name: 'Follow-up',
      description: 'Follows up after a visit.',
      definition: w.definition(),
    });
    expect(draft).toMatchObject({
      name: 'Follow-up',
      state: 'draft',
      versionNumber: 1,
      mailbox: { provider: 'resend_inbox' },
      actions: ['turn_on', 'archive', 'save_version', 'test'],
    });
    expect(await refusal(w.start(draft.id))).toBe('agent_not_on');
    expect(await refusal(w.agents.setState(w.caller, draft.id, { state: 'paused' }))).toBe(
      'agent_not_on',
    );

    const on = await w.agents.setState(w.caller, draft.id, { state: 'on' });
    expect(on).toMatchObject({ state: 'on' });
    expect(on.actions).toContain('start_assignment');
    const listed = await w.agents.list(w.caller);
    expect(listed.items.map((agent) => [agent.id, agent.name, agent.state])).toEqual([
      [draft.id, 'Follow-up', 'on'],
    ]);
    expect((await w.agents.get(w.caller, draft.id)).definition).toMatchObject({
      instructions: 'You follow up with patients of the clinic.',
    });
  });

  it('runs a saved version at the next run, and the undo runs the one before', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const id = await w.start(agent.id);
    const first = await w.run(id, [
      (turn) => {
        expect(turn.system).toContain('You follow up with patients of the clinic.');
        return call('wakeup_set', { inMinutes: 60, reason: 'Look again.' });
      },
      () => call('wait', { for: 'wakeup', note: 'Later.' }),
    ]);
    expect(first.ended.state).toBe('waiting');

    const saved = await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition({ instructions: 'You write only in the morning.' }),
    });
    expect(saved.agent).toMatchObject({ versionNumber: 2, name: 'Follow-up', state: 'on' });
    expect(saved.undo).toEqual({ versionId: agent.versionId });

    await w.agents.messageAssignment(w.caller, id, {
      text: 'Any news?',
      idempotencyKey: randomUUID(),
    });
    const second = await w.run(id, [
      (turn) => {
        expect(turn.system).toContain('You write only in the morning.');
        expect(turn.context).toContain('Any news?');
        return call('wait', { for: 'wakeup', note: 'Still later.' });
      },
    ]);
    expect(second.ended.state).toBe('waiting');

    const restored = await w.agents.restoreVersion(
      w.caller,
      agent.id,
      required(saved.undo).versionId,
    );
    expect(restored).toMatchObject({ versionId: agent.versionId, versionNumber: 1 });
    await w.agents.messageAssignment(w.caller, id, {
      text: 'And now?',
      idempotencyKey: randomUUID(),
    });
    const third = await w.run(id, [
      (turn) => {
        expect(turn.system).toContain('You follow up with patients of the clinic.');
        return finish();
      },
    ]);
    expect(third.ended.state).toBe('done');
    expect(await refusal(w.agents.restoreVersion(w.caller, agent.id, randomUUID()))).toBe(
      'not_found',
    );
  });

  it.each(['save', 'restore'])(
    'wakes a failed assignment on %s and counts only its new run',
    async (change) => {
      const w = await agentWorld(db);
      const agent = await w.agent();
      const id = await w.start(agent.id, { goal: 'Take notes.' });
      if (change === 'restore')
        await w.agents.saveVersion(w.caller, agent.id, {
          definition: { ...w.definition(), instructions: 'Try again.' },
        });
      // The model's request fails after one answer whose call was carried out.
      const session = required(await w.claim(id));
      await session.open();
      await session.answer(call('notes_update', { notes: 'First.' }));
      await w.engine.fail(session.lease, 'model_failed');
      // The run uses up its attempts and ends as failed.
      for (;;) {
        const [open] =
          await w.owner`select 1 from job_runs where job_id=${id} and state='retry_due'`;
        if (!open) break;
        await w.owner`update jobs set next_run_at=clock_timestamp(),retry_after=null where id=${id}`;
        await w.engine.fail(required(await w.claim(id)).lease, 'model_failed');
      }
      expect((await w.agents.getAssignment(w.caller, id)).limits.runsUsed).toBe(0);
      if (change === 'restore')
        await w.agents.restoreVersion(w.caller, agent.id, required(agent.versionId));
      else
        await w.agents.saveVersion(w.caller, agent.id, {
          definition: { ...w.definition(), instructions: 'Finish at once.' },
        });
      const next = required(await w.claim(id));
      await next.open();
      if (next.load.ended || next.load.pending)
        throw new Error('Expected the corrected version to run');
      expect(next.load.system).toContain(
        change === 'restore' ? 'You follow up with patients of the clinic.' : 'Finish at once.',
      );
      expect(JSON.stringify(next.load.context)).toContain('Used so far: 1 of');
      expect((await w.agents.getAssignment(w.caller, id)).limits.runsUsed).toBe(1);
    },
  );

  it('stops the live assignments of an archived agent, and takes no more', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const live = await w.start(agent.id);
    const waiting = await w.start(agent.id);
    await w.run(waiting, [
      () => call('wakeup_set', { inMinutes: 60, reason: 'Look again.' }),
      () => call('wait', { for: 'wakeup', note: 'Later.' }),
    ]);

    const archived = await w.agents.setState(w.caller, agent.id, { state: 'archived' });
    expect(archived).toMatchObject({ state: 'archived', actions: [] });
    for (const id of [live, waiting])
      expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
        state: 'stopped',
        reason: 'agent_archived',
        actions: [],
      });
    expect(await w.claim(live)).toBeUndefined();
    expect(await refusal(w.start(agent.id))).toBe('agent_archived');
    expect(await refusal(w.agents.setState(w.caller, agent.id, { state: 'on' }))).toBe(
      'agent_archived',
    );
    expect(
      await refusal(w.agents.saveVersion(w.caller, agent.id, { definition: w.definition() })),
    ).toBe('agent_archived');
  });

  it('requires the workspace Resend inbox for email tools', async () => {
    const w = await agentWorld(db);
    const { channels: _channels, ...withoutMailbox } = w.definition();
    expect(
      await refusal(
        w.agents.create(w.caller, {
          name: 'No mailbox',
          definition: { ...withoutMailbox, channels: {} },
        }),
      ),
    ).toBe('mailbox_required');
    expect(
      agentDefinitionSchema.safeParse({
        ...w.definition(),
        channels: { email: { provider: 'gmail', accountId: randomUUID() } },
      }).success,
    ).toBe(false);
    const legacy = w.definition({
      tools: [],
      extensionTools: [{ installationId: randomUUID(), name: 'web_search' }],
    });
    expect(storedAgentDefinitionSchema.parse(legacy).extensionTools).toEqual(legacy.extensionTools);
    expect(agentDefinitionSchema.safeParse(legacy).success).toBe(false);
    const made = await w.agents.create(w.caller, { name: 'Workspace', definition: w.definition() });
    await w.agents.saveVersion(w.caller, made.id, {
      definition: w.definition({ channels: {}, tools: ['search'] }),
    });
    expect(
      await w.agents.restoreVersion(w.callerOf(w.eve), made.id, required(made.versionId)),
    ).toMatchObject({ mailbox: { provider: 'resend_inbox' } });
  });
});

describe('who may do what', () => {
  it('lets an Editor create, start, message and stop, and a Viewer only read', async () => {
    const w = await agentWorld(db);
    const editor = w.callerOf(w.eve);
    const viewer = w.callerOf(await addMember(w.owner, w.workspaceId, 'Vic Viewer', 'viewer'));

    const created = await w.agents.create(editor, { name: 'By Eve', definition: w.definition() });
    await w.agents.setState(editor, created.id, { state: 'on' });
    const { assignment } = await w.agents.start(editor, created.id, {
      goal: 'Follow up.',
      idempotencyKey: randomUUID(),
    });
    expect(assignment.startedBy).toMatchObject({ id: w.eve.id, name: 'Eve Editor' });

    expect((await w.agents.list(viewer)).items).toHaveLength(1);
    expect(await w.agents.getAssignment(viewer, assignment.id)).toMatchObject({
      id: assignment.id,
    });
    const refused = [
      () => w.agents.create(viewer, { name: 'By Vic', definition: w.definition() }),
      () => w.agents.setState(viewer, created.id, { state: 'paused' }),
      () => w.agents.start(viewer, created.id, { goal: 'Go.', idempotencyKey: randomUUID() }),
      () =>
        w.agents.messageAssignment(viewer, assignment.id, {
          text: 'Hi',
          idempotencyKey: randomUUID(),
        }),
      () => w.agents.stop(viewer, assignment.id),
    ];
    for (const attempt of refused) expect(await refusal(attempt())).toBe('forbidden');

    expect(await w.agents.stop(editor, assignment.id)).toMatchObject({ state: 'stopped' });
  });
});

describe('starting and messaging', () => {
  it('starts one assignment for a repeated key, also when both arrive at once', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const input = { goal: 'Follow up with Dana.', idempotencyKey: randomUUID() };
    const receipts = await Promise.all([
      w.agents.start(w.caller, agent.id, input),
      w.agents.start(w.caller, agent.id, input),
      w.agents.start(w.caller, agent.id, input),
    ]);
    expect(new Set(receipts.map((receipt) => receipt.assignment.id)).size).toBe(1);
    expect(receipts.filter((receipt) => receipt.created)).toHaveLength(1);
    expect((await w.agents.listAssignments(w.caller, { agent: agent.id })).items).toHaveLength(1);
    // The same key with another goal is not the same request.
    expect(
      await refusal(w.agents.start(w.caller, agent.id, { ...input, goal: 'Something else.' })),
    ).not.toBe('accepted');
  });

  it('starts an assignment from a message to the agent, with the message as its goal', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const message = { text: 'Find out why Dana cancelled.', idempotencyKey: randomUUID() };
    const receipt = await w.agents.messageAgent(w.caller, agent.id, message);
    expect(receipt).toMatchObject({
      created: true,
      assignment: {
        goal: 'Find out why Dana cancelled.',
        agentName: 'Follow-up',
        state: 'running',
      },
    });
    expect(await w.agents.messageAgent(w.caller, agent.id, message)).toMatchObject({
      created: false,
      assignment: { id: receipt.assignment.id },
    });
  });

  it('is due at once when started or told something, and not while it only waits', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id);
    const due = async () => (await w.job(id)).next_run_at;
    expect(await due()).not.toBeNull();

    await w.run(id, [
      () => call('wakeup_set', { inMinutes: 3 * 24 * 60, reason: 'No reply yet.' }),
      () => call('wait', { for: 'wakeup', note: 'Waiting.' }),
    ]);
    // Waiting on the wake-up alone: nothing to run until it fires.
    expect(await due()).toBeNull();
    const detail = await w.agents.getAssignment(w.caller, id);
    const wakeAt = Date.parse(required(detail.nextWake).at);
    expect(Math.abs(wakeAt - (Date.now() + 3 * 86_400_000))).toBeLessThan(120_000);
    expect(await w.claim(id)).toBeUndefined();

    await w.agents.messageAssignment(w.caller, id, { text: 'News?', idempotencyKey: randomUUID() });
    expect(required(await due()).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    const session = required(await w.claim(id));
    // Claimed: it is running, so nothing is due.
    expect(await due()).toBeNull();
    await session.open();
    await session.answer(finish());
    expect(await due()).toBeNull();
  });
});

describe('REST', () => {
  it('has no agent routes while RETAINER_AGENTS is off', async () => {
    const app = startTestApp(db);
    const { keys } = await app.setupWorkspace(
      { name: 'Off' },
      { bot: { actor: { type: 'agent', id: 'bot' }, scopes: ['read', 'write'] } },
    );
    for (const path of ['/v1/agents', `/v1/assignments/${randomUUID()}`])
      expect((await app.request(path, { key: keys.bot })).status).toBe(404);
    // No run route either: the path falls to the API's own credential check.
    const run = await app.request('/v1/assignments/runtime/load', {
      method: 'POST',
      key: keys.bot,
    });
    expect(run.status).toBe(404);
  });

  it('serves the operations with names beside IDs, by the credential’s scopes', async () => {
    const w = await agentWorld(db);
    const { tokens } = await testRunTokens();
    const app = startTestApp(db, {
      agents: { service: w.agents, runtime: () => w.runtime },
      runTokens: tokens,
    });
    const key = async (scopes: ('read' | 'write')[]) =>
      (
        await createApiKey(db.owner, {
          workspace: w.workspaceId,
          name: scopes.join('+'),
          actor: { type: 'agent', id: `bot-${scopes.length}` },
          scopes,
        })
      ).key;
    const reader = await key(['read']);
    const writer = await key(['read', 'write']);

    const person = (
      await createRecord(w.sql, w.caller, 'person', { name: { first: 'Dana', last: 'Levi' } })
    ).id;
    const agent = await w.agent();
    const id = await w.start(agent.id, { about: person });
    await w.run(id, [
      () => call('notes_update', { notes: 'Dana prefers email.' }),
      () => call('ask', { question: 'Offer a visit?', options: ['Yes', 'No'] }),
    ]);

    const agents = await app.request('/v1/agents', { key: reader });
    expect(agents.status).toBe(200);
    expect(agents.body.items).toMatchObject([{ id: agent.id, name: 'Follow-up', state: 'on' }]);
    expect((await app.request(`/v1/agents/${agent.id}`, { key: reader })).body).toMatchObject({
      definition: { instructions: 'You follow up with patients of the clinic.' },
      // A key that only reads is offered nothing to do.
      actions: [],
    });
    const listed = await app.request(`/v1/assignments?agent=${agent.id}`, { key: reader });
    expect(listed.body.items).toMatchObject([{ id, agentName: 'Follow-up' }]);

    const detail = await app.request(`/v1/assignments/${id}`, { key: reader });
    expect(detail.body).toMatchObject({
      state: 'needs_you',
      agentId: agent.id,
      agentName: 'Follow-up',
      about: { id: person, label: 'Dana Levi' },
      startedBy: { id: w.ada.id, name: 'Ada Admin' },
      notes: 'Dana prefers email.',
      openItems: {
        questions: [
          {
            question: 'Offer a visit?',
            options: ['Yes', 'No'],
            recipient: { id: w.ada.id, name: 'Ada Admin' },
          },
        ],
      },
      actions: [],
    });
    const runs = await app.request(`/v1/assignments/${id}/runs`, { key: reader });
    expect(runs.body.items).toMatchObject([
      { number: 1, ending: { kind: 'ask' }, modelAnswers: 2, modelUsd: 0.006 },
    ]);
    const actions = await app.request(`/v1/assignments/${id}/actions`, { key: reader });
    expect(actions.body.items.map((action: { tool: string }) => action.tool).sort()).toEqual([
      'ask',
      'notes_update',
    ]);

    // A read-only credential changes nothing.
    const stop = { method: 'POST', body: {} };
    expect((await app.request(`/v1/assignments/${id}/stop`, { ...stop, key: reader })).status).toBe(
      403,
    );
    // A key that works for nobody is no member: it is told who can, and nothing starts.
    const started = await app.request(`/v1/agents/${agent.id}/assignments`, {
      key: writer,
      body: { goal: 'Go.', idempotencyKey: randomUUID() },
    });
    expect(started.status).toBe(403);
    expect(started.body.error.code).toEqual(expect.any(String));
    expect(
      (await app.request(`/v1/assignments?agent=${agent.id}`, { key: reader })).body.items,
    ).toHaveLength(1);
    // A body that does not fit is refused with what to send.
    const bad = await app.request(`/v1/agents/${agent.id}/assignments`, { key: writer, body: {} });
    expect(bad.status).toBe(400);

    // The run routes take only a run's own credential.
    const load = await app.request('/v1/assignments/runtime/load', { method: 'POST', key: writer });
    expect(load.status).toBe(401);
  });
});

describe('the Jobs and Automations screens', () => {
  it('do not list agents or their assignments', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const waiting = await w.start(agent.id);
    await w.run(waiting, [() => call('ask', { question: 'Offer a visit?' })]);
    await w.start(agent.id);

    const jobs = new Jobs(w.sql);
    const reads = new JobReads(w.sql);
    expect((await reads.listPlans(w.caller, { limit: 50 })).items).toEqual([]);
    expect(await refusal(reads.plan(w.caller, agent.id))).toBe('not_found');
    expect((await jobs.list(w.caller, {})).items).toEqual([]);
    expect(await refusal(jobs.get(w.caller, waiting))).toBe('not_found');
    expect(await refusal(jobs.stop(w.caller, waiting))).not.toBe('accepted');
    const automations = await listAutomations(
      w.sql,
      w.caller,
      { jobs: true, calling: true, chat: true },
      automationListInput.parse({}),
    );
    expect(automations.items).toEqual([]);
    // Stopping from the Jobs side changed nothing.
    expect(await w.agents.getAssignment(w.caller, waiting)).toMatchObject({ state: 'needs_you' });
  });
});

describe('the production mail adapters', () => {
  // The fakes of the other files stand in for these. This runs their SQL against the real
  // schema: nothing is installed, so each finds no mailbox, no email and no conversation.
  it('find nothing in a workspace with no mailbox installed', async () => {
    const w = await agentWorld(db);
    const mailboxes = extensionMailboxes(w.sql, { functions: [] } as never, {} as never);
    const account = {
      provider: 'x',
      installationId: randomUUID(),
      registrationId: randomUUID(),
      connectionId: randomUUID(),
      ownerId: w.ada.id,
      generation: 1,
    };
    {
      const provider = 'resend_inbox';
      const adapter = required(mailboxes[provider]);
      expect(adapter).toMatchObject({ provider, lookup: false, repeatKey: false });
      await inWorkspace(w.sql, w.workspaceId, async (tx) => {
        expect(await adapter.mailbox(tx, w.workspaceId, randomUUID())).toBeUndefined();
        expect(
          await adapter.conversation(
            tx,
            w.workspaceId,
            { ...account, provider },
            {
              threads: ['thread-1'],
              messageIds: ['message-1'],
            },
          ),
        ).toEqual([]);
      });
    }
    const reply = {
      tool: 'email_reply' as const,
      input: { replyTo: randomUUID(), text: 'Thanks.' },
    };
    expect(
      await refusal(
        inWorkspace(w.sql, w.workspaceId, (tx) =>
          required(mailboxes.resend_inbox).resolve(
            tx,
            w.workspaceId,
            {
              ...account,
              provider: 'resend_inbox',
              connectionId: null,
              ownerId: null,
              generation: null,
            },
            reply,
          ),
        ),
      ),
    ).toBe('invalid_input');
    // One recipient, no copy: the inbox extension's own limit, said before anything is sent.
    expect(
      await refusal(
        inWorkspace(w.sql, w.workspaceId, (tx) =>
          required(mailboxes.resend_inbox).resolve(
            tx,
            w.workspaceId,
            { ...account, provider: 'resend_inbox' },
            {
              tool: 'email_send',
              input: { to: ['a@example.com', 'b@example.com'], subject: 'Hi', text: 'Hi' },
            },
          ),
        ),
      ),
    ).toBe('invalid_input');
    const send = await inWorkspace(w.sql, w.workspaceId, (tx) =>
      required(mailboxes.resend_inbox).resolve(
        tx,
        w.workspaceId,
        { ...account, provider: 'resend_inbox' },
        {
          tool: 'email_send',
          input: { to: ['Dana@Example.com'], subject: 'Hi', text: 'Hello', html: '<p>Hello</p>' },
        },
      ),
    );
    expect(send).toMatchObject({
      operation: 'inbox_send_email',
      input: { to: 'dana@example.com', subject: 'Hi', body: 'Hello', html: '<p>Hello</p>' },
      recipients: ['dana@example.com'],
    });
  });
});

describe('RETAINER_AGENTS', () => {
  const env = {
    DATABASE_URL: 'postgres://owner:password@localhost/unused',
    RETAINER_JOB_ENDING_SECRET: 'e'.repeat(32),
  };
  const catalog = parseExtensionCatalog('[]').runtime;

  it('is off by default, and nothing of agents is built without it', () => {
    expect(loadConfig(env).RETAINER_AGENTS).toBe(false);
    expect(agentsFrom(loadConfig(env), db.owner, catalog)).toBeUndefined();
    expect(
      agentsFrom(
        loadConfig({ DATABASE_URL: env.DATABASE_URL, RETAINER_AGENTS: 'true' }),
        db.owner,
        catalog,
      ),
    ).toBeUndefined();
    const on = loadConfig({ ...env, RETAINER_AGENTS: 'true' });
    expect(agentsFrom(on, db.owner, catalog)).toMatchObject({ service: expect.any(Object) });
    // Runs need the agent role: without it there is no worker.
    expect(agentRunDriver(on)).toBeUndefined();
    expect(
      agentRunDriver(
        loadConfig({
          ...env,
          RETAINER_AGENTS: 'true',
          RETAINER_AGENT_UPSTREAM: 'http://agent:8788',
          RETAINER_AGENT_RUNTIME_SECRET: 'r'.repeat(32),
        }),
      ),
    ).toBeDefined();
  });

  it('hosted, wakes the agents function for an assignment that is started and code that is saved', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const invoked: unknown[] = [];
    const hosted = required(
      agentsFrom(
        loadConfig({
          ...env,
          RETAINER_AGENTS: 'true',
          RETAINER_AGENTS_FUNCTION: 'retainer-agents',
        }),
        w.sql,
        catalog,
        undefined,
        async (target, payload) => {
          // The answer waits for the wake: Lambda freezes a process that has answered.
          await new Promise((resolve) => setTimeout(resolve, 50));
          invoked.push([target, JSON.parse(new TextDecoder().decode(payload))]);
          return 202;
        },
      ),
    );
    const receipt = await hosted.service.start(w.caller, agent.id, {
      goal: 'Follow up.',
      idempotencyKey: randomUUID(),
    });
    expect(invoked).toEqual([
      [
        'retainer-agents',
        { task: 'run-assignment', workspaceId: w.workspaceId, assignmentId: receipt.assignment.id },
      ],
    ]);

    // And for code that was saved, which the same function checks.
    const { version } = await hosted.service.saveVersion(w.caller, agent.id, {
      definition: w.definition({
        tools: ['get_context'],
        channels: {},
        code: "export const context = async () => 'Open until six.';",
      }),
    });
    expect(invoked.at(-1)).toEqual([
      'retainer-agents',
      { task: 'check-version', workspaceId: w.workspaceId, versionId: version.id },
    ]);
  });
});

it('accepts a lease token only for its own runtime', async () => {
  const { tokens } = await testRunTokens();
  const lease = { workspaceId: randomUUID(), jobId: randomUUID(), runId: randomUUID(), fence: '1' };
  const until = new Date(Date.now() + 30000);
  // An 840s claim and 15s grace, with a database one second ahead.
  const assignment = await tokens.issueJob(lease, new Date(Date.now() + 856_000), 'agent');
  await expect(tokens.issueJob(lease, new Date(Date.now() + 920_000), 'agent')).rejects.toThrow();
  await expect(tokens.issueJob(lease, new Date(Date.now() + 856_000))).rejects.toThrow();
  const plan = await tokens.issueJob(lease, until);
  expect(await tokens.verifyJob(assignment, 'agent')).toEqual(lease);
  expect(await refusal(tokens.verifyJob(assignment))).toBe('unauthorized');
  expect(await refusal(tokens.verifyJob(plan, 'agent'))).toBe('unauthorized');
});
