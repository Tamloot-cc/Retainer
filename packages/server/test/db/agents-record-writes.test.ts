import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { agentToolHost, boundedDetails } from '../../src/mcp/agent-tools.js';
import { logEventFor } from '../../src/memory/service.js';
import { createRecord } from '../../src/records/service.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { codeWorld } from '../helpers/agent-code.js';
import {
  type AgentWorld,
  agentWorld,
  call,
  expectError,
  finish,
  required,
  result,
} from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/**
 * What an agent needs to write records by itself: it links an event by its ID,
 * reads a type's fields, and is told why a write was refused
 * (docs/specs/agents-rebuild-step-1.md §6.1).
 */
vi.stubEnv('RETAINER_AGENTS', 'true');
const db = useTestDatabase();

/** A meeting as some sources leave it: nothing names it but its own ID. */
const meeting = async (w: AgentWorld, participants: { handle?: string; role?: string }[] = []) =>
  (
    await logEventFor(w.sql, w.caller, {
      type: 'conversation',
      channel: 'import',
      occurredAt: '2026-12-01T09:00:00Z',
      title: 'First meeting',
      fields: {},
      participants,
      about: [],
    })
  ).id;
const person = async (w: AgentWorld, first = 'Robin') =>
  (await createRecord(w.sql, w.caller, 'person', { name: { first, last: 'Stone' } })).id;
const links = (w: AgentWorld, event: string) =>
  w.owner<{ link: string; handle: string | null; role: string | null; record_id: string | null }[]>`
    select link,handle,role,record_id from event_links where event_id=${event} order by position`;
const addOption = (w: AgentWorld, value: string) =>
  inWorkspace(w.sql, w.workspaceId, (tx) =>
    runSchemaChange(tx, {
      workspaceId: w.workspaceId,
      actor: w.caller.actor,
      scopes: w.caller.scopes,
      operations: [
        { op: 'add_option', object: 'task', field: 'status', option: { value, label: value } },
      ],
    }),
  );
/** The person's timeline, as an agent reads it. */
const timeline = async (w: AgentWorld, record: string) => {
  const read = await w.host.call(w.caller, 'get_timeline', { record, types: ['event'] });
  if (!read.ok) throw new Error(read.error.message);
  return JSON.stringify(read.output);
};

