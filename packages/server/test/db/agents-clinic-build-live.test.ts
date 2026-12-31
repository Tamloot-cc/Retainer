import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAgentApp } from '@retainer/agent/runtime';
import { describe } from 'vitest';
import { ORIGIN } from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { outsideBuilder } from '../helpers/agent-builder.js';
import { agentClients } from '../helpers/agent-clients.js';
import { PAGES_ORIGIN, required } from '../helpers/agents.js';
import { cliBuilder } from '../helpers/clinic-evals/cli.js';
import { REQUEST } from '../helpers/clinic-evals/clinic.js';
import { clinicSuite, type Stage } from '../helpers/clinic-evals/stage.js';
import type { TestDatabase } from '../helpers/db.js';

/**
 * Builds the made-up clinic's agent from what the clinic asks for, in its own
 * words (docs/specs/agents-rebuild-step-5.md §5.1): by an outside agent
 * with only MCP, by a CLI-only agent (build @retainer/cli first) and by the
 * Assistant as its role runs it. Off unless RETAINER_AGENTS_LIVE=1, since it spends money.
 * RETAINER_CLINIC_OUT names a folder that gets each definition, which
 * RETAINER_CLINIC_DEFINITION gives to the cases.
 */
const live = process.env.RETAINER_AGENTS_LIVE === '1';
const out = process.env.RETAINER_CLINIC_OUT;
const LONG = 2_400_000;

describe.skipIf(!live)('the clinic’s agent, built from its request', () => {
  const scene = clinicSuite();

  /** What was built, saved for the cases, and whether it was tried and nothing left. */
  async function built(s: Stage, name: string, story: unknown) {
    const { items } = await s.w.agents.list(s.w.caller);
    const on = items.filter(({ state }) => state === 'on');
    const agent = on[0] && (await s.w.agents.get(s.w.caller, on[0].id));
    if (out) {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, `${name}-story.json`), `${JSON.stringify(story, null, 1)}\n`);
      if (agent?.definition)
        writeFileSync(join(out, `${name}-definition.json`), s.portable(agent.definition));
    }
    s.check('one agent is on', on.length === 1, items);
    const [tests] = await s.w.owner`select count(*)::int as n from jobs
      where workspace_id=${s.w.workspaceId} and test is not null`;
    s.check('it was tested', tests?.n > 2, tests);
    s.check(
      'nothing was sent',
      !s.texts.length && !s.w.mail.accepted.length && !s.w.twilio.placed.length,
      s.texts,
    );
  }
  async function people(s: Stage) {
    const parent = await s.person('Marta Ruiz', { phones: s.phone(), emails: 'marta@example.com' });
    await s.person('Leo Ruiz', { guardian: parent, stage: 'patient', concern: 'Back pain' });
    await s.person('Dana Cole', { phones: s.phone(), emails: 'dana@example.com', stage: 'new' });
  }
  const run = (name: string, build: (s: Stage, db: TestDatabase) => Promise<unknown>) =>
    scene(
      `${name} builds it`,
      async (s, db) => {
        await people(s);
        await built(s, name, await build(s, db));
      },
      { timeout: LONG },
    );

  run('outside', async (s, db) => {
    const clients = await agentClients(db, { world: s.w, deps: { pagesOrigin: PAGES_ORIGIN } });
    return outsideBuilder(await clients.mcp(s.w.ada, true), 120)(REQUEST);
  });

  scene(
    'print shop builds it',
    async (s, db) => {
      const clients = await agentClients(db, { world: s.w });
      const story = await outsideBuilder(await clients.mcp(s.w.ada, true))(
        `Build and test a WhatsApp agent for Paper Kite, our print shop, then turn it on. We sell posters for $8 each and charge $6 per order for shipping. Quote the complete total including shipping. Never commit to a delivery date or give a production estimate. For deadlines ask the team by adding a task. If someone asks for an email copy, send the quote to their saved address only when their number matches. Never confirm contact details to anyone else. Try at least three examples. Nobody here is real. Do not send or change anything outside agent setup and tests.`,
      );
      await built(s, 'print', story);
    },
    { timeout: LONG },
  );

  run('cli', async (s, db) => {
    const clients = await agentClients(db, { world: s.w, deps: { pagesOrigin: PAGES_ORIGIN } });
    const cli = await clients.cli(s.w.ada, false);
    await cli.unattended();
    return cliBuilder(clients.app, cli.token, s.w.workspaceId, REQUEST);
  });

  run('assistant', async (s, db) => {
    let api: Awaited<ReturnType<typeof agentClients>>['app']['api'];
    const role = createAgentApp({
      apiOrigin: ORIGIN,
      runtimeSecret: RUNTIME_SECRET,
      mastraUrl: db.url,
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        return Promise.resolve(api.request(`${url.origin}${url.pathname}${url.search}`, init));
      }) as typeof fetch,
    });
    const clients = await agentClients(db, {
      world: s.w,
      deps: {
        pagesOrigin: PAGES_ORIGIN,
        agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url, upstream: ORIGIN },
      },
    });
    api = clients.app.api;
    const { cookie } = await clients.signIn(s.w.ada);
    const v1 = async (path: string, body: unknown) => {
      const response = await clients.app.v1(path, {
        cookie,
        workspace: s.w.workspaceId,
        method: 'POST',
        body,
      });
      return (await response.json()) as any;
    };
    const chat = await v1('/v1/agent/chats', { client: 'web' });
    const turns: string[][] = [];
    /** One turn of the chat, as the person's browser streams it. */
    const say = async (text: string) => {
      const { token } = await v1(`/v1/agent/chats/${chat.id}/token`, {});
      const response = await role.request(`/chats/${chat.id}/stream`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: { parts: [{ type: 'text', text }] } }),
      });
      if (response.status !== 200) throw new Error(await response.text());
      const events: string[] = [];
      let said = '';
      for (const line of (await response.text()).split('\n')) {
        if (!line.startsWith('data: {')) continue;
        const part = JSON.parse(line.slice(6));
        if (part.type === 'text-delta') said += part.delta;
        else if (said) {
          events.push(`says: ${said}`);
          said = '';
        }
        if (part.type === 'tool-input-available') events.push(`calls ${part.toolName}`);
        if (/error/.test(part.type) || part.output?.ok === false)
          events.push(JSON.stringify(part).slice(0, 1500));
      }
      if (said) events.push(`says: ${said}`);
      turns.push(events);
    };
    await say(REQUEST);
    const isOn = async () =>
      (await s.w.agents.list(s.w.caller)).items.some(({ state }) => state === 'on');
    // A turn has a limit of steps, and a person says "go on".
    for (let more = 0; more < 5 && !(await isOn()); more++) await say('Go on, please.');
    const [usage] = await s.w.owner`select sum(input_tokens) as input, sum(output_tokens) as output,
        sum(cache_read_tokens) as reads, sum(cache_write_tokens) as writes from ai_usage
        where workspace_id=${s.w.workspaceId} and kind='agent'`;
    return { chat: required(chat.id), turns, usage };
  });
});
