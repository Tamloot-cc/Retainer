import type { AgentTrigger } from '@retainer/shared';
import { describe, expect, it, vi } from 'vitest';
import { AgentTriggers } from '../../src/agents/triggers.js';
import type { Caller } from '../../src/caller.js';
import { inWorkspace } from '../../src/db/tx.js';
import { captureJobTransitions } from '../../src/job-runtime/delivery.js';
import { JobSources } from '../../src/jobs/sources.js';
import { createRecord, patchRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { decideSchemaChange, runSchemaChange } from '../../src/schema-engine/engine.js';
import { type AgentWorld, agentWorld, call, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** What starts an agent's work: record changes and schedules (docs/specs/agents-rebuild-step-2.md §8). */
vi.stubEnv('RETAINER_AGENTS', 'true');
const db = useTestDatabase();

type Trigger = Partial<AgentTrigger> & Pick<AgentTrigger, 'on'>;

async function world() {
  const w = await agentWorld(db);
  const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
  const type = required(schema.objectsByName.get('person'));
  const title = required(type.fieldsByName.get('jobTitle')).key;
  let people = 0;
  const person = async (jobTitle: string | null = 'Patient') =>
    (
      await createRecord(w.sql, w.caller, 'person', {
        name: { first: 'Dana', last: `Levi ${++people}` },
        ...(jobTitle && { jobTitle }),
      })
    ).record.id;
  const set = (id: string, jobTitle: string, caller: Caller = w.caller) =>
    patchRecord(w.sql, caller, id, { values: { jobTitle } });
  /** Fires when a person's title becomes Visited. */
  const visited = (changes: Partial<AgentTrigger> = {}): AgentTrigger => ({
    name: 'visited',
    on: {
      kind: 'record_change',
      objectTypeId: type.id,
      operation: 'update',
      fieldKey: title,
      enteredValue: 'Visited',
    },
    do: { start: { goal: 'Ask how the visit went.' } },
    ...changes,
  });
  const daily = (changes: Partial<AgentTrigger> = {}): AgentTrigger => ({
    name: 'daily',
    on: { kind: 'schedule', cron: '0 9 * * *' },
    do: { start: { goal: 'Look for people to call.' } },
    ...changes,
  });
  const everyone = (records: object = {}): Trigger => ({
    on: {
      kind: 'schedule',
      cron: '0 9 * * *',
      records: {
        objectTypeId: type.id,
        filter: { [title]: { eq: 'Due' } },
        reenter: 'always',
        ...records,
      },
    },
  });
  const process = () => w.triggers.process(w.workspaceId);
  const jobs = (planId: string) =>
    w.owner<
      {
        id: string;
        focus_record_id: string | null;
        state: string;
        started_by: unknown;
        principal: string;
        asks: string;
        goal: string;
      }[]
    >`select id,focus_record_id,state,started_by,authority->>'principalUserId' as principal,
        authority->>'questionRecipientUserId' as asks,input->>'goal' as goal
      from jobs where plan_id=${planId} order by started_at,id`;
  const reasons = async (planId: string) =>
    (
      await w.owner<{ ignored_reason: string }[]>`select ignored_reason from job_delivery_receipts
        where plan_id=${planId} and disposition='ignored' order by accepted_at,id`
    ).map((row) => row.ignored_reason);
  /** As if the schedule's next time had come. A tick it had before moves back a day. */
  const due = async (planId: string) => {
    await w.owner`update job_delivery_receipts set source_id='past/'||source_id
      where plan_id=${planId} and source_kind='schedule'`;
    await w.owner`update job_sweeps set tick_at=tick_at-interval '1 day' where plan_id=${planId}`;
    await w.owner`update job_triggers set next_tick_at=next_tick_at-interval '1 day',
      due_at=clock_timestamp()-interval '1 second' where plan_id=${planId} and status='enabled'`;
  };
  const save = (id: string, triggers: AgentTrigger[], caller = w.caller) =>
    w.agents.saveVersion(caller, id, { definition: w.definition({ triggers }) });
  const statusOf = async (id: string) =>
    (await w.agents.get(w.caller, id)).triggers.map(({ name, state, blocked }) => ({
      name,
      state,
      blocked: blocked?.code ?? null,
    }));
  return {
    ...w,
    type,
    title,
    person,
    set,
    visited,
    daily,
    everyone,
    process,
    jobs,
    reasons,
    due,
    save,
    statusOf,
  };
}
type World = Awaited<ReturnType<typeof world>>;
const jobsWorker = (w: AgentWorld) => new JobSources(w.sql);

describe.concurrent('a record change', () => {
  it('starts an assignment about the record, for the member who saved the version', async () => {
    const w = await world();
    const dana = await w.person();
    const agent = await w.agent({ triggers: [w.visited()] });
    await w.set(dana, 'Visited');
    // The Jobs worker starts no agent work.
    await jobsWorker(w).process(w.workspaceId);
    expect(await w.jobs(agent.id)).toEqual([]);
    expect(await w.process()).toBe(1);
    const [job] = await w.jobs(agent.id);
    expect(job).toMatchObject({
      focus_record_id: dana,
      goal: 'Ask how the visit went.',
      principal: w.ada.id,
      asks: w.ada.id,
      started_by: { type: 'system' },
    });
    const id = required(job).id;
    const [trigger] = agent.triggers;
    const [event] = await w.inbox(id);
    expect(event).toMatchObject({
      kind: 'start',
      payload: {
        trigger: { id: required(trigger).id, name: 'visited' },
        goal: 'Ask how the visit went.',
        record: { id: dana },
      },
    });
    const { turns } = await w.run(id, [finish()]);
    expect(turns[0]?.context).toContain('visited');
    expect(await w.process()).toBe(0);
  });

  it('keeps the gap between messages for the work it starts, as for a timer', async () => {
    const w = await world();
    const dana = await w.person();
    const agent = await w.agent({ sendGapHours: 48, triggers: [w.visited()] });
    const visit = async () => {
      await w.set(dana, 'Patient');
      await w.set(dana, 'Visited');
      await w.process();
      return required((await w.jobs(agent.id)).at(-1)).id;
    };
    const send = call('email_send', { to: ['dana@example.com'], subject: 'Hi', text: 'Hello' });
    const first = await w.run(await visit(), [send, finish()]);
    expect(result(required(first.turns[1])).error).toBeUndefined();
    const second = await w.run(await visit(), [send, finish()]);
    expect(result(required(second.turns[1])).error).toMatchObject({ code: 'send_gap' });
    expect(w.mail.requests).toHaveLength(1);
  });

  it('starts once for one change that two workers process at the same time', async () => {
    const w = await world();
    const dana = await w.person();
    const agent = await w.agent({ triggers: [w.visited()] });
    await w.set(dana, 'Visited');
    const other = new AgentTriggers(w.sql, w.mailboxes);
    await Promise.all([w.process(), other.process(w.workspaceId), w.process()]);
    expect(await w.jobs(agent.id)).toHaveLength(1);
    // The value stays: another edit of the record is not the same change again.
    await patchRecord(w.sql, w.caller, dana, {
      values: { name: { first: 'Dana', last: 'Cohen' } },
    });
    await w.process();
    expect(await w.jobs(agent.id)).toHaveLength(1);
  });

  it('checks a proposal again when a new agent uses its field before approval', async () => {
    const w = await world();
    const propose = () =>
      inWorkspace(w.sql, w.workspaceId, (tx) =>
        runSchemaChange(tx, {
          workspaceId: w.workspaceId,
          actor: { type: 'agent', id: 'schema-editor' },
          scopes: ['schema:write'],
          operations: [{ op: 'delete_field', object: 'person', field: 'jobTitle' }],
        }),
      );
    const proposal = await propose();
    expect(proposal.status).toBe('proposed');
    await w.agent({ triggers: [w.visited()] }, 'Check on visit');
    const decided = await inWorkspace(w.sql, w.workspaceId, (tx) =>
      decideSchemaChange(tx, {
        workspaceId: w.workspaceId,
        changeId: required(proposal.change).id,
        actor: w.caller.actor,
        scopes: ['admin', 'schema:write', 'read', 'write'],
        decision: 'approve',
      }),
    );
    expect(decided).toMatchObject({
      status: 'failed',
      change: { issues: [{ message: expect.stringContaining('Check on visit') }] },
    });
  });

  it('checks schedule filters when a field stops being filterable', async () => {
    const w = await world();
    await w.agent({ triggers: [w.daily(w.everyone())] }, 'Daily visits');
    const remove = () =>
      inWorkspace(w.sql, w.workspaceId, (tx) =>
        runSchemaChange(tx, {
          workspaceId: w.workspaceId,
          actor: w.caller.actor,
          scopes: ['admin', 'schema:write', 'read', 'write'],
          operations: [
            { op: 'update_field', isFilterable: false, object: 'person', field: 'jobTitle' },
          ],
        }),
      );
    await expect(remove()).rejects.toThrow(/Daily visits.*schedule.*filterable/);
  });

  it('names each live rule and warns about a paused agent', async () => {
    const w = await world();
    const stop = { objectTypeId: w.type.id, filter: { [w.title]: { eq: 'Visited' } } };
    const first = await w.agent({ stop }, 'Stop on visit');
    const second = await w.agent({ triggers: [w.visited()] }, 'Check on visit');
    const remove = () =>
      inWorkspace(w.sql, w.workspaceId, (tx) =>
        runSchemaChange(tx, {
          workspaceId: w.workspaceId,
          actor: w.caller.actor,
          scopes: ['admin', 'schema:write', 'read', 'write'],
          operations: [{ op: 'delete_field', object: 'person', field: 'jobTitle' }],
        }),
      );
    await expect(remove()).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ message: expect.stringContaining('Stop on visit') }),
        expect.objectContaining({ message: expect.stringContaining('Check on visit') }),
      ]),
    });
    for (const agent of [first, second])
      await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    expect((await remove()).change?.issues).toHaveLength(2);
  });

  it('serializes activation with deleting a watched field and warns while paused', async () => {
    const w = await world();
    const draft = await w.agents.create(w.caller, {
      name: 'Visit follow up',
      definition: w.definition({ triggers: [w.visited()] }),
    });
    const remove = () =>
      inWorkspace(w.sql, w.workspaceId, (tx) =>
        runSchemaChange(tx, {
          workspaceId: w.workspaceId,
          actor: w.caller.actor,
          scopes: ['admin', 'schema:write', 'read', 'write'],
          operations: [{ op: 'delete_field', object: 'person', field: 'jobTitle' }],
        }),
      );
    const activate = () => w.agents.setState(w.caller, draft.id, { state: 'on' });
    const race = await Promise.allSettled([activate(), remove()]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    if (race[0]?.status === 'fulfilled') {
      await expect(remove()).rejects.toThrow(/Visit follow up.*visited/);
      await w.agents.setState(w.caller, draft.id, { state: 'paused' });
      expect((await remove()).change?.issues).toMatchObject([{ requirement: 'paused_agent' }]);
    }
    await expect(activate()).rejects.toThrow(/visited/);
  });

  it('starts nothing for what happened before the agent was on, or while it was off', async () => {
    const w = await world();
    const [before, draft, paused] = [await w.person(), await w.person(), await w.person()];
    await w.set(before, 'Visited');
    const created = await w.agents.create(w.caller, {
      name: 'Draft',
      definition: w.definition({ triggers: [w.visited()] }),
    });
    expect(created.triggers).toMatchObject([{ id: null, name: 'visited', state: 'off' }]);
    await w.set(draft, 'Visited');
    const agent = await w.agents.setState(w.caller, created.id, { state: 'on' });
    expect(agent.triggers).toMatchObject([{ state: 'on', actsFor: { id: w.ada.id } }]);
    await w.process();
    expect(await w.jobs(agent.id)).toEqual([]);

    // A pause keeps the change, and it starts on resume.
    await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    await w.set(paused, 'Visited');
    await w.process();
    expect(await w.jobs(agent.id)).toEqual([]);
    await w.agents.setState(w.caller, agent.id, { state: 'on' });
    await w.process();
    expect((await w.jobs(agent.id)).map((job) => job.focus_record_id)).toEqual([paused]);

    await w.agents.setState(w.caller, agent.id, { state: 'archived' });
    await w.set(before, 'Patient');
    await w.set(before, 'Visited');
    const captured = await w.owner`select 1 from job_trigger_occurrences
      where plan_id=${agent.id} and routed_at is null`;
    expect(captured).toEqual([]);
  });

  it('lets each matching trigger of one agent do its own work, and wakes the live one by key', async () => {
    const w = await world();
    const dana = await w.person();
    const agent = await w.agent({
      triggers: [
        w.visited({ key: 'record' }),
        w.visited({ name: 'invoice', do: { start: { goal: 'Send the invoice.' } } }),
      ],
    });
    await w.set(dana, 'Visited');
    await w.process();
    expect((await w.jobs(agent.id)).map((job) => job.goal).sort()).toEqual([
      'Ask how the visit went.',
      'Send the invoice.',
    ]);
    await w.set(dana, 'Patient');
    await w.set(dana, 'Visited');
    await w.process();
    const jobs = await w.jobs(agent.id);
    expect(jobs.map((job) => job.goal).sort()).toEqual([
      'Ask how the visit went.',
      'Send the invoice.',
      'Send the invoice.',
    ]);
    const keyed = required(jobs.find((job) => job.goal.startsWith('Ask')));
    expect((await w.inbox(keyed.id)).map((event) => event.kind)).toEqual(['start', 'start']);
  });

  it('is not fired by the agent’s own write', async () => {
    const w = await world();
    // A value a person set would wait for a review.
    const dana = await w.person(null);
    const agent = await w.agent({ triggers: [w.visited()] });
    const id = await w.start(agent.id, { about: dana });
    await w.run(id, [
      call('upsert_record', { object: 'person', id: dana, values: { jobTitle: 'Visited' } }),
      finish(),
    ]);
    const [record] = await w.owner<{ data: Record<string, unknown> }[]>`
      select data from records where id=${dana}`;
    expect(record?.data[w.title]).toBe('Visited');
    await w.process();
    expect(await w.jobs(agent.id)).toHaveLength(1);
  });

  it('does not take a record for created with a value it got later', async () => {
    const w = await world();
    const on = { kind: 'record_change', objectTypeId: w.type.id } as const;
    const agent = await w.agent({
      triggers: [
        w.visited(),
        w.visited({
          name: 'created',
          on: { ...on, operation: 'create', filter: { [w.title]: { eq: 'Visited' } } },
        }),
      ],
    });
    // Created before it is visited, and both changes wait for the worker together.
    const later = await w.person();
    await w.set(later, 'Visited');
    const already = await w.person('Visited');
    await w.process();
    expect((await w.jobs(agent.id)).map((job) => job.focus_record_id)).toEqual([later, already]);
  });

  it('saves the record when its filter can no longer be checked, and says so', async () => {
    const w = await world();
    const on = { kind: 'record_change', objectTypeId: w.type.id, operation: 'update' } as const;
    const agent = await w.agent({
      triggers: [w.visited({ on: { ...on, filter: { [w.title]: { eq: 'Visited' } } } })],
    });
    await w.owner`update job_triggers set source_spec=jsonb_set(source_spec,'{filter}',
      '{"retired":{"eq":"x"}}') where plan_id=${agent.id}`;
    const dana = await w.person();
    await w.set(dana, 'Visited');
    const [record] = await w.owner<{ data: Record<string, unknown> }[]>`
      select data from records where id=${dana}`;
    expect(record?.data[w.title]).toBe('Visited');
    await w.process();
    expect((await w.agents.get(w.caller, agent.id)).triggers).toMatchObject([
      { state: 'blocked', blocked: { code: 'invalid_filter' } },
    ]);
  });

  it('starts nothing for a change whose filter the database could not check', async () => {
    const w = await world();
    const on = { kind: 'record_change', objectTypeId: w.type.id, operation: 'create' } as const;
    const agent = await w.agent({
      triggers: [w.visited({ on: { ...on, filter: { [w.title]: { eq: 'Visited' } } } })],
    });
    const dana = await w.person();
    await inWorkspace(w.sql, w.workspaceId, async (tx) => {
      await captureJobTransitions(
        tx,
        w.workspaceId,
        [
          {
            recordId: dana,
            objectTypeId: w.type.id,
            operation: 'create',
            before: {},
            after: { [w.title]: 'Patient' },
            cause: [],
            causeDepth: 0,
          },
        ],
        async (sp) => !!(await sp`select 1/0`).length,
      );
      // The write it is part of goes on.
      await tx`select 1`;
    });
    // It matches by the time the work would start, which is not what happened when it was created.
    await w.set(dana, 'Visited');
    await w.process();
    expect(await w.jobs(agent.id)).toEqual([]);
    const { items } = await w.agents.triggerActivity(w.caller, agent.id, {});
    expect(items).toMatchObject([
      { result: 'ignored', record: { id: dana }, reason: { code: 'filter_unchecked' } },
    ]);
  });

  it('keeps why it started nothing', async () => {
    const w = await world();
    const [left, gone, stopped, changed] = [
      await w.person(),
      await w.person(),
      await w.person(),
      await w.person(),
    ];
    const filtered = w.visited({
      on: {
        kind: 'record_change',
        objectTypeId: w.type.id,
        operation: 'update',
        filter: { [w.title]: { eq: 'Visited' } },
      },
    });
    const agent = await w.agent({ triggers: [filtered] });
    await w.set(left, 'Visited');
    await w.set(left, 'Patient');
    await w.process();
    // The first edit no longer matched when it was processed. The second never did, and is not kept.
    expect(await w.reasons(agent.id)).toEqual(['filter_mismatch']);
    await w.set(gone, 'Visited');
    await w.owner`update records set deleted_at=clock_timestamp() where id=${gone}`;
    await w.process();
    expect((await w.reasons(agent.id)).at(-1)).toBe('record_unavailable');

    await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition({
        triggers: [filtered],
        stop: { objectTypeId: w.type.id, filter: { [w.title]: { eq: 'Visited' } } },
      }),
    });
    await w.set(stopped, 'Visited');
    await w.process();
    expect((await w.reasons(agent.id)).at(-1)).toBe('stop_rule');

    // Same name, another source: what the old one caught is ignored.
    await w.save(agent.id, [filtered]);
    await w.set(changed, 'Visited');
    await w.save(agent.id, [w.visited()]);
    await w.process();
    expect((await w.reasons(agent.id)).at(-1)).toBe('trigger_changed');
    expect(await w.jobs(agent.id)).toEqual([]);
  });

  it('is blocked when its member loses access, until another member saves a version', async () => {
    const w = await world();
    const [first, second, third] = [await w.person(), await w.person(), await w.person()];
    const agent = await w.agent();
    await w.save(agent.id, [w.visited()], w.callerOf(w.eve));
    await w.set(first, 'Visited');
    await w.process();
    const [live] = await w.jobs(agent.id);
    expect(live?.principal).toBe(w.eve.id);

    await w.set(second, 'Visited');
    await w.owner`update workspace_members set role='viewer'
      where workspace_id=${w.workspaceId} and user_id=${w.eve.id}`;
    await w.process();
    expect(await w.reasons(agent.id)).toEqual(['member_access_lost']);
    expect(await w.statusOf(agent.id)).toEqual([
      { name: 'visited', state: 'blocked', blocked: 'member_access_lost' },
    ]);
    await w.set(third, 'Visited');
    await w.process();
    expect(await w.jobs(agent.id)).toHaveLength(1);

    await w.save(agent.id, [w.visited()]);
    expect(await w.statusOf(agent.id)).toEqual([{ name: 'visited', state: 'on', blocked: null }]);
    await w.process();
    expect(await w.jobs(agent.id)).toHaveLength(1);
    // The assignment it started before goes on for the member the triggers act for now.
    await w.run(required(live).id, [finish()]);
    expect((await w.jobs(agent.id))[0]).toMatchObject({ principal: w.ada.id, state: 'done' });
  });

  it.each(['lost access', 'is still an editor'])(
    'finishes an open call for the new member when the old one %s',
    async (why) => {
      const w = await world();
      const dana = await w.person();
      const agent = await w.agent();
      await w.save(agent.id, [w.visited()], w.callerOf(w.eve));
      await w.set(dana, 'Visited');
      await w.process();
      const id = required((await w.jobs(agent.id))[0]).id;
      const version = async () =>
        (await w.owner`select version_id from jobs where id=${id}`)[0]?.version_id;
      const began = await version();
      // The run saves an answer, and its worker is down before the call is carried out.
      const session = required(await w.claim(id));
      await session.open();
      await session.save(call('notes_update', { notes: 'Called.' }));
      const due = () =>
        w.owner`update jobs set next_run_at=clock_timestamp(),retry_after=null where id=${id}`;
      await w.engine.fail(session.lease, 'agent_runtime_unavailable');
      for (let attempt = 2; attempt <= 3; attempt++) {
        await due();
        await w.engine.fail(required(await w.claim(id)).lease, 'agent_runtime_unavailable');
      }
      if (why === 'lost access')
        await w.owner`update workspace_members set role='viewer'
          where workspace_id=${w.workspaceId} and user_id=${w.eve.id}`;
      await w.save(agent.id, [w.visited()]);
      await due();
      const next = required(await w.claim(id));
      expect((await w.jobs(agent.id))[0]?.principal).toBe(w.ada.id);
      // The call is still finished on the version that made it.
      expect(await version()).toBe(began);
      await next.open();
      const actions = await w.actions(id);
      expect(actions[0]).toMatchObject({ tool: 'notes_update', status: 'done' });
      await next.answer(finish());
      expect((await w.jobs(agent.id))[0]?.state).toBe('done');
    },
  );

  it('leaves an assignment a person started acting for them when a trigger wakes it', async () => {
    const w = await world();
    const dana = await w.person();
    const agent = await w.agent();
    await w.save(agent.id, [w.visited({ key: 'record' })], w.callerOf(w.eve));
    const id = await w.start(agent.id, { about: dana, key: 'record' });
    await w.set(dana, 'Visited');
    await w.process();
    await w.run(id, [finish()]);
    expect(await w.jobs(agent.id)).toMatchObject([{ id, principal: w.ada.id }]);
  });
});