describe('link_event', () => {
  it('puts an event with no external ID on the timeline of a record the agent made, once', async () => {
    const w = await agentWorld(db);
    const event = await meeting(w, [{ handle: 'robin@example.test', role: 'guest' }]);
    const agent = await w.agent({ tools: ['upsert_record', 'link_event'] });
    let created = '';
    const link = () =>
      call('link_event', {
        event,
        participants: [{ handle: 'robin@example.test', role: 'guest', recordId: created }],
      });
    await w.run(await w.start(agent.id), [
      call('upsert_record', {
        object: 'person',
        values: { name: { first: 'Robin', last: 'Stone' } },
        source: event,
      }),
      async (turn) => {
        created = String(result(turn).id);
        expect(await timeline(w, created)).not.toContain(event);
        return link();
      },
      (turn) => {
        expect(result(turn)).toMatchObject({
          id: event,
          added: { participants: { matched: [{ recordId: created, role: 'guest' }] } },
        });
        return link();
      },
      (turn) => {
        expect(result(turn).added).toEqual({
          participants: { matched: [], unmatched: [] },
          about: [],
        });
        return finish();
      },
    ]);
    expect(await links(w, event)).toEqual([
      { link: 'participant', handle: 'robin@example.test', role: 'guest', record_id: created },
    ]);
    expect(await timeline(w, created)).toContain(event);
  });

  it('adds one link when several calls make it at the same time', async () => {
    const w = await agentWorld(db);
    const [event, guest, subject] = [await meeting(w), await person(w), await person(w, 'Kim')];
    const answers = await Promise.all(
      Array.from({ length: 6 }, () =>
        w.host.call(w.caller, 'link_event', {
          event,
          participants: [{ recordId: guest, role: 'guest' }],
          about: [subject],
        }),
      ),
    );
    expect(
      answers.every(({ ok }) => ok),
      JSON.stringify(answers),
    ).toBe(true);
    expect(await links(w, event)).toEqual([
      { link: 'participant', handle: null, role: 'guest', record_id: guest },
      { link: 'about', handle: null, role: null, record_id: subject },
    ]);
  });

  it('keeps the rules of the operation, says which record is wrong, and needs the tool', async () => {
    const w = await agentWorld(db);
    const [event, other, known] = [await meeting(w), await meeting(w), await person(w)];
    const gone = randomUUID();
    const agent = await w.agent({ tools: ['link_event'] });
    await w.run(await w.start(agent.id), [
      call('link_event', { event, about: [known, gone] }),
      (turn) => {
        expect(result(turn).error).toMatchObject({
          code: 'invalid_about',
          details: { errors: [{ index: 1, recordId: gone }] },
        });
        return call('link_event', { event, about: [other] });
      },
      (turn) => {
        expectError(turn, 'invalid_link');
        return call('link_event', { event });
      },
      (turn) => {
        expect(JSON.stringify(result(turn).error)).toContain('give participants, about, or both');
        return finish();
      },
    ]);
    expect(await links(w, event)).toEqual([]);
    const without = await w.agent({ tools: ['log_event'] }, 'Without');
    await w.run(await w.start(without.id), [
      call('link_event', { event, about: [known] }),
      (turn) => {
        expectError(turn, 'invalid_input');
        return finish();
      },
    ]);
    expect(await links(w, event)).toEqual([]);
  });

  it('is held in a test', async () => {
    const w = await agentWorld(db);
    const [event, known] = [await meeting(w), await person(w)];
    const agent = await w.agent({ tools: ['link_event'] });
    const tested = await w.agents.test(w.caller, agent.id, {
      versionId: required(agent.versionId),
      idempotencyKey: randomUUID(),
      goal: 'Link the meeting.',
    });
    if (tested.result !== 'started') throw new Error('the test did not start');
    await w.run(tested.assignmentId, [
      call('link_event', { event, about: [known] }),
      (turn) => {
        expect(result(turn)).toMatchObject({ id: event, added: { about: [known] } });
        return finish();
      },
    ]);
    expect(await links(w, event)).toEqual([]);
  });
});

describe('describe_schema', () => {
  it('is there for every agent, names the types in the prompt and follows a schema change', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ tools: ['upsert_record'] });
    const options = (turn: Parameters<typeof result>[0]) =>
      (
        result(turn).objects as {
          fields: { name: string; settings: { options?: { value: string }[] } }[];
        }[]
      )[0]?.fields
        .find(({ name }) => name === 'status')
        ?.settings.options?.map(({ value }) => value);
    const read = () => call('describe_schema', { objects: ['task'] });
    const { load } = await w.run(await w.start(agent.id), [
      read(),
      async (turn) => {
        const schema = result(turn) as unknown as {
          objects: { nameSingular: string; fields: { name: string }[] }[];
          valueFormats: Record<string, string>;
        };
        expect(schema.objects.map(({ nameSingular }) => nameSingular)).toEqual(['task']);
        expect(schema.valueFormats.date_time ?? schema.valueFormats.date).toBeTruthy();
        expect(options(turn)).not.toContain('blocked');
        expect((await addOption(w, 'blocked')).status).toBe('applied');
        return read();
      },
      (turn) => {
        expect(options(turn)).toContain('blocked');
        return call('describe_schema', { objects: ['tsk'] });
      },
      (turn) => {
        expect(result(turn).error).toMatchObject({
          code: 'not_found',
          details: { objects: expect.arrayContaining(['person', 'task']) },
        });
        return finish();
      },
    ]);
    if (!('tools' in load)) throw new Error('the run had no prompt');
    expect(load.tools.map(({ name }) => name)).toContain('describe_schema');
    expect(load.system).toMatch(/Record types in this workspace: .*\btask\b/);
    // The fields stay out of the prompt, so it is the same from run to run.
    expect(load.system).not.toContain('dueDate');
  });

  it('gives code the same fields and the same reasons', async () => {
    const w = await codeWorld(db);
    const agent = await w.codeAgent(
      `export const tools = {
  fill: tool({
    description: 'Fill a task.',
    input: { type: 'object', properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      const { objects } = await ctx.describe_schema('fields', { objects: ['task'] });
      const status = objects[0]?.fields.find(({ name }) => name === 'status');
      let refused = '';
      try {
        await ctx.upsert_record('wrong', { object: 'task', values: { title: 'Call', status: 'nope' } });
      } catch (error) {
        refused = (error as Error).message;
      }
      const values = (status?.settings.options ?? []).map(({ value }) => value);
      const made = await ctx.upsert_record('right', { object: 'task', values: { title: 'Call', status: values[0]! } });
      return { values, refused, made: made.id };
    },
  }),
};`,
      { tools: ['query_records'] },
    );
    const stop = w.work();
    await w.run(await w.start(agent.id), [
      call('fill', {}),
      (turn) => {
        const { values, refused, made } = result(turn) as unknown as {
          values: string[];
          refused: string;
          made: string;
        };
        expect(values.length, JSON.stringify(turn.results)).toBeGreaterThan(1);
        expect(made).toEqual(expect.any(String));
        expect(refused).toContain('"status"');
        for (const value of values) expect(refused).toContain(value);
        return finish();
      },
    ]);
    await stop();
  });
});

