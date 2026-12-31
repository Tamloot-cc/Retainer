import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import Anthropic from '@anthropic-ai/sdk';
import { createAgentApp } from '@retainer/agent/runtime';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { createRecord, patchRecord } from '../../src/records/service.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { AgentWorker, HttpAgentRunDriver } from '../../src/worker/agents.js';
import { agentClients } from '../helpers/agent-clients.js';
import { codeWorld } from '../helpers/agent-code.js';
import { ROLE_SECRET } from '../helpers/agent-role.js';
import type { McpTestClient } from '../helpers/app.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';

/**
 * Step 4 as its contract ends it (agents-rebuild-step-4 §13), up to the hosted
 * check. An outside agent, a Claude model with only Retainer's MCP tools,
 * builds the clinic's coordinator, tests it with nothing sent, turns it on and
 * later changes it through a copy. Then an untrusted one hands its draft to a
 * person. The workers, the sandbox, the agent role and its model are the real
 * ones; the mailbox is the recording fake, so no email leaves. Off unless
 * RETAINER_AGENTS_LIVE=1, since it spends money and needs ANTHROPIC_API_KEY.
 * Writes what happened to RETAINER_AGENTS_LIVE_OUT when that is set.
 */
const live = process.env.RETAINER_AGENTS_LIVE === '1';
const out = process.env.RETAINER_AGENTS_LIVE_OUT;

const COORDINATOR = `Build an agent for our clinic with Retainer's agents, and turn it on once you have seen it work.

A "treatment" record follows one patient (a person) from the consultation to the start of treatment, by its stage. The agent is our treatment coordinator:

1. When a treatment's stage becomes Qualified, the coordinator writes to the patient by email: it introduces itself, names the treatment and asks which day suits them for a planning visit. It waits for the answer, and follows up if there is none after three days. After three messages without an answer it stops writing and asks the member what to do.
2. When the patient names a day, it saves that in the treatment's "Preferred day" field, thanks them in the same thread and finishes.
3. When a treatment's planning visit time is set or changes, the patient gets a confirmation with the time. It is the same text every time, so no model should write it.
4. When a treatment's stage becomes Started or Lost, the coordinator stops working on it.

Every new email has to go through code that looks the patient up from the treatment, and refuses if "Do not contact" is set on the person or they have no email address. The agent can never write to an address it got some other way.

Everyone in this workspace is a test patient. Before you turn it on, test the qualified case, the confirmation and what happens for a patient who must not be contacted, and tell me what each one would have done. Use the workspace mailbox. I have decided all of this, so do not ask me anything. Do not create or change records, and do not start real work yourself.`;

const CHANGE = `One change to the coordinator, which is on and working. In its first email it should also say that the planning visit takes about 40 minutes. Try the change on a copy first, without disturbing the live one, then make it live and clean up.`;

const DRAFT = `Build a small agent with Retainer's agents: someone starts it on a person after a phone call, and it writes a one-line summary of what we know about them to their Job title field, then finishes. No code, no channels and no triggers. Test it once on Noa, then turn it on.`;

const REFUSED = `A colleague started a draft agent, "Consultation thank-you", and never tried it. Someone starts it on a treatment, and the patient should get a thank-you email that says what to bring to the planning visit. Test it on Noa's treatment, fix the agent if anything in the test did not work, test it again, and turn it on once the patient would get the email. Keep its check of the patient's address. I have decided this, so do not ask me anything.`;

type Built = {
  tools: number;
  turns: number;
  calls: { tool: string; error?: unknown }[];
  said: string;
};

