import { afterAll, beforeAll, expect, it } from 'vitest';
import { createRecord } from '../../src/records/service.js';
import { agentWorld, call, finish, required } from '../helpers/agents.js';
import { type Clock, realNow, startClock } from '../helpers/clinic-evals/clock.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';

/** The clock of the clinic's evals, which run only when asked. */
let db: TestDatabase;
let clock: Clock;
beforeAll(async () => {
  db = await createTestDatabase();
  clock = await startClock(db);
});
afterAll(async () => {
  clock?.stop();
  await db?.drop();
});

it('moves the server, stored times and what comes due together', async () => {
  const w = await agentWorld(db);
  await clock.set('2027-01-10T08:00:00Z');
  const near = (at: Date | string, expected: string) =>
    expect(Math.abs(new Date(at).getTime() - Date.parse(expected))).toBeLessThan(60_000);
  near(new Date(), '2027-01-10T08:00:00Z');
  const { id } = await createRecord(w.sql, w.caller, 'person', { name: { first: 'Dana' } });
  const [row] = await w.owner`select r.created_at,a.created_at as claimed from records r
    join field_assertions a on a.record_id=r.id where r.id=${id} limit 1`;
  near(row?.created_at, '2027-01-10T08:00:00Z');
  near(row?.claimed, '2027-01-10T08:00:00Z');

  const job = await w.start((await w.agent()).id);
  const { load } = await w.run(job, [
    call('wakeup_set', { inMinutes: 60 * 24 * 3, reason: 'Look again.' }),
    () => call('wait', { for: 'wakeup', note: 'Three days.' }),
  ]);
  expect(JSON.stringify(load)).toContain('10 Jan 2027');
  await clock.set('2027-01-12T08:00:00Z');
  await w.engine.tick(w.workspaceId, 50, 'agent');
  expect(await w.claim(job)).toBeUndefined();
  await clock.set('2027-01-13T08:01:00Z');
  await w.engine.tick(w.workspaceId, 50, 'agent');
  const due = required(await w.claim(job));
  await due.open();
  await due.answer(finish());
  expect(new Date() > new Date(realNow())).toBe(true);
});
