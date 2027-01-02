import type { AgentDefinition } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { agentsGuide } from '../../src/agents/guide.js';
import { inWorkspace } from '../../src/db/tx.js';
import { createRecord } from '../../src/records/service.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { phoneWorld } from '../helpers/agent-calls.js';
import { clinicOf, inDays, later } from '../helpers/agent-clinic.js';
import { codeWorld } from '../helpers/agent-code.js';
import { newPhone } from '../helpers/agent-whatsapp.js';
import {
  agentWorld,
  call,
  expectError,
  finish,
  required,
  result,
  type ScriptedAnswer,
} from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** Free time, and one booking per time (docs/specs/agents-rebuild-step-5.md §4.2). */
const db = useTestDatabase();
const NINE = inDays(3);
const book = (member: string, startsAt = NINE, title = 'Booked') => ({
  object: 'visit',
  values: { title, startsAt, endsAt: later(startsAt, 1), practitioner: member },
});
const booking = (...args: Parameters<typeof book>): ScriptedAnswer =>
  call('upsert_record', book(...args));
const tools: AgentDefinition['tools'] = ['get_calendar', 'query_records', 'upsert_record'];

describe('a booking', () => {
  it('checks every batch item and retains the first booking across a conflict', async () => {
    const w = await agentWorld(db);
    await clinicOf(w);
    const agent = await w.agent({ tools: ['upsert_records'] });
    await w.run(await w.start(agent.id), [
      call('upsert_records', { items: [book(w.eve.id), book(w.eve.id)] }),
      (turn) => {
        expect(result(turn)).toMatchObject({
          results: [{ id: expect.any(String) }, { error: { code: 'slot_unavailable' } }],
        });
        return finish();
      },
    ]);
  });
  it('goes to one of two assignments that take the time at once', async () => {
    const w = await agentWorld(db);
    const clinic = await clinicOf(w);
    const agent = await w.agent({ tools });
    const answers: (string | undefined)[] = [];
    await Promise.all(
      [await w.start(agent.id), await w.start(agent.id), await w.start(agent.id)].map((id) =>
        w.run(id, [
          booking(w.eve.id),
          (turn) => {
            answers.push(result(turn).error?.code);
            return finish();
          },
        ]),
      ),
    );
    expect(answers.toSorted()).toEqual(['slot_unavailable', 'slot_unavailable', undefined]);
    expect(await clinic.visits()).toHaveLength(1);
  });

  it('goes to one of a call and a run', async () => {
    const w = await phoneWorld(db);
    const clinic = await clinicOf(w);
    const caller = await w.agent({ ...w.answers({ tools: ['upsert_record'] }), tools });
    const writer = await w.agent({ tools });
    const speaker = await required(await w.ring(newPhone())).claim();
    const id = await w.start(writer.id);
    let run: string | undefined;
    const [line] = await Promise.all([
      speaker.act('upsert_record', book(w.eve.id, NINE, 'By phone')),
      w.run(id, [
        booking(w.eve.id, NINE, 'By chat'),
        (turn) => {
          run = result(turn).error?.code;
          return finish();
        },
      ]),
    ]);
    expect(await clinic.visits()).toHaveLength(1);
    // The one that lost was told, and not that it was booked.
    if (run) expect(line.outcome).toBe('done');
    else expect(line.outcome).toBe('refused');
    expect(caller.id).toBeTruthy();
  });

  it('is checked in a function too, which can answer the refusal', async () => {
    const w = await codeWorld(db);
    const clinic = await clinicOf(w);
    await clinic.visit(NINE, w.eve.id);
    const agent = await w.codeAgent(
      `export const tools = { book: tool({
        description: 'Book.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        async run(_input, ctx) {
          await ctx.upsert_record('visit', ${JSON.stringify(book(w.eve.id))});
          return 'booked';
        },
      }) };`,
      { tools },
    );
    const stop = w.work();
    await w.run(await w.start(agent.id), [
      call('book', {}),
      (turn) => {
        expect(JSON.stringify(turn.results[0])).toContain('slot_unavailable');
        return finish();
      },
    ]);
    await stop();
    expect(await clinic.visits()).toHaveLength(1);
  });

  it('can be moved to a free time and not to a taken one, and an old overlap can be edited', async () => {
    const w = await agentWorld(db);
    const clinic = await clinicOf(w);
    const taken = later(NINE, 3);
    await clinic.visit(taken, w.ada.id, 'Third');
    const agent = await w.agent({ tools });
    let first = '';
    const edit = (values: Record<string, unknown>) =>
      call('upsert_record', { object: 'visit', id: first, values });
    const saved = (turn: Parameters<typeof result>[0]) => {
      expect(result(turn).error).toBeUndefined();
      expect(JSON.stringify(result(turn).fields)).not.toContain('pending_review');
    };
    await w.run(await w.start(agent.id), [
      booking(w.eve.id, NINE, 'First'),
      async (turn) => {
        saved(turn);
        first = String(result(turn).id);
        // A person may book over it. What the agent then changes besides the time is its own.
        await clinic.visit(later(NINE, 0.5), w.eve.id, 'Second');
        return edit({ title: 'Renamed' });
      },
      (turn) => {
        saved(turn);
        return edit({ startsAt: later(NINE, 0.25) });
      },
      (turn) => {
        expectError(turn, 'slot_unavailable');
        // Within its own old time, which is no conflict with itself.
        return edit({ endsAt: later(NINE, 0.5) });
      },
      (turn) => {
        saved(turn);
        return edit({ startsAt: taken, endsAt: later(taken, 1), practitioner: w.ada.id });
      },
      (turn) => {
        expectError(turn, 'slot_unavailable');
        return edit({ startsAt: later(NINE, 2), endsAt: later(NINE, 3) });
      },
      (turn) => {
        saved(turn);
        return finish();
      },
    ]);
    const labels = (await clinic.visits()).map(({ label }) => label);
    expect(labels).toEqual(['Renamed', 'Second', 'Third']);
  });
});