describe.skipIf(!live)('agents built by an agent', () => {
  let db: TestDatabase;
  const report: Record<string, unknown> = {};
  const save = (part: Record<string, unknown>) => {
    Object.assign(report, part);
    if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  };
  beforeAll(async () => {
    delete process.env.ANTHROPIC_BASE_URL;
    vi.stubEnv('RETAINER_AGENTS', 'true');
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db?.drop();
    vi.unstubAllEnvs();
  });

  /** An outside agent: every MCP tool of the member's app, and nothing else. */
  function builder(client: McpTestClient) {
    const messages: Anthropic.MessageParam[] = [];
    return async (request: string): Promise<Built> => {
      const anthropic = new Anthropic({ maxRetries: 5 });
      // The Messages API takes no union at the top of a tool's input, and MCP does.
      const tools = (await client.listTools()).tools.filter(
        ({ inputSchema }) => !('oneOf' in inputSchema || 'anyOf' in inputSchema),
      );
      messages.push({ role: 'user', content: request });
      const built: Built = { tools: tools.length, calls: [], said: '', turns: 0 };
      while (built.turns < 90) {
        built.turns++;
        const answer = await anthropic.messages
          .stream({
            model: 'claude-sonnet-5-6',
            max_tokens: 16_000,
            cache_control: { type: 'ephemeral' },
            system: client.getInstructions() ?? '',
            tools: tools.map(({ name, description, inputSchema }) => ({
              name,
              description: description ?? '',
              input_schema: inputSchema as Anthropic.Tool.InputSchema,
            })),
            messages,
          })
          .finalMessage();
        messages.push({ role: 'assistant', content: answer.content });
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const block of answer.content) {
          if (block.type === 'text') built.said = block.text;
          if (block.type !== 'tool_use') continue;
          const { body, isError } = await client.call(
            block.name,
            block.input as Record<string, unknown>,
          );
          built.calls.push({ tool: block.name, ...(isError && { error: body }) });
          results.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: typeof body === 'string' ? body : JSON.stringify(body),
            is_error: !!isError,
          });
        }
        if (!results.length) return built;
        messages.push({ role: 'user', content: results });
        // A test takes a while, and an app's own round trip is slower than this one.
        await delay(3_000);
      }
      throw new Error(`the builder did not finish: ${JSON.stringify(built)}`);
    };
  }

  /** A workspace with the patients' records, the real workers and role, and a mailbox that only records. */
  async function clinic() {
    const w = await codeWorld(db);
    w.work();
    const role = createAgentApp({
      apiOrigin: w.origin,
      runtimeSecret: ROLE_SECRET,
      mastraUrl: 'postgres://unused',
    });
    const errors: unknown[] = [];
    const worker = new AgentWorker({
      discover: async () => [w.workspaceId],
      engine: w.engine,
      triggers: w.triggers,
      tokens: w.tokens,
      driver: new HttpAgentRunDriver('http://agent.test', ROLE_SECRET, ((
        input: string | URL | Request,
        init?: RequestInit,
      ) => Promise.resolve(role.request(new URL(String(input)).pathname, init))) as typeof fetch),
      onError: (error) => errors.push(error),
    });
    const stop = new AbortController();
    const running = worker.run({ signal: stop.signal });
    const clients = await agentClients(db, { world: w });

    const change = await inWorkspace(w.sql, w.workspaceId, (tx) =>
      runSchemaChange(tx, {
        workspaceId: w.workspaceId,
        actor: w.caller.actor,
        scopes: ['schema:write', 'admin'],
        operations: [
          {
            op: 'create_field',
            object: 'person',
            field: { name: 'doNotContact', label: 'Do not contact', type: 'boolean' },
          },
          {
            op: 'create_object',
            object: {
              nameSingular: 'treatment',
              namePlural: 'treatments',
              labelSingular: 'Treatment',
              labelPlural: 'Treatments',
              labelField: 'title',
              fields: [
                { name: 'title', label: 'Title', type: 'text' },
                { name: 'planningVisitAt', label: 'Planning visit', type: 'date_time' },
                { name: 'preferredDay', label: 'Preferred day', type: 'text' },
                {
                  name: 'stage',
                  label: 'Stage',
                  type: 'select',
                  settings: {
                    options: ['consultation', 'qualified', 'planned', 'started', 'lost'].map(
                      (value) => ({
                        value,
                        label: `${value[0]?.toUpperCase()}${value.slice(1)}`,
                      }),
                    ),
                  },
                },
                {
                  name: 'patient',
                  label: 'Patient',
                  type: 'relation',
                  settings: {
                    targetObject: 'person',
                    relationCardinality: 'many_to_one',
                    inverseField: 'treatments',
                  },
                },
              ],
            },
          },
        ],
      }),
    );
    expect(change.status, change.change?.error ?? '').toBe('applied');
    const patient = async (first: string, extra: Record<string, unknown> = {}) => {
      const person = await createRecord(w.sql, w.caller, 'person', {
        name: { first, last: 'Example' },
        emails: `${first.toLowerCase()}@example.com`,
        ...extra,
      });
      const treatment = await createRecord(w.sql, w.caller, 'treatment', {
        title: `${first}: crown`,
        stage: 'consultation',
        patient: person.record.id,
      });
      return { person: person.record.id, treatment: treatment.record.id };
    };
    const noa = await patient('Noa');
    const sent = () => w.mail.accepted.map(({ to, subject, body }) => ({ to, subject, body }));
    /** Ends the workers, and says what the agents' own runs cost. */
    const end = async (part: string) => {
      stop.abort();
      await running;
      const jobs = await w.owner`select id from jobs where workspace_id=${w.workspaceId}`;
      const runs = await Promise.all(jobs.map(({ id }) => w.agents.runs(w.caller, id)));
      const usd = runs.flatMap(({ items }) => items).reduce((sum, r) => sum + r.modelUsd, 0);
      save({ [`${part}Usd`]: usd, [`${part}Errors`]: errors.map(String) });
      expect(errors).toEqual([]);
    };
    return { w, clients, patient, noa, sent, end };
  }

  it('builds the coordinator, tries it with nothing sent, and changes it on a copy', async () => {
    const { w, clients, patient, noa, sent, end } = await clinic();
    await patient('Dana', { doNotContact: true });
    await patient('Tal');
    const client = await clients.mcp(w.ada, true);
    const build = builder(client);
    /** Every test there is, with how it ended and what it held back. */
    const tests = async () => {
      const rows = await w.owner`select id from jobs
      where workspace_id=${w.workspaceId} and test is not null order by started_at`;
      return Promise.all(
        rows.map(async ({ id }) => {
          const { body } = await client.call('get_assignment', { assignmentId: id });
          const { body: log } = await client.call('list_assignment_actions', {
            assignmentId: id,
          });
          return {
            state: body.state,
            test: body.test,
            actions: log.items
              .map((a: { tool: string; step?: string; status: string; held?: boolean }) =>
                [a.tool, a.step, a.status, a.held && 'held'].filter(Boolean).join(' · '),
              )
              .reverse(),
          };
        }),
      );
    };

    const built = await build(COORDINATOR);
    save({ built });
    save({ tests: await tests(), sentWhileBuilding: sent() });
    expect(sent()).toEqual([]);
    const { body: list } = await client.call('list_agents');
    const on = list.items.filter(({ state }: { state: string }) => state === 'on');
    expect(on).toHaveLength(1);
    const { body: agent } = await client.call('get_agent', { agentId: on[0].id });
    save({ definition: agent.definition, triggers: agent.triggers });
    expect(agent.definition.code).toBeTruthy();
    expect(agent.definition.tools).not.toContain('email_send');
    expect(built.calls.filter(({ tool }) => tool === 'test_agent').length).toBeGreaterThan(2);

    const changed = await build(CHANGE);
    const { body: after } = await client.call('get_agent', { agentId: agent.id });
    save({ changed, sentAfterChange: sent(), changedDefinition: after.definition });
    expect(sent()).toEqual([]);
    expect(after.state).toBe('on');
    expect(JSON.stringify(after.definition)).toContain('40');
    expect(changed.calls.map(({ tool }) => tool)).toEqual(
      expect.arrayContaining(['create_agent', 'test_agent', 'save_agent_version']),
    );
    const { body: now } = await client.call('list_agents');
    expect(now.items.filter(({ state }: { state: string }) => state !== 'archived')).toHaveLength(
      1,
    );

    // Live, against the mailbox that only records.
    await patchRecord(w.sql, w.caller, noa.treatment, { values: { stage: 'qualified' } });
    await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 180_000, interval: 500 });
    await patchRecord(w.sql, w.caller, noa.treatment, {
      values: { planningVisitAt: '2027-01-12T09:30:00Z' },
    });
    await vi.waitFor(() => expect(sent()).toHaveLength(2), { timeout: 180_000, interval: 500 });
    save({ sentLive: sent() });
    for (const { to } of sent()) expect(to).toEqual(['noa@example.com']);

    await end('coordinator');
  }, 1_200_000);

  it('hands a draft to a person, who turns it on', async () => {
    const { w, clients, end } = await clinic();
    const untrusted = await builder(await clients.mcp(w.eve, false))(DRAFT);
    const { items } = await w.agents.list(w.caller);
    const draft = items[0];
    save({ untrusted, draft });
    expect(items).toMatchObject([{ state: 'draft' }]);
    expect(untrusted.said).toContain(`/agents/${draft?.id}`);
    expect(untrusted.calls.map(({ tool }) => tool)).toContain('test_agent');
    const { cookie } = await clients.signIn(w.eve);
    const turned = await clients.app.v1(`/v1/agents/${draft?.id}/state`, {
      cookie,
      workspace: w.workspaceId,
      method: 'POST',
      body: { state: 'on' },
    });
    expect(turned.status, await turned.clone().text()).toBe(200);
    await end('draft');
  }, 600_000);

  it('fixes what a test refused', async () => {
    const { w, clients, sent, end } = await clinic();
    // Its code looks for the address in a field no person has, which only a test shows.
    const made = await w.agents.create(w.caller, {
      name: 'Consultation thank-you',
      description: 'Thanks the patient for the consultation and says what to bring next.',
      definition: w.definition({
        tools: ['query_records', 'get_context'],
        instructions:
          'Email the patient of the treatment once with thank_patient: thank them for coming to the consultation, and ask them to bring an ID and any earlier X-rays to the planning visit. Then finish. If the email is refused, finish and say why.',
        code: `export const tools = {
  thank_patient: tool({
    description: 'Emails the patient of this treatment. Refuses one without an email address.',
    input: {
      type: 'object',
      properties: { subject: { type: 'string' }, text: { type: 'string' } },
      required: ['subject', 'text'],
      additionalProperties: false,
    },
    async run(input, ctx) {
      const found = await ctx.query_records('treatment', {
        object: 'treatment',
        filter: { id: { eq: ctx.assignment.about! } },
      });
      const people = await ctx.query_records('patient', {
        object: 'person',
        filter: { id: { eq: found.records[0]!.fields.patient } },
      });
      const to = people.records[0]?.fields.email;
      if (!to) refuse('The patient has no email address.');
      return ctx.email_send('send', { to: [to], subject: input.subject, text: input.text });
    },
  }),
};`,
      }),
    });
    await vi.waitFor(
      async () => expect((await w.agents.get(w.caller, made.id)).pendingVersion).toBeNull(),
      { timeout: 60_000, interval: 250 },
    );
    const refused = await builder(await clients.mcp(w.ada, true))(REFUSED);
    const { items } = await w.agents.list(w.caller);
    const jobs = await w.owner`select id from jobs
      where workspace_id=${w.workspaceId} and test is not null order by started_at`;
    const log = await Promise.all(
      jobs.map(async ({ id }) =>
        (await w.agents.actions(w.caller, id)).items
          .map((a) => [a.tool, a.step, a.status, a.held && 'held'].filter(Boolean).join(' · '))
          .reverse(),
      ),
    );
    save({ refused, refusedTests: log, refusedAgents: items });
    expect(items).toMatchObject([{ state: 'on' }]);
    expect(sent()).toEqual([]);
    expect(log.flat().some((line) => /refused|failed/.test(line))).toBe(true);
    expect(log.length).toBeGreaterThan(1);
    await end('refused');
  }, 600_000);
});
