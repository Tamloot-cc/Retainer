import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { createRecord, patchRecord } from '../../src/records/service.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { callTool } from '../helpers/app.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';
import { address, liveMailbox, receivedAt, resend, until } from '../helpers/live-mailbox.js';

/**
 * Step 2 as its contract ends it (agents-rebuild-step-2 §13). An outside agent,
 * a Claude model that has only Retainer's MCP tools and a request in plain
 * words, builds a clinic agent with an email tool in code, a routine and
 * triggers. Then the clinic's day happens: a visit is booked, takes place, and
 * the patient answers. Off unless RETAINER_AGENTS_LIVE_INBOX is set, and needs
 * what agents-mailbox-live.test.ts needs. Writes what happened to
 * RETAINER_AGENTS_LIVE_OUT.
 */
const REQUEST = `Build an agent for our clinic with Retainer's agents, and turn it on. Our visits are "visit" records, and each has a patient (a person) and a stage.

1. When a visit's stage becomes Booked, email the patient a confirmation of the visit with its time. This is the same text every time, so no model should write it.
2. When a visit's stage becomes Completed, the agent emails the patient to ask how the visit went, waits for the reply, thanks them in one short reply in the same thread, and finishes with what they said.

Every new email must go through code that looks up the patient of the visit and refuses when the patient has no email address, so the agent can never write to an address it was given some other way.

Use the workspace mailbox. I have already decided all of this, so do not ask me anything: finish when the agent is on and its code has passed. Everyone in this workspace is a test patient. Do not start an assignment yourself and do not create or change records.`;

type Built = {
  tools: number;
  calls: { tool: string; error?: unknown }[];
  said: string;
  turns: number;
};

