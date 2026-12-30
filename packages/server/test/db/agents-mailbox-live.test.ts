import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { required } from '../helpers/agents.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';
import { address, liveMailbox, receivedAt, resend, until } from '../helpers/live-mailbox.js';

/**
 * One assignment on a real mailbox (agents-rebuild-step-1 §12). Nothing is
 * faked: an MCP client builds the agent, the worker and the extension queue
 * run, Anthropic answers, and Resend carries the mail. The person who replies
 * is another address on the mailbox's own domain, so no mail leaves it.
 *
 * It works from an inbox that exists, and creates and deletes nothing at
 * Resend. A deployment that uses the same inbox imports the messages too. Off
 * unless RETAINER_AGENTS_LIVE_INBOX names the inbox's address. Needs
 * ANTHROPIC_API_KEY and RESEND_INBOX_API_KEY:
 *   RETAINER_AGENTS_LIVE_INBOX=clinic@inbox.example.com pnpm --filter @retainer/server \
 *     exec vitest run --project integration test/db/agents-mailbox-live.test.ts
 * Writes what happened to RETAINER_AGENTS_LIVE_OUT when that is set.
 */
describe.skipIf(!address)('one assignment on a real mailbox', () => {
  let db: TestDatabase;
  let end: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    delete process.env.ANTHROPIC_BASE_URL;
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await end?.();
    await db?.drop();
  });

  it('sends an email, reads the reply, answers it and finishes', async () => {
    const report: Record<string, unknown> = {};
    const domain = required(address.split('@')[1]);
    const run = randomUUID().slice(0, 8);
    const danaAddress = `agents-live-${run}-dana@${domain}`;
    const live = await liveMailbox(db);
    end = live.end;
    const { accountId, use, errors, requests } = live;

    // As the guide says: the mailbox's ID comes from list_extensions.
    expect(JSON.stringify(await use('list_extensions'))).toContain(accountId);
    const agent = await use('create_agent', {
      name: 'Visit follow-up',
      definition: {
        instructions: [
          'You follow up with patients of the clinic after a visit.',
          'Email the patient to ask how the visit went, and wait for the reply.',
          'When they answer, thank them in one short reply in the same thread, and finish with what they said.',
        ].join('\n'),
        tools: ['get_context', 'email_send', 'email_reply'],
        channels: { email: { provider: 'resend_inbox', accountId } },
        limits: { days: 2, runs: 6, sends: 2, modelUsd: 2 },
      },
    });
    await use('set_agent_state', { agentId: agent.id, state: 'on' });
    const { assignment } = await use('start_assignment', {
      agentId: agent.id,
      goal: `Follow up with Dana Levi (${danaAddress}) about yesterday’s visit.`,
      idempotencyKey: `live-${run}`,
    });
    const assignmentId = assignment.id as string;
    const state = (wanted: string) =>
      until(`the assignment to be ${wanted}`, async () => {
        const now = await use('get_assignment', { assignmentId });
        if (['stopped', 'expired', 'needs_you'].includes(now.state) || errors.length)
          throw new Error(JSON.stringify({ now, errors: errors.map(String) }));
        return now.state === wanted ? now : undefined;
      });

    // The email reaches Dana's address, and she replies from it.
    const received = await until('the first email', async () => (await receivedAt(danaAddress))[0]);
    expect(received.from).toContain(address);
    await state('waiting');
    const answer = 'It went really well, thank you. The knee already feels better.';
    const replied = await resend<{ id: string }>('/emails', {
      method: 'POST',
      key: `dana-${run}`,
      body: JSON.stringify({
        from: `Dana Levi <${danaAddress}>`,
        to: [address],
        subject: `Re: ${received.subject}`,
        text: answer,
        headers: { 'In-Reply-To': received.message_id, References: received.message_id },
      }),
    });
    expect(replied.status, JSON.stringify(replied.body)).toBeLessThan(300);

    // The poll imports it, the reply wakes the assignment, and it answers and finishes.
    const done = await state('done');
    const thanks = await until('the second email', async () => (await receivedAt(danaAddress))[1]);
    const { items: actions } = await use('list_assignment_actions', { assignmentId });
    const { items: runs } = await use('list_assignment_runs', { assignmentId });
    const tools = actions.map((a: { tool: string; status: string }) => `${a.tool}: ${a.status}`);
    expect(tools).toEqual(expect.arrayContaining(['email_send: done', 'email_reply: done']));
    Object.assign(report, {
      first: { subject: received.subject, text: received.text },
      reply: answer,
      second: { subject: thanks.subject, text: thanks.text },
      outcome: done.outcome,
      actions: tools.reverse(),
      failed: actions.filter((action: { status: string }) => action.status === 'failed'),
      runs: runs
        .reverse()
        .map((r: { number: number; ending?: { kind: string }; modelUsd: number }) => ({
          number: r.number,
          ending: r.ending?.kind,
          usd: r.modelUsd,
        })),
    });

    // What Resend does with a key it has seen, and whether a send can be found without its answer.
    const count = async () => (await receivedAt(danaAddress)).length;
    const sent = requests.filter(({ path }) => /\/(?:send|reply)$/.test(path));
    const before = await count();
    const replays: unknown[] = [];
    for (const original of sent) {
      const again = await resend<{ id?: string }>(original.path, {
        method: 'POST',
        key: required(original.key),
        ...(original.body !== undefined && { body: original.body }),
      });
      replays.push({
        call: original.path.split('/').at(-1),
        first: original.status,
        again: again.status,
        sameEmailId: again.body?.id === original.id,
      });
    }
    await delay(20_000);
    const draft = sent.find(({ path }) => path.endsWith('/send'))?.path.replace(/\/send$/, '');
    const lookup = draft ? await resend<Record<string, unknown>>(draft) : undefined;
    Object.assign(report, {
      repeatedKey: { replays, emailsBefore: before, emailsAfter: await count() },
      lookupByDraft: {
        status: lookup?.status,
        fields: Object.keys(lookup?.body ?? {}),
        namesTheSentEmail: JSON.stringify(lookup?.body ?? {}).includes(sent[0]?.id ?? '-'),
      },
      requests: requests.map(({ path, status, key }) => ({
        call: path.replace(/[0-9a-f-]{36}/g, '…'),
        status,
        keyed: !!key,
      })),
    });
    if (process.env.RETAINER_AGENTS_LIVE_OUT)
      writeFileSync(process.env.RETAINER_AGENTS_LIVE_OUT, `${JSON.stringify(report, null, 2)}\n`);
  }, 900_000);
});