describe.concurrent('a schedule', () => {
  it('starts once for a tick two workers see, and a new one at the next', async () => {
    const w = await world();
    const agent = await w.agent({ triggers: [w.daily()] });
    expect(agent.triggers[0]?.nextAt).toEqual(expect.any(String));
    expect(await w.process()).toBe(0);
    await w.due(agent.id);
    const other = new AgentTriggers(w.sql, w.mailboxes);
    await Promise.all([w.process(), other.process(w.workspaceId)]);
    expect(await w.jobs(agent.id)).toHaveLength(1);
    await w.process();
    expect(await w.jobs(agent.id)).toHaveLength(1);
    await w.due(agent.id);
    await w.process();
    expect(await w.jobs(agent.id)).toHaveLength(2);
    const now = await w.agents.get(w.caller, agent.id);
    expect(new Date(required(now.triggers[0]?.nextAt)).getTime()).toBeGreaterThan(Date.now());
    expect(now.triggers[0]?.lastFiredAt).toEqual(expect.any(String));
  });

  it('wakes its standing assignment, and starts the next once that ended', async () => {
    const w = await world();
    const agent = await w.agent({ triggers: [w.daily({ key: 'trigger' })] });
    const tick = async () => {
      await w.due(agent.id);
      await w.process();
    };
    await tick();
    await tick();
    const [standing, ...more] = await w.jobs(agent.id);
    expect(more).toEqual([]);
    const id = required(standing).id;
    expect((await w.inbox(id)).map((event) => event.kind)).toEqual(['start', 'start']);
    // Another time of day is still the same trigger.
    await w.save(agent.id, [
      w.daily({ key: 'trigger', on: { kind: 'schedule', cron: '0 10 * * *' } }),
    ]);
    await tick();
    expect(await w.jobs(agent.id)).toHaveLength(1);
    expect(await w.inbox(id)).toHaveLength(3);
    await w.run(id, [finish()]);
    await tick();
    expect(await w.jobs(agent.id)).toHaveLength(2);
  });

  it('lets the model wait for the next tick, as long as there is one', async () => {
    const w = await world();
    const agent = await w.agent({ triggers: [w.daily({ key: 'trigger' })] });
    const tick = async () => {
      await w.due(agent.id);
      await w.process();
    };
    const wait = call('wait', { for: 'wakeup', note: 'Until tomorrow.' });
    await tick();
    const [standing] = await w.jobs(agent.id);
    const id = required(standing).id;
    await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('The schedule daily comes to this assignment again');
        return call('notes_update', { notes: 'Called Dana.' });
      },
      wait,
    ]);
    await tick();
    expect(await w.jobs(agent.id)).toHaveLength(1);
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({ notes: 'Called Dana.' });
    // A version without the schedule leaves nothing to wait for.
    await w.save(agent.id, []);
    await w.run(id, [
      wait,
      (turn) => {
        expect(JSON.stringify(turn.results)).toContain('wait_without_wake');
        return finish();
      },
    ]);
  });

  it('starts the next assignment when the standing one is in its last run', async () => {
    const w = await world();
    const agent = await w.agent({ triggers: [w.daily({ key: 'trigger' })] });
    await w.due(agent.id);
    await w.process();
    const id = required((await w.jobs(agent.id))[0]).id;
    await w.owner`update jobs set limits=limits || '{"maxRuns":1}'::jsonb where id=${id}`;
    const session = required(await w.claim(id));
    await session.open();
    await w.due(agent.id);
    await w.process();
    expect(await w.jobs(agent.id)).toHaveLength(2);
    await session.answer(finish());
    expect((await w.jobs(agent.id)).map(({ state }) => state)).toEqual(['done', 'running']);
  });

  it('keeps its next time across versions, and skips what a pause missed', async () => {
    const w = await world();
    const agent = await w.agent({ triggers: [w.daily()] });
    const [before] = agent.triggers;
    await w.owner`update job_triggers set next_tick_at=next_tick_at+interval '1 day'
      where plan_id=${agent.id}`;
    const next = required((await w.agents.get(w.caller, agent.id)).triggers[0]).nextAt;
    const { agent: saved } = await w.save(agent.id, [
      w.daily({ do: { start: { goal: 'Another goal.' } } }),
    ]);
    expect(saved.triggers[0]).toMatchObject({ id: before?.id, nextAt: next });
    const { agent: moved } = await w.save(agent.id, [
      w.daily({ on: { kind: 'schedule', cron: '0 10 * * *' } }),
    ]);
    expect(moved.triggers[0]?.id).not.toBe(before?.id);

    await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    await w.due(agent.id);
    await w.process();
    await w.agents.setState(w.caller, agent.id, { state: 'on' });
    await w.process();
    expect(await w.jobs(agent.id)).toEqual([]);
  });

  it('starts one for each matching record, up to its limit and by its reentry rule', async () => {
    const w = await world();
    const matching = [await w.person('Due'), await w.person('Due'), await w.person('Due')];
    await w.person();
    const agent = await w.agent({
      triggers: [w.daily({ ...w.everyone({ reenter: 'never', maxStarts: 2 }) })],
    });
    const tick = async () => {
      await w.due(agent.id);
      await w.process();
      await w.process();
    };
    await tick();
    const first = await w.jobs(agent.id);
    expect(first).toHaveLength(2);
    // Those it started before are left out, and the third has its turn.
    await tick();
    const all = await w.jobs(agent.id);
    expect(all.map((job) => job.focus_record_id).sort()).toEqual([...matching].sort());
    const sweeps = await w.owner`select matched,started,capped,skipped_reentry from job_sweeps
      where plan_id=${agent.id} order by started_at`;
    expect(sweeps).toEqual([
      { matched: 3, started: 2, capped: 1, skipped_reentry: 0 },
      { matched: 3, started: 1, capped: 0, skipped_reentry: 2 },
    ]);
  });

  it('remembers the records it worked on when its schedule is edited', async () => {
    const w = await world();
    await w.person('Due');
    const daily = w.daily({ ...w.everyone({ reenter: 'never' }) });
    const agent = await w.agent({ triggers: [daily] });
    const tick = async () => {
      await w.due(agent.id);
      await w.process();
      await w.process();
      return w.jobs(agent.id);
    };
    expect(await tick()).toHaveLength(1);
    const later = { ...daily, on: { ...daily.on, cron: '0 10 * * *' } } as AgentTrigger;
    await w.save(agent.id, [later]);
    expect(await tick()).toHaveLength(1);
    // Under another name it is another trigger.
    await w.save(agent.id, [{ ...later, name: 'other' }]);
    expect(await tick()).toHaveLength(2);
  });

  it('starts once for each record when two workers sweep together, and wakes by key', async () => {
    const w = await world();
    const matching = [await w.person('Due'), await w.person('Due')];
    const agent = await w.agent({ triggers: [w.daily({ ...w.everyone(), key: 'record' })] });
    const other = new AgentTriggers(w.sql, w.mailboxes);
    const tick = async () => {
      await w.due(agent.id);
      await Promise.all([w.process(), other.process(w.workspaceId)]);
      await w.process();
    };
    await tick();
    expect(await w.jobs(agent.id)).toHaveLength(2);
    await tick();
    const jobs = await w.jobs(agent.id);
    expect(jobs.map((job) => job.focus_record_id).sort()).toEqual([...matching].sort());
    for (const { id } of jobs) expect(await w.inbox(id)).toHaveLength(2);
  });
});

