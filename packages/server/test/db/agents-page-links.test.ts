import { describe, expect, it } from 'vitest';
import { openPage, stopPageLink, unpublishPage } from '../../src/pages/service.js';
import { clinicOf } from '../helpers/agent-clinic.js';
import { codeWorld } from '../helpers/agent-code.js';
import {
  agentWorld,
  call,
  expectError,
  finish,
  PAGES_ORIGIN,
  required,
  result,
} from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** Links to published pages (docs/specs/agents-rebuild-step-5.md §4.1). */
const db = useTestDatabase();
const ADDRESS = new RegExp(`^${PAGES_ORIGIN}/p/[\\w-]{43}$`);
const tokenOf = (url: unknown) => required(String(url).split('/p/')[1]);

/** Everything the server keeps of an assignment, as text. */
const kept = async (w: Awaited<ReturnType<typeof agentWorld>>, id: string) => {
  const rows = await w.owner`select to_jsonb(a) as row from job_actions a where job_id=${id}
    union all select to_jsonb(d) from job_decisions d where job_id=${id}
    union all select to_jsonb(i) from job_inbox i where job_id=${id}`;
  return JSON.stringify(rows);
};

describe('the model', () => {
  it('gets one address per page and record, which no log has', async () => {
    const w = await agentWorld(db);
    const clinic = await clinicOf(w);
    const [page, dana] = [await clinic.page(), await clinic.patient('Dana')];
    const agent = await w.agent({ tools: ['page_link'] });
    const id = await w.start(agent.id);
    let url = '';
    const run = await w.run(id, [
      call('page_link', { page, record: dana }),
      (turn) => {
        expect(result(turn)).toEqual({
          id: expect.any(String),
          url: expect.stringMatching(ADDRESS),
        });
        url = String(result(turn).url);
        return call('page_link', { page, record: dana });
      },
      (turn) => {
        expect(result(turn).url).toBe(url);
        return finish();
      },
    ]);
    // The run after it, or another worker, reads the same address again.
    const [first] = (await w.actions(id)).filter(({ operation }) => operation === 'page_link');
    expect(first?.result).toEqual({ id: expect.any(String) });
    expect(await w.runtime.carry(run.lease, required(first).id).catch(() => null)).not.toBe(url);
    expect(await kept(w, id)).not.toContain(tokenOf(url));
    expect((await w.job(id)).send_count).toBe(0);
    const { items } = await w.agents.actions(w.caller, id, { limit: 50 });
    expect(JSON.stringify(items)).not.toContain(tokenOf(url));
  });

  it('reads back what it wrote without showing the address in the log', async () => {
    const w = await agentWorld(db);
    const clinic = await clinicOf(w);
    const [page, dana] = [await clinic.page(), await clinic.patient('Dana')];
    const id = await w.start((await w.agent({ tools: ['page_link'] })).id);
    let url = '';
    await w.run(id, [
      call('page_link', { page, record: dana }),
      (turn) => {
        url = String(result(turn).url);
        return call('notes_update', { notes: `I gave her ${url}` });
      },
      // The key alone, as a template takes it.
      () => call('notes_update', { notes: tokenOf(url) }),
      call('history_read', { kinds: ['action'] }),
      (turn) => {
        expect(JSON.stringify(result(turn))).toContain('I gave her');
        expect(JSON.stringify(result(turn))).not.toContain(tokenOf(url));
        return finish();
      },
    ]);
    const { items } = await w.agents.actions(w.caller, id, { limit: 50 });
    expect(items.filter(({ tool }) => tool === 'history_read')).toHaveLength(1);
    expect(JSON.stringify(items)).not.toContain(tokenOf(url));
  });

  it('is offered it only when listed, and told what is wrong with a page', async () => {
    const w = await agentWorld(db);
    const clinic = await clinicOf(w);
    const without = await w.start((await w.agent({ tools: ['search'] })).id);
    const session = required(await w.claim(without));
    await session.open();
    const { load } = session;
    if (load.ended || load.pending) throw new Error('not opened');
    expect(load.tools.map(({ name }) => name)).not.toContain('page_link');

    const [draft, page] = [await clinic.page({ publish: false }), await clinic.page()];
    const id = await w.start((await w.agent({ tools: ['page_link'] })).id);
    await w.run(id, [
      call('page_link', { page: draft, record: await clinic.patient('Dana') }),
      (turn) => {
        expectError(turn, 'page_not_published');
        return call('page_link', { page });
      },
      (turn) => {
        expectError(turn, 'page_record_required');
        return call('page_link', { page, record: page });
      },
      (turn) => {
        expectError(turn, 'invalid_input');
        return finish();
      },
    ]);
  });

  it('shows a changed record at the same address, and gives no address that was stopped', async () => {
    const w = await agentWorld(db);
    const clinic = await clinicOf(w);
    const dana = await clinic.patient('Dana');
    const page = await clinic.page();
    const agent = await w.agent({ tools: ['page_link', 'upsert_record'] });
    const id = await w.start(agent.id);
    let link: Record<string, unknown> = {};
    await w.run(id, [
      call('page_link', { page, record: dana }),
      async (turn) => {
        link = result(turn);
        expect((await openPage(w.sql, tokenOf(link.url))).html).not.toContain('After');
        return call('upsert_record', { object: 'person', id: dana, values: { jobTitle: 'After' } });
      },
      async () => {
        expect((await openPage(w.sql, tokenOf(link.url))).html).toContain('After');
        return call('page_link', { page, record: dana });
      },
      (turn) => {
        expect(result(turn).url).toBe(link.url);
        return finish();
      },
    ]);
    await stopPageLink(clinic.host, w.caller, String(link.id));
    const next = await w.start(agent.id);
    await w.run(next, [
      // A stopped one is not given again. A new one is, since nothing forbids it.
      call('page_link', { page, record: dana }),
      async (turn) => {
        expect(result(turn).url).not.toBe(link.url);
        await unpublishPage(clinic.host, w.caller, page);
        return call('page_link', { page, record: dana });
      },
      (turn) => {
        expectError(turn, 'page_not_published');
        return finish();
      },
    ]);
  });
});

