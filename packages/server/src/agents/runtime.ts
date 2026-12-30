import {
  type AgentDefinition,
  type AgentEnding,
  type AgentRunLoad,
  type AgentRunNext,
  type AgentRunResult,
  type AgentRunSaved,
  type AgentRunSettlement,
  type AgentRunStep,
  agentDefinitionSchema,
  agentRunStepSchema,
} from '@retainer/shared';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { claimJobThread, readAction } from '../job-runtime/actions.js';
import { admitJob, liveJobMember } from '../job-runtime/authority.js';
import { modelSpend, type SavedDecision } from '../job-runtime/decisions.js';
import type { JobEngine } from '../job-runtime/engine.js';
import { closeJob, lockJob } from '../job-runtime/state.js';
import type {
  ClaimedJobRun,
  JobAccountBinding,
  JobAction,
  JobDelivery,
  JobLease,
  JobSettlement,
  Json,
} from '../job-runtime/types.js';
import { pendingWakeups } from '../job-runtime/wakeups.js';
import { feedPosition, markSeen, pendingWatches } from '../job-runtime/watches.js';
import {
  eventBodies,
  gatherContext,
  renderContext,
  renderEvent,
  renderStep,
  systemPrompt,
} from './context.js';
import { DEFAULT_AGENT_MODEL } from './definition.js';
import { localTools } from './local-tools.js';
import type { MailAdapter, Mailboxes } from './mail.js';
import { modelUsd } from './prices.js';
import {
  type AgentFunction,
  AgentRun,
  type EndingRefusal,
  RUN_ANSWERS,
  type RunPorts,
} from './run.js';
import { type Decided, decideCall, isEndingTool, toolList, toolOutput } from './tools.js';

/** A record in the prompt takes at most this many characters. */
const RECORD_CHARS = 16_000;

export type AgentRuntimeOptions = {
  sql: Sql;
  engine: JobEngine;
  mailboxes: Mailboxes;
  /** Retainer's own tools. Without it an agent has only its assignment tools and its mail. */
  host?: RetainerToolHost | undefined;
  /** Code an agent may call (step 2). Step 1 gives it none outside the crash tests. */
  functions?: Record<string, AgentFunction> | undefined;
  recordWrite?: RunPorts['recordWrite'];
  /** Test hook: called as each boundary a worker may die at is passed. */
  passed?: RunPorts['passed'];
};

type Mail = { adapter: MailAdapter; account: JobAccountBinding };
type Loaded = {
  claimed: ClaimedJobRun;
  definition: AgentDefinition;
  name: string;
  mail: Mail | undefined;
};

const view = (settlement: JobSettlement): AgentRunSettlement => ({
  state: settlement.state,
  retrying: settlement.retrying,
});
const noEnding = () =>
  new AppError(409, 'run_no_ending', 'The run did not end with wait, ask or finish.');

/**
 * One run of an agent, as the agent role drives it (agents-rebuild-step-1
 * §5.1): load the prompt, save each answer of the model, carry out its calls,
 * read what arrived in between. Every method takes the lease and holds nothing
 * between calls, so any worker can make the next one.
 */
export class AgentRuntime {
  private readonly local: NonNullable<RunPorts['local']>;

  constructor(private readonly options: AgentRuntimeOptions) {
    this.local = localTools({
      sql: options.sql,
      host: options.host,
      caller: (lease, assignment) => this.caller(lease, assignment),
      mail: async (tx, lease) => (await this.definition(tx, lease)).mail,
    });
  }

  private tx<T>(lease: JobLease, fn: (tx: Tx) => Promise<T>) {
    return inWorkspace(this.options.sql, lease.workspaceId, fn);
  }