describe.skipIf(!address)('a clinic agent, built by an outside agent', () => {
  let db: TestDatabase;
  let end: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    delete process.env.ANTHROPIC_BASE_URL;
    // The capture of record changes reads the flag where it runs, inside a record's write.
    vi.stubEnv('RETAINER_AGENTS', 'true');
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await end?.();
    await db?.drop();
    vi.unstubAllEnvs();
  });

  /** The outside agent: every MCP tool the member's app has, and nothing else. */
  async function build(client: Awaited<ReturnType<typeof liveMailbox>>['client']): Promise<Built> {
    const anthropic = new Anthropic();
    // The Messages API takes no union at the top of a tool's input, and MCP does.
    const tools = (await client.listTools()).tools.filter(
      ({ inputSchema }) => !('oneOf' in inputSchema || 'anyOf' in inputSchema),
    );
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: REQUEST }];
    const built: Built = { tools: tools.length, calls: [], said: '', turns: 0 };
    while (built.turns < 60) {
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
        const { body, isError } = await callTool(
          client,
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
    }
    throw new Error(`the builder did not finish: ${JSON.stringify(built)}`);
  }

  it('confirms a booked visit without a model, and follows up a completed one', async () => {
    const report: Record<string, unknown> = {};
    const save = () => {
      if (process.env.RETAINER_AGENTS_LIVE_OUT)
        writeFileSync(process.env.RETAINER_AGENTS_LIVE_OUT, `${JSON.stringify(report, null, 2)}\n`);
    };
    const live = await liveMailbox(db);
    end = live.end;
    const { sql, workspaceId, ada, use, errors } = live;
    const run = randomUUID().slice(0, 8);
    const danaAddress = `agents-live-${run}-dana@${live.domain}`;
    const actor = { type: 'user' as const, id: ada.id, name: ada.name };
    const caller = { workspaceId, actor, scopes: ['read', 'write'] as ('read' | 'write')[] };
    const change = await inWorkspace(sql, workspaceId, (tx) =>
      runSchemaChange(tx, {
        workspaceId,
        actor,
        scopes: ['schema:write', 'admin'],
        operations: [
          {
            op: 'create_object',
            object: {
              nameSingular: 'visit',
              namePlural: 'visits',
              labelSingular: 'Visit',
              labelPlural: 'Visits',
              labelField: 'title',
              fields: [
                { name: 'title', label: 'Title', type: 'text' },
                { name: 'startsAt', label: 'Starts at', type: 'date_time' },
                {
                  name: 'stage',
                  label: 'Stage',
                  type: 'select',
                  settings: {
                    options: ['requested', 'booked', 'completed'].map((value) => ({
                      value,
                      label: `${value[0]?.toUpperCase()}${value.slice(1)}`,
                    })),
                  },
                },
                {
                  name: 'patient',
                  label: 'Patient',
                  type: 'relation',
                  settings: {
                    targetObject: 'person',
                    relationCardinality: 'many_to_one',
                    inverseField: 'visits',
                  },
                },
              ],
            },
          },
        ],
      }),
    );
    expect(change.status, change.change?.error ?? '').toBe('applied');

    const built = await build(live.client);
    const { items: agents } = await use('list_agents');
    expect(agents).toHaveLength(1);
    const agent = await use('get_agent', { agentId: agents[0].id });
    Object.assign(report, {
      build: { ...built, definition: agent.definition, triggers: agent.triggers },
    });
    save();
    expect(agent).toMatchObject({ state: 'on', pendingVersion: null });
    expect(agent.definition.code).toBeTruthy();
    expect(agent.definition.tools).not.toContain('email_send');

    const dana = (
      await createRecord(sql, caller, 'person', {
        name: { first: 'Dana', last: 'Levi' },
        emails: danaAddress,
      })
    ).record.id;
    const visit = (
      await createRecord(sql, caller, 'visit', {
        title: 'Knee check',
        startsAt: '2027-01-12T09:30:00Z',
        stage: 'requested',
        patient: dana,
      })
    ).record.id;
    const move = (stage: string) => patchRecord(sql, caller, visit, { values: { stage } });
    const healthy = () => {
      if (errors.length) throw new Error(JSON.stringify(errors.map(String)));
    };
    const arrived = (count: number, what: string) =>
      until(what, async () => {
        healthy();
        return (await receivedAt(danaAddress))[count - 1];
      }).catch(async (error: unknown) => {
        // Why nothing came, as the agent's owner would find it out.
        const { items } = await use('list_agent_trigger_activity', { agentId: agent.id });
        report.stuck = {
          activity: items,
          triggers: (await use('get_agent', { agentId: agent.id })).triggers,
        };
        for (const { assignmentId } of items.filter(
          (item: { assignmentId?: string }) => item.assignmentId,
        ))
          report[assignmentId] = {
            assignment: await use('get_assignment', { assignmentId }),
            actions: (await use('list_assignment_actions', { assignmentId })).items,
          };
        save();
        throw error;
      });

    await move('booked');
    const confirmation = await arrived(1, 'the confirmation');
    await move('completed');
    const question = await arrived(2, 'the question');
    const answer = 'It went really well, thank you. The knee already feels better.';
    const replied = await resend<{ id: string }>('/emails', {
      method: 'POST',
      key: `dana-${run}`,
      body: JSON.stringify({
        from: `Dana Levi <${danaAddress}>`,
        to: [address],
        subject: `Re: ${question.subject}`,
        text: answer,
        headers: { 'In-Reply-To': question.message_id, References: question.message_id },
      }),
    });
    expect(replied.status, JSON.stringify(replied.body)).toBeLessThan(300);
    const thanks = await arrived(3, 'the thanks');

    const { items: activity } = await use('list_agent_trigger_activity', { agentId: agent.id });
    const followUp = await until('the follow-up to finish', async () => {
      healthy();
      const { assignment } = { assignment: activity[0].assignmentId };
      const now = await use('get_assignment', { assignmentId: assignment });
      if (['stopped', 'expired', 'needs_you'].includes(now.state))
        throw new Error(JSON.stringify(now));
      return now.state === 'done' ? now : undefined;
    });
    const story = async (assignmentId: string) => {
      const { items: runs } = await use('list_assignment_runs', { assignmentId });
      const { items: actions } = await use('list_assignment_actions', { assignmentId });
      return {
        runs: runs.map((r: { number: number; modelUsd: number; modelAnswers: number }) => ({
          number: r.number,
          answers: r.modelAnswers,
          usd: r.modelUsd,
        })),
        actions: actions
          .map((a: { tool: string; status: string; step?: string }) =>
            [a.tool, a.step, a.status].filter(Boolean).join(' · '),
          )
          .reverse(),
      };
    };
    const [followed, confirmed] = [
      await story(activity[0].assignmentId),
      await story(activity[1].assignmentId),
    ];
    Object.assign(report, {
      emails: [confirmation, question, thanks].map(({ subject, text }) => ({ subject, text })),
      reply: answer,
      outcome: followUp.outcome,
      activity,
      confirmed,
      followed,
    });
    save();
    expect(activity).toHaveLength(2);
    // The routine's run cost no model call. The follow-up's first email was the checked function's.
    expect(confirmed.runs.every((r: { usd: number }) => r.usd === 0)).toBe(true);
    expect(followed.actions).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^email_send · .+ · done$/),
        'email_reply · done',
      ]),
    );
    expect(await receivedAt(danaAddress)).toHaveLength(3);
  }, 1_500_000);
});