it('gives two assignments that ask at once one address', async () => {
  const w = await agentWorld(db);
  const clinic = await clinicOf(w);
  const [page, dana] = [await clinic.page(), await clinic.patient('Dana')];
  const agent = await w.agent({ tools: ['page_link'] });
  const urls: unknown[] = [];
  await Promise.all(
    [await w.start(agent.id), await w.start(agent.id), await w.start(agent.id)].map((id) =>
      w.run(id, [
        call('page_link', { page, record: dana }),
        (turn) => {
          urls.push(result(turn).url);
          return finish();
        },
      ]),
    ),
  );
  expect(urls).toHaveLength(3);
  expect(new Set(urls).size).toBe(1);
  expect(await w.owner`select 1 from page_links where page_id=${page}`).toHaveLength(1);
});

describe('code', () => {
  const SEND = (page: string) => `export const tools = {
    sendCard: tool({
      description: 'Email the card.',
      input: { type: 'object', properties: { patientId: { type: 'string' } },
        required: ['patientId'], additionalProperties: false },
      async run(input, ctx) {
        const link = await ctx.page_link('link', { page: '${page}', record: input.patientId });
        await ctx.email_send('email', { to: ['dana@example.com'], subject: 'Your card', text: link.url });
        return link;
      },
    }),
  };`;

  it('gets the same address after a crash, and its result keeps none', async () => {
    const w = await codeWorld(db);
    const clinic = await clinicOf(w);
    const [page, dana] = [await clinic.page(), await clinic.patient('Dana')];
    const agent = await w.codeAgent(SEND(page), { tools: ['search'] });
    const id = await w.start(agent.id);
    const child = await w.childWorker();
    const died = new Promise((resolve) => child.once('exit', resolve));
    let killed = false;
    w.hooks.before = (step) => {
      if (killed || step.step !== 'email') return undefined;
      killed = true;
      child.kill('SIGKILL');
      return died;
    };
    const first = required(await w.claim(id));
    await first.open();
    const saved = await first.save(call('sendCard', { patientId: dana }));
    const role = w.runtime
      .carry(first.lease, required((saved.ended ? [] : saved.calls)[0]).actionId)
      .catch(() => null);
    await died;
    await w.expireLease(id);
    await role;
    const stop = w.work();
    await w.run(id, [finish()]);
    await stop();
    expect(await w.owner`select 1 from page_links where page_id=${page}`).toHaveLength(1);
    const sent = w.mail.accepted.map(({ body }) => body);
    // Whether the first email left is unknown to the test, but every one has the one address.
    expect(new Set(sent).size).toBeLessThanOrEqual(1);
    for (const body of sent) expect(body).toMatch(ADDRESS);
    const call_ = await w.callOf(id);
    expect(JSON.stringify(call_.result ?? {})).not.toMatch(/\/p\/[\w-]{43}/);
  });

  it('keeps the address out of the reason of a refusal', async () => {
    const w = await codeWorld(db);
    w.work();
    const clinic = await clinicOf(w);
    const [page, dana] = [await clinic.page(), await clinic.patient('Dana')];
    const agent = await w.codeAgent(
      `export const tools = {
        act: tool({
          description: 'Refuses.',
          input: { type: 'object', properties: {}, additionalProperties: false },
          async run(_input, ctx) {
            const link = await ctx.page_link('link', { page: '${page}', record: '${dana}' });
            return refuse('Not sent: ' + link.url);
          },
        }),
      };`,
      { tools: [] },
    );
    const id = await w.start(agent.id);
    await w.run(id, [call('act', {}), finish()]);
    const kept = JSON.stringify([await w.callOf(id), await w.agents.actions(w.caller, id)]);
    expect(kept).toContain('Not sent: ');
    expect(kept).not.toMatch(/\/p\/[\w-]{43}/);
  });

  it('keeps the key alone out of a result, and out of a send nobody knows the end of', async () => {
    const w = await codeWorld(db);
    w.work();
    const clinic = await clinicOf(w);
    const [page, dana] = [await clinic.page(), await clinic.patient('Dana')];
    const agent = await w.codeAgent(
      `export const tools = {
        act: tool({
          description: 'Sends the card.',
          input: { type: 'object', properties: {}, additionalProperties: false },
          async run(_input, ctx) {
            const link = await ctx.page_link('link', { page: '${page}', record: '${dana}' });
            await ctx.email_send('email', { to: ['dana@example.com'], subject: 'Card', text: link.url });
            return { token: link.url.split('/p/')[1] };
          },
        }),
      };`,
      { tools: [] },
    );
    const id = await w.start(agent.id);
    await w.run(id, [call('act', {}), call('wait', { for: 'reply', note: 'x' })]);
    expect((await w.callOf(id)).result).toEqual({ token: '…' });
    await w.owner`update job_actions set status='unknown'
      where job_id=${id} and tool='email_send'`;
    const { openItems } = await w.agents.getAssignment(w.caller, id);
    expect(openItems.unknownActions).toMatchObject([
      { tool: 'email_send', input: { body: `${PAGES_ORIGIN}/p/…` } },
    ]);
  });

  it('in a test gets an address that opens nothing, and issues none', async () => {
    const w = await codeWorld(db);
    const clinic = await clinicOf(w);
    const [page, dana] = [await clinic.page(), await clinic.patient('Dana')];
    const agent = await w.codeAgent(SEND(page), { tools: ['page_link'] });
    const stop = w.work();
    const receipt = await w.agents.test(w.caller, agent.id, {
      versionId: required(agent.versionId),
      goal: 'Send the card.',
      idempotencyKey: 'test-1',
    });
    if (receipt.result !== 'started') throw new Error('not started');
    await w.run(receipt.assignmentId, [
      call('page_link', { page, record: dana }),
      (turn) => {
        expect(result(turn).url).toMatch(ADDRESS);
        return call('sendCard', { patientId: dana });
      },
      finish(),
    ]);
    await stop();
    expect(await w.owner`select 1 from page_links where page_id=${page}`).toHaveLength(0);
    expect(w.mail.accepted).toEqual([]);
  });
});