describe('a refused write', () => {
  it('names the field, its options and its format', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ tools: ['upsert_record', 'query_records'] });
    const { lease } = await w.run(await w.start(agent.id), [
      call('upsert_record', { object: 'task', values: { title: 'Call', status: 'nope' } }),
      (turn) => {
        const { error } = result(turn);
        expect(error).toMatchObject({
          code: 'invalid_values',
          message: 'invalid values for task',
          details: { errors: [{ field: 'status', allowed: expect.arrayContaining(['todo']) }] },
        });
        expect(error?.fix).toContain('details');
        return call('upsert_record', {
          object: 'person',
          values: { firstName: 'Robin', name: { given: 'Robin' } },
        });
      },
      (turn) => {
        expect(result(turn).error?.details).toMatchObject({
          errors: expect.arrayContaining([
            expect.objectContaining({
              field: 'firstName',
              allowed: expect.arrayContaining(['name']),
            }),
            expect.objectContaining({ field: 'name', expected: expect.stringContaining('first') }),
          ]),
        });
        return call('query_records', { object: 'persn' });
      },
      (turn) => {
        expect(result(turn).error?.details).toMatchObject({
          objects: expect.arrayContaining(['person']),
        });
        return finish();
      },
    ]);
    expect(lease.workspaceId).toBe(w.workspaceId);
  });

  it('shows members as the caller may see them, without emails for one who may not', async () => {
    const w = await agentWorld(db);
    const host = agentToolHost(w.sql);
    const answer = await host.call(
      {
        workspaceId: w.workspaceId,
        actor: { type: 'agent', id: 'other' },
        scopes: ['read', 'write'],
      },
      'query_records',
      { object: 'task', filter: { assignee: 'nobody@example.test' } },
    );
    expect(answer).toMatchObject({ ok: false, error: { details: { field: 'assignee' } } });
    expect(JSON.stringify(answer)).toContain(w.eve.id);
    expect(JSON.stringify(answer)).not.toContain(w.eve.email);
  });
});

it('details are cut to a size that fits a prompt, and say so', () => {
  const small = { errors: [{ field: 'status', allowed: ['a', 'b'] }] };
  expect(boundedDetails(small)).toBe(small);
  const allowed = Array.from({ length: 500 }, (_, index) => `option_${index}`);
  const cut = boundedDetails({ errors: [{ field: 'status', message: 'not an option', allowed }] });
  expect(JSON.stringify(cut).length).toBeLessThanOrEqual(3000);
  expect(cut).toMatchObject({ errors: [{ field: 'status', message: 'not an option' }] });
  expect(JSON.stringify(cut)).toMatch(/option_0.*… and 450 more/);
  const deep = Object.fromEntries(allowed.map((key) => [key, 'x'.repeat(400)]));
  expect(JSON.stringify(boundedDetails(deep)).length).toBeLessThanOrEqual(3000);
});