describe('a member’s own calendar', () => {
  it('blocks a time, and one that stopped syncing never looks free', async () => {
    const w = await agentWorld(db);
    const clinic = await clinicOf(w);
    const calendar = await clinic.memberCalendar(w.eve.id);
    await calendar.busy(NINE, later(NINE, 1));
    await clinic.memberCalendar(w.ada.id, { lost: true });
    const agent = await w.agent({ tools });
    const read = (member: string) =>
      call('get_calendar', { members: [member], from: NINE, to: later(NINE, 2), busyOnly: true });
    await w.run(await w.start(agent.id), [
      read(w.eve.id),
      (turn) => {
        expect(result(turn).availability).toMatchObject([
          { coverage: 'complete', busy: [{ start: NINE }] },
        ]);
        return booking(w.eve.id);
      },
      (turn) => {
        expectError(turn, 'slot_unavailable');
        return booking(w.eve.id, later(NINE, 1));
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return read(w.ada.id);
      },
      (turn) => {
        expect(result(turn).availability).toMatchObject([{ coverage: 'unknown' }]);
        return booking(w.ada.id);
      },
      (turn) => {
        expectError(turn, 'slot_unavailable');
        return finish();
      },
    ]);
    expect(await clinic.visits()).toHaveLength(1);
  });

  it('does not count for recordsOnlyMembers, and a record does', async () => {
    const w = await agentWorld(db);
    const clinic = await clinicOf(w);
    const calendar = await clinic.memberCalendar(w.eve.id);
    await calendar.busy(NINE, later(NINE, 1));
    await clinic.visit(later(NINE, 2), w.eve.id);
    const agent = await w.agent({ tools, recordsOnlyMembers: [w.eve.id] });
    await w.run(await w.start(agent.id), [
      call('get_calendar', { members: [w.eve.id], from: NINE, to: later(NINE, 4), busyOnly: true }),
      (turn) => {
        expect(result(turn).availability).toMatchObject([
          { coverage: 'complete', busy: [{ start: later(NINE, 2) }] },
        ]);
        return booking(w.eve.id);
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return booking(w.eve.id, later(NINE, 2));
      },
      (turn) => {
        expectError(turn, 'slot_unavailable');
        return finish();
      },
    ]);
    await expect(
      w.agent({ tools, recordsOnlyMembers: ['somebody-who-left'] }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

it('checks a visit linked to a meeting too, for a member of recordsOnlyMembers', async () => {
  const w = await agentWorld(db);
  const clinic = await clinicOf(w);
  const calendar = await clinic.memberCalendar(w.eve.id);
  // Booked by an agent, since the time a person set would stand.
  const earlier = {
    ...w.caller,
    userId: undefined,
    actor: { type: 'agent' as const, id: 'earlier' },
  };
  const { id: linked } = await createRecord(w.sql, earlier as typeof w.caller, 'visit', {
    ...book(w.eve.id, later(NINE, 4), 'Linked').values,
    meeting: await calendar.meeting(later(NINE, 4)),
  });
  await clinic.visit(NINE, w.eve.id, 'Taken');
  const agent = await w.agent({ tools, recordsOnlyMembers: [w.eve.id] });
  const move = (startsAt: string) =>
    call('upsert_record', {
      object: 'visit',
      id: linked,
      values: { startsAt, endsAt: later(startsAt, 1) },
    });
  await w.run(await w.start(agent.id), [
    move(NINE),
    (turn) => {
      expectError(turn, 'slot_unavailable');
      return finish();
    },
  ]);
  // It also waits for a booking of the same time by another assignment.
  const free = later(NINE, 8);
  const answers = await Promise.all(
    [move(free), booking(w.eve.id, free)].map(async (first) => {
      let taken: unknown;
      await w.run(await w.start(agent.id), [
        first,
        (turn) => {
          taken = result(turn).error;
          return finish();
        },
      ]);
      return taken;
    }),
  );
  expect(answers.filter(Boolean)).toMatchObject([{ code: 'slot_unavailable' }]);
});

it('checks an event that takes time too, which is logged and not upserted', async () => {
  const w = await agentWorld(db);
  const clinic = await clinicOf(w);
  const change = await inWorkspace(w.sql, w.workspaceId, (tx) =>
    runSchemaChange(tx, {
      workspaceId: w.workspaceId,
      actor: w.caller.actor,
      scopes: ['schema:write', 'admin'],
      operations: [
        {
          op: 'create_object',
          object: {
            class: 'event',
            nameSingular: 'consultation',
            namePlural: 'consultations',
            labelSingular: 'Consultation',
            labelPlural: 'Consultations',
            fields: [
              { name: 'from', label: 'From', type: 'date_time' },
              { name: 'until', label: 'Until', type: 'date_time' },
              { name: 'host', label: 'Host', type: 'member' },
            ],
            calendar: { start: 'from', end: 'until', blocks: { field: 'host' } },
          },
        },
      ],
    }),
  );
  expect(change.status, JSON.stringify(change)).toBe('applied');
  await clinic.visit(NINE, w.eve.id);
  const agent = await w.agent({ tools: ['log_event'] });
  const log = (from: string) =>
    call('log_event', {
      type: 'consultation',
      channel: 'phone',
      title: 'Consultation',
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
      fields: { from, until: later(from, 1), host: w.eve.id },
    });
  await w.run(await w.start(agent.id), [
    log(NINE),
    (turn) => {
      expectError(turn, 'slot_unavailable');
      return log(later(NINE, 3));
    },
    (turn) => {
      expect(result(turn).error).toBeUndefined();
      return finish();
    },
  ]);
});

it('the guide’s function offers three free times inside opening hours', async () => {
  const w = await codeWorld(db);
  const clinic = await clinicOf(w);
  const code = required(
    [...agentsGuide.matchAll(/```ts\n([\s\S]+?)\n```/g)]
      .map(([, source]) => required(source))
      .find((source) => source.includes('offerTimes')),
  ).replace('<ID of the member who gives visits>', w.eve.id);
  const agent = await w.codeAgent(code, { tools: ['upsert_record'] });
  const stop = w.work();
  type Times = { member: string; startsAt: string; endsAt: string }[];
  let offered: Times = [];
  await w.run(await w.start(agent.id), [
    call('offerTimes', {}),
    async (turn) => {
      offered = result(turn).times as Times;
      expect(offered).toHaveLength(3);
      for (const { member, startsAt, endsAt } of offered) {
        expect(member).toBe(w.eve.id);
        expect(Date.parse(endsAt) - Date.parse(startsAt)).toBe(45 * 60_000);
        const [day, clock] = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Jerusalem',
          weekday: 'short',
          hour: '2-digit',
          minute: '2-digit',
        })
          .format(new Date(startsAt))
          .split(/,? /);
        expect(['Sun', 'Mon', 'Tue', 'Wed', 'Thu']).toContain(day);
        expect(required(clock) >= '09:00' && required(clock) <= '16:15').toBe(true);
      }
      // Somebody takes the first one, so it is not offered again.
      await clinic.visit(required(offered[0]).startsAt, w.eve.id);
      return call('offerTimes', {});
    },
    (turn) => {
      const times = result(turn).times as Times;
      expect(times).toHaveLength(3);
      expect(times.map(({ startsAt }) => startsAt)).not.toContain(required(offered[0]).startsAt);
      const { member, startsAt } = required(times[0]);
      return booking(member, startsAt);
    },
    (turn) => {
      expect(result(turn).error).toBeUndefined();
      return finish();
    },
  ]);
  await stop();
});
