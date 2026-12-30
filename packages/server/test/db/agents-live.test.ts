import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRecord, readRecord } from '../../src/records/service.js';
import { deployedAgents } from '../helpers/agent-role.js';
import { required } from '../helpers/agents.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';

/**
 * The end-to-end scenario of agents-rebuild-step-1 §11 with the real model:
 * the worker, the agent role's Mastra loop, the run routes and Postgres are
 * the real ones, and only the mailbox is the recording fake. Off unless
 * RETAINER_AGENTS_LIVE=1, since it spends money and needs ANTHROPIC_API_KEY:
 *   RETAINER_AGENTS_LIVE=1 pnpm --filter @retainer/server exec vitest run \
 *     --project integration test/db/agents-live.test.ts
 * Writes what happened to RETAINER_AGENTS_LIVE_OUT when that is set.
 */
const live = process.env.RETAINER_AGENTS_LIVE === '1';
const DANA = 'dana@example.com';

describe.skipIf(!live)('the scenario against Anthropic', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    delete process.env.ANTHROPIC_BASE_URL;
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('sends, waits with a wake-up, reads the reply, writes, asks and finishes', async () => {
    const { w, worker, ended, errors } = await deployedAgents(db, 180_000);
    const person = (
      await createRecord(w.sql, w.caller, 'person', {
        name: { first: 'Dana', last: 'Levi' },
        emails: DANA,
      })
    ).id;
    const agent = await w.agent({
      instructions: [
        'You follow up with patients of the clinic after a visit.',
        'First email the patient to ask how the visit went, set a wake-up three days ahead in case they do not answer, and wait for the reply.',
        'When the patient answers, write a short summary of their answer to the jobTitle field of their person record.',
        'Then ask the member who started the assignment whether to offer a follow-up visit, with the options Yes and No.',
        'When the member has answered, finish and say what was decided.',
      ].join('\n'),
    });
    const id = await w.start(agent.id, {
      goal: 'Follow up with Dana Levi about yesterday’s visit.',
      about: person,
    });
    const report: Record<string, unknown> = {};

    // Run 1: the email, the wake-up, the wait.
    expect(await worker.pass()).toBe(1);
    await ended(id, 1);
    expect(errors).toEqual([]);
    expect(w.mail.accepted).toHaveLength(1);
    const sent = required(w.mail.accepted[0]);
    expect(sent.to).toEqual([DANA]);
    const waiting = await w.agents.getAssignment(w.caller, id);
    expect(waiting.state).toBe('waiting');
    expect(waiting.openItems.wakeups).toHaveLength(1);
    const wakeAt = Date.parse(required(waiting.openItems.wakeups[0]).at);
    expect(Math.abs(wakeAt - (Date.now() + 3 * 86_400_000))).toBeLessThan(86_400_000);
    report.email = { subject: sent.subject, body: sent.body };

    // Run 2: the reply arrives, the agent writes the field and asks.
    await w.deliver({
      threadId: sent.threadId,
      from: DANA,
      text: 'It went really well, thank you. The knee already feels better.',
    });
    expect(await worker.pass()).toBe(1);
    await ended(id, 2);
    const asked = await w.agents.getAssignment(w.caller, id);
    expect(asked.state).toBe('needs_you');
    const question = required(asked.openItems.questions[0]);
    expect(question.options).toEqual(['Yes', 'No']);
    const record = JSON.stringify(await readRecord(w.sql, w.caller, person));
    expect(record).toContain('jobTitle');
    report.question = question.question;
    report.record = (await w.owner`select data from records where id=${person}`)[0]?.data;

    // Run 3: the member answers, the agent finishes.
    await w.agents.answer(w.caller, id, question.id, { option: 'No' });
    expect(await worker.pass()).toBe(1);
    await ended(id, 3);
    const done = await w.agents.getAssignment(w.caller, id);
    expect(done.state).toBe('done');
    expect(done.openItems.wakeups).toEqual([]);
    expect(w.mail.accepted).toHaveLength(1);
    report.outcome = done.outcome;
    report.limits = done.limits;
    report.runs = (await w.agents.runs(w.caller, id)).items.reverse().map((run) => ({
      number: run.number,
      ending: run.ending?.kind,
      answers: run.modelAnswers,
      usd: run.modelUsd,
    }));
    report.actions = (await w.agents.actions(w.caller, id)).items
      .reverse()
      .map((action) => `${action.tool}: ${action.status}`);
    if (process.env.RETAINER_AGENTS_LIVE_OUT)
      writeFileSync(process.env.RETAINER_AGENTS_LIVE_OUT, `${JSON.stringify(report, null, 2)}\n`);
  }, 600_000);
});