describe.concurrent('what a trigger says', () => {
  const refused = (w: World, trigger: AgentTrigger) =>
    w.agents
      .create(w.caller, { name: 'No', definition: w.definition({ triggers: [trigger] }) })
      .then(
        () => 'accepted',
        (error: { code: string; message: string }) => `${error.code}: ${error.message}`,
      );
  it('is refused when it does not fit the workspace, by the trigger’s name', async () => {
    const w = await world();
    expect(await refused(w, w.daily({ on: { kind: 'schedule', cron: '* * * * *' } }))).toMatch(
      /invalid_trigger: Trigger daily: .*15 minutes/,
    );
    const on = { kind: 'record_change', objectTypeId: w.type.id, operation: 'update' } as const;
    expect(await refused(w, w.visited({ on: { ...on, fieldKey: 'nope' } }))).toMatch(
      /invalid_trigger: Trigger visited: .*nope.*jobTitle: /,
    );
    expect(await refused(w, w.visited({ on: { ...on, objectTypeId: w.ada.id } }))).toContain(
      `person: ${w.type.id}`,
    );
    expect(await refused(w, w.visited({ on: { ...on, filter: { nope: { eq: 1 } } } }))).toMatch(
      /invalid_trigger: Trigger visited/,
    );
  });
});

describe.concurrent('a chain of agents', () => {
  it('goes on through an assignment that reads the change in a run already going', async () => {
    const w = await world();
    // A value a person set would outrank the agents'.
    const dana = await w.person(null);
    const on = (name: string, enteredValue: string) =>
      w.visited({
        name,
        on: {
          kind: 'record_change',
          objectTypeId: w.type.id,
          operation: 'update',
          fieldKey: w.title,
          enteredValue,
        },
        key: 'record',
      });
    const first = await w.agent({ triggers: [on('seen', 'Seen')] });
    const second = await w.agent({ triggers: [on('visited', 'Visited')] });
    const write = (jobTitle: string) =>
      call('upsert_record', { object: 'person', id: dana, values: { jobTitle } });
    const running = await w.start(second.id, { about: dana, key: 'record' });
    const session = required(await w.claim(running));
    await session.open();

    await w.run(await w.start(first.id), [write('Visited'), finish()]);
    await w.process();
    // The run under way takes the change in, and writes what the first agent watches for.
    await session.answer(call('history_read', {}));
    await session.answer(write('Seen'));
    const [run] = await w.owner<{ cause: string[]; cause_depth: number }[]>`
      select cause,cause_depth from job_runs where id=${session.lease.runId}`;
    expect(run).toEqual({ cause: [first.id], cause_depth: 1 });
    await w.process();
    expect(await w.jobs(first.id)).toHaveLength(1);
  });
});

/** Alone in the file: the flag is the whole process's. */
describe('with the flag off', () => {
  it('lets a schedule pass, and fires its next time once it is on again', async () => {
    const w = await world();
    const agent = await w.agent({ triggers: [w.daily()] });
    await w.due(agent.id);
    vi.stubEnv('RETAINER_AGENTS', 'false');
    try {
      await jobsWorker(w).process(w.workspaceId);
    } finally {
      vi.stubEnv('RETAINER_AGENTS', 'true');
    }
    await w.process();
    expect(await w.jobs(agent.id)).toEqual([]);
    // On, the Jobs worker leaves it alone.
    await w.due(agent.id);
    await jobsWorker(w).process(w.workspaceId);
    await w.process();
    expect(await w.jobs(agent.id)).toHaveLength(1);
  });
});