  /** The definition of the version the assignment is pinned to, with its mailbox. */
  private async definition(tx: Tx, lease: JobLease) {
    const [row] = await tx<{ definition: unknown; name: string; accounts: JobAccountBinding[] }[]>`
      select v.definition,v.name,coalesce(j.authority->'accounts','[]'::jsonb) as accounts
      from jobs j join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
      where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
    if (!row) throw new AppError(409, 'stale_lease', 'the assignment is gone');
    const definition = agentDefinitionSchema.parse(row.definition);
    const email = definition.channels.email;
    const adapter = email && this.options.mailboxes[email.provider];
    const account = row.accounts[0];
    return {
      definition,
      name: row.name,
      mail: adapter && account ? ({ adapter, account } satisfies Mail) : undefined,
    };
  }

  /** The agent, acting in its assignment. A write carries the action it completes. */
  private async caller(lease: JobLease, assignment?: Caller['assignment']): Promise<Caller> {
    const { name } = await this.tx(lease, (tx) => this.definition(tx, lease));
    return {
      workspaceId: lease.workspaceId,
      actor: { type: 'agent', id: lease.jobId, name },
      scopes: ['read', 'write'],
      ...(assignment && { assignment }),
    };
  }

  private run(lease: JobLease, mail?: Mail): AgentRun {
    const { sql, engine } = this.options;
    return new AgentRun(
      {
        sql,
        engine,
        service: (action) => (action.kind === 'tool' ? mail?.adapter.service : undefined),
        local: this.local,
        ...(this.options.recordWrite && { recordWrite: this.options.recordWrite }),
        ...(this.options.functions && { functions: this.options.functions }),
        ...(this.options.passed && { passed: this.options.passed }),
        refuseEnding: (held, decision) => this.refuseEnding(held, decision),
        report: (held, decision) => this.report(held, decision),
      },
      { lease },
    );
  }

  private async open(lease: JobLease) {
    const { mail } = await this.tx(lease, (tx) => this.definition(tx, lease));
    return this.run(lease, mail);
  }

  /** `wait` must name something that exists and will wake the assignment. */
  private async refuseEnding(lease: JobLease, decision: SavedDecision) {
    const ending = decision.ending as AgentEnding | null;
    if (!ending) return null;
    const ws = lease.workspaceId;
    return this.tx(lease, async (tx): Promise<EndingRefusal | null> => {
      if (ending.kind === 'ask' && ending.to) {
        const member = await liveJobMember(tx, ws, ending.to);
        return member
          ? null
          : {
              code: 'invalid_input',
              details: { message: '`to` is not a member of this workspace.' },
            };
      }
      if (ending.kind !== 'wait') return null;
      const waits = {
        wakeup: async () => (await pendingWakeups(tx, ws, lease.jobId)).length > 0,
        watch: async () => (await pendingWatches(tx, ws, lease.jobId)).length > 0,
        reply: async () =>
          (
            await tx`select 1 from job_threads where workspace_id=${ws} and job_id=${lease.jobId}
              union all select 1 from job_actions where workspace_id=${ws} and job_id=${lease.jobId}
                and effect_class='send' and status='done'
                and (provider_thread_id is not null or provider_message_id is not null) limit 1`
          ).length > 0,
        answer: async () =>
          (
            await tx`select 1 from job_questions where workspace_id=${ws} and job_id=${lease.jobId}
              and closed_at is null limit 1`
          ).length > 0,
      };
      return (await waits[ending.for]()) ? null : { code: 'wait_without_wake' };
    });
  }

  /** The settlement report, from the ending tool's input and the notes as they stand. */
  private async report(lease: JobLease, decision: SavedDecision) {
    const ending = decision.ending as unknown as AgentEnding;
    const [job] = await this.tx(
      lease,
      (tx) => tx<{ notes: Record<string, Json> }[]>`
      select notes from jobs where workspace_id=${lease.workspaceId} and id=${lease.jobId}`,
    );
    const notes = job?.notes ?? {};
    if (ending.kind === 'wait')
      return {
        report: { ending: { kind: 'wait' as const }, notes, log: ending.note, changed: true },
      };
    if (ending.kind === 'finish')
      return {
        report: {
          ending: { kind: 'finish' as const, outcome: ending.outcome },
          notes,
          log: ending.outcome,
          changed: true,
        },
      };
    return {
      report: {
        ending: {
          kind: 'ask' as const,
          question: ending.question,
          ...(ending.options && { options: ending.options }),
        },
        notes,
        log: ending.question,
        changed: true,
      },
      ...(ending.to && { questionRecipient: ending.to }),
    };
  }

  /**
   * Whether the model may be asked again. A run takes ten answers, and an
   * assignment whose model spend passed its limit expires once its saved calls
   * are finished (§4).
   */
  private async beforeModel(run: AgentRun, definition: AgentDefinition) {
    const lease = run.lease;
    const state = await this.tx(lease, async (tx) => {
      const [row] = await tx<{ answers: number }[]>`select model_answers as answers from job_runs
        where workspace_id=${lease.workspaceId} and id=${lease.runId}`;
      return {
        answers: row?.answers ?? 0,
        spent: await modelSpend(tx, lease.workspaceId, lease.jobId),
      };
    });
    if (state.spent >= definition.limits.modelUsd)
      return this.tx(lease, async (tx): Promise<AgentRunSettlement> => {
        await admitJob(tx, lease);
        const job = await lockJob(tx, lease.workspaceId, lease.jobId);
        if (job) await closeJob(tx, job, 'expired', 'limit_reached');
        return { state: 'expired', retrying: false };
      });
    if (state.answers >= RUN_ANSWERS) return view(await run.fail(noEnding()));
    return undefined;
  }

  private async loaded(lease: JobLease): Promise<Loaded> {
    const claimed = await this.options.engine.context(lease);
    const { definition, name, mail } = await this.tx(lease, (tx) => this.definition(tx, lease));
    return { claimed, definition, name, mail };
  }

  private async events(lease: JobLease, deliveries: readonly JobDelivery[], timeZone: string) {
    const bodies = await this.tx(lease, (tx) => eventBodies(tx, lease.workspaceId, deliveries));
    return deliveries.map((delivery) => renderEvent(delivery, timeZone, bodies));
  }

  /**
   * Opens the run for the model: continues what earlier attempts decided, and
   * returns the prompt, or how the run ended if nothing is left to ask.
   */
  async load(lease: JobLease): Promise<AgentRunLoad> {
    const { claimed, definition, name, mail } = await this.loaded(lease);
    const run = this.run(lease, mail);
    try {
      await run.recover();
      const settled = await run.end();
      if (settled) return { ended: view(settled) };
      const stop = await this.beforeModel(run, definition);
      if (stop) return { ended: stop };

      const { host } = this.options;
      const caller = await this.caller(lease);
      const tools = await toolList(host, caller, definition, !!mail);
      const deliveries = await run.events();
      // Taken before the records are read: a later change is newer than what the model saw.
      const position = await this.tx(lease, (tx) => feedPosition(tx, lease.workspaceId));
      const job = claimed.job;
      const gathered = await this.tx(lease, async (tx) => {
        const current = (await lockJob(tx, lease.workspaceId, lease.jobId)) ?? job;
        return gatherContext(tx, { job: current, timeZone: claimed.timeZone, mail });
      });
      const records: { id: string; title: string; text: string }[] = [];
      const shown: string[] = [];
      if (host && definition.tools.includes('get_context'))
        for (const id of gathered.recordIds) {
          const result = await host.call(caller, 'get_context', { record: id });
          if (!result.ok) continue;
          const text = JSON.stringify(result.output);
          const label = (result.output as { record?: { label?: unknown } } | null)?.record?.label;
          records.push({
            id,
            title: typeof label === 'string' && label ? label : 'Record',
            text:
              text.length > RECORD_CHARS
                ? `${text.slice(0, RECORD_CHARS)}… (cut; read the rest with get_context)`
                : text,
          });
          shown.push(id);
        }
      const decisions = await run.decisions();
      const [next] = await this.tx(lease, async (tx) => {
        await admitJob(tx, lease);
        await markSeen(tx, lease, shown, position);
        return tx<{ number: number }[]>`select coalesce(max(number),0)+1 as number
          from job_decisions where workspace_id=${lease.workspaceId} and run_id=${lease.runId}`;
      });
      // The core gives a last run when the runs or the days are used up (§4).
      if (claimed.run.final_reason)
        gathered.assignment.limits += ` This is the assignment's last run (${claimed.run.final_reason === 'run_limit' ? 'its runs are used up' : 'its last day has come'}): wrap up and end with finish. Anything else ends it as expired.`;
      const context = renderContext({
        assignment: gathered.assignment,
        openItems: gathered.openItems,
        records,
        conversation: gathered.conversation,
        steps: decisions.map(renderStep),
        events: await this.events(lease, deliveries, claimed.timeZone),
        now: claimed.now,
        timeZone: claimed.timeZone,
      });
      const until = claimed.run.effects_until ?? claimed.run.lease_until ?? claimed.now;
      return {
        model: definition.model ?? DEFAULT_AGENT_MODEL,
        system: systemPrompt(name, definition, tools),
        context,
        tools,
        seq: deliveries.at(-1)?.seq ?? '0',
        nextNumber: next?.number ?? 1,
        deadline: until.toISOString(),
      };
    } catch (error) {
      return { ended: view(await run.fail(error)) };
    }
  }

  /**
   * Saves one answer of the model before any of it happens: the server
   * resolves each call's account and targets and reserves its action. The same
   * answer saved again returns the same actions and is charged once.
   */
  async save(lease: JobLease, raw: AgentRunStep): Promise<AgentRunSaved> {
    const step = agentRunStepSchema.parse(raw);
    const run = await this.open(lease);
    try {
      if (step.number > RUN_ANSWERS) throw noEnding();
      const decided: Decided[] = [];
      let ending: AgentEnding | null = null;
      const { usage, ...answer } = step;
      const saved = await run.save(
        {
          number: step.number,
          hash: requestHash(answer),
          ...(step.message !== undefined && { message: step.message }),
          inboxSeq: step.seq,
          ...(usage && { usage: usage as Json }),
        },
        async (tx) => {
          const { definition, mail } = await this.definition(tx, lease);
          decided.length = 0;
          ending = null;
          for (const call of step.calls) {
            let next = await decideCall(
              tx,
              { workspaceId: lease.workspaceId, jobId: lease.jobId, definition, mail },
              call,
            );
            if (isEndingTool(call.tool) && !next.call.refused) {
              if (ending)
                next = {
                  call: {
                    ...next.call,
                    refused: {
                      code: 'invalid_input',
                      result: {
                        message: 'An answer ends the run once. Call one of wait, ask or finish.',
                      },
                    },
                  },
                };
              else ending = { kind: call.tool, ...(next.call.input as object) } as AgentEnding;
            }
            decided.push(next);
          }
          return {
            calls: decided.map((item) => item.call),
            ending: ending as Json | null,
            modelUsd: modelUsd(usage, definition.model ?? DEFAULT_AGENT_MODEL),
          };
        },
        async (tx, stored) => {
          // A reply's thread becomes the assignment's as its call is reserved.
          for (const [index, item] of decided.entries()) {
            const action = stored.calls[index];
            if (item.thread && action?.status === 'pending' && action.dispatch_state === 'reserved')
              await claimJobThread(
                tx,
                lease,
                action.id,
                item.thread.identity,
                item.thread.messageIds,
              );
          }
        },
      );
      // A model turn that stops without a tool call cannot end the run.
      if (!step.calls.length) throw noEnding();
      return {
        calls: saved.calls.map((action) => ({
          actionId: action.id,
          tool: action.tool ?? action.operation,
          id: action.tool_call_id,
        })),
      };
    } catch (error) {
      return { ended: view(await run.fail(error)) };
    }
  }

  /** Carries out one saved call. An ending settles the run, or is refused and the loop goes on. */
  async carry(lease: JobLease, actionId: string): Promise<AgentRunResult> {
    const run = await this.open(lease);
    const read = () =>
      this.tx(lease, (tx) => readAction(tx, lease.workspaceId, lease.jobId, actionId));
    try {
      const action = await read();
      if (isEndingTool(action.tool)) {
        const settled = await run.end();
        if (settled) return { output: { ended: true }, ended: view(settled) };
        return { output: toolOutput(await read()) };
      }
      return { output: toolOutput(await run.carryOut(actionId)) };
    } catch (error) {
      return { output: null, ended: view(await run.fail(error)) };
    }
  }

  /**
   * Before the model is asked again: the events that arrived since `after`, as
   * text for the next step. A retried read returns the same events.
   */
  async next(lease: JobLease, after: string): Promise<AgentRunNext> {
    const { claimed, definition, mail } = await this.loaded(lease);
    const run = this.run(lease, mail);
    try {
      const settled = await run.end();
      if (settled) return { ended: view(settled) };
      const stop = await this.beforeModel(run, definition);
      if (stop) return { ended: stop };
      const deliveries = await run.events(after);
      return {
        events: deliveries.length
          ? (await this.events(lease, deliveries, claimed.timeZone)).join('\n\n')
          : null,
        seq: deliveries.at(-1)?.seq ?? after,
      };
    } catch (error) {
      return { ended: view(await run.fail(error)) };
    }
  }

  /** Ends a run the role could not finish, such as one whose model request failed. */
  async fail(lease: JobLease, code: string, message?: string): Promise<AgentRunSettlement> {
    // These routes are an assignment's: the lease of a plan's run cannot be failed here.
    const [agent] = await this.tx(
      lease,
      (tx) => tx`select 1 from jobs where workspace_id=${lease.workspaceId} and id=${lease.jobId}
        and plan_kind='agent'`,
    );
    if (!agent) throw new AppError(409, 'stale_lease', 'the assignment is gone');
    return view(await this.options.engine.fail(lease, code, message));
  }
}

export type { JobAction };
