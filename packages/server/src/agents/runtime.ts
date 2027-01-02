import {
  AGENT_CODE_LIMITS,
  AGENT_PHONE_CALL,
  type AgentDefinition,
  type AgentEnding,
  type AgentManifest,
  type AgentRunLoad,
  type AgentRunNext,
  type AgentRunResult,
  type AgentRunSaved,
  type AgentRunSettlement,
  type AgentRunStep,
  type AgentStepRequest,
  type AgentStepResult,
  agentRunStepSchema,
  type CustomerTool,
  cutText,
  storedAgentDefinitionSchema,
} from '@retainer/shared';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { claimJobThread, readAction, reserveJobAction } from '../job-runtime/actions.js';
import { admitJob, liveJobMember } from '../job-runtime/authority.js';
import { modelSpend, type SavedDecision } from '../job-runtime/decisions.js';
import type { JobEngine } from '../job-runtime/engine.js';
import {
  AGENT_LEASE_MS,
  isOnCall,
  lockJob,
  REPORT_GRACE_MS,
  testOf,
} from '../job-runtime/state.js';
import type {
  ClaimedJobRun,
  JobAccountBinding,
  JobDelivery,
  JobInput,
  JobLease,
  JobSettlement,
  Json,
} from '../job-runtime/types.js';
import { feedPosition, markSeen, pendingWatches } from '../job-runtime/watches.js';
import { getSchema } from '../schema/compiled.js';
import { isAddress, ownedAddresses } from './addresses.js';
import { liveCallNote } from './call-view.js';
import type { AgentCalls } from './calls.js';
import { manifestOf } from './code.js';
import {
  conversationWindow,
  eventBodies,
  gatherContext,
  renderContext,
  renderEvent,
  renderStep,
  systemPrompt,
} from './context.js';
import { DEFAULT_AGENT_MODEL } from './definition.js';
import type { ExtensionTools } from './extension-tools.js';
import { checkCall, type FunctionCall, serveStep, timeOutContext } from './functions.js';
import { askOnTheLine, type LineRequest, type LineTools, onTheLine, spokenTools } from './line.js';
import { localTools } from './local-tools.js';
import { adapterFor, type MailAdapter, type Mailboxes } from './mail.js';
import { AgentPages } from './page-links.js';
import { modelUsd } from './prices.js';
import { routineDelivery, runRoutine } from './routines.js';
import {
  AgentRun,
  type EndingRefusal,
  noEnding,
  Pending,
  RUN_ANSWERS,
  RUN_ANSWERS_WARNING,
  type RunPorts,
  type RunReport,
} from './run.js';
import {
  type Decided,
  decideCall,
  isEndingTool,
  toolFailure,
  toolList,
  toolOutput,
} from './tools.js';
import { answersEmail, comingWakes, heldForReply, routineDue } from './wakes.js';
import type { AgentWhatsApp } from './whatsapp-send.js';

/** A record in the prompt takes at most this many characters. */
const RECORD_CHARS = 16_000;

export type AgentRuntimeOptions = {
  sql: Sql;
  engine: JobEngine;
  mailboxes: Mailboxes;
  /** Installed extension tools, for agents that list them. */
  extensions?: ExtensionTools | undefined;
  /** Sends an agent's WhatsApp messages. Absent where Twilio is not set up. */
  whatsapp?: AgentWhatsApp | undefined;
  /** Places an agent's phone calls. Absent where Twilio or the voice runtime is not set up. */
  calls?: Pick<AgentCalls, 'dispatch'> | undefined;
  /** How long a speaker waits for a tool, in milliseconds. Set by tests. */
  lineWait?: number | undefined;
  /** Tells a worker that a function call waits for it. */
  wakeFunction?: RunPorts['wakeFunction'] | undefined;
  /** Where published pages open. Without it an agent has no page links. */
  pagesOrigin?: string | undefined;
  /** Retainer's own tools. Without it an agent has only its assignment tools and its mail. */
  host?: RetainerToolHost | undefined;
};

type Mail = { adapter: MailAdapter; account: JobAccountBinding };
type Loaded = {
  claimed: ClaimedJobRun;
  definition: AgentDefinition;
  name: string;
  mail: Mail | undefined;
  manifest: AgentManifest | null;
};

const view = (settlement: JobSettlement): AgentRunSettlement => ({
  state: settlement.state,
  retrying: settlement.retrying,
});

/** Said before the one answer left once the budget is spent. A last run can't ask: it ends for good. */
const handoverNotice = (lastRun: boolean) =>
  lastRun
    ? ' The model budget is spent. Use your last answer to finish and tell the member what remains.'
    : ' The model budget is spent. This is your only remaining answer. If work remains, use ask to hand it over to the member. Explain what is left and that you need a higher model budget to continue. Otherwise finish with the outcome. Do not wait or set timers.';

/** Said near the end of a run, so the model ends it instead of having it cut off. */
const answersWarning = (left: number) =>
  left > RUN_ANSWERS_WARNING
    ? []
    : [
        `[run limit] This run has ${left === 1 ? '1 answer' : `${left} answers`} left, this one included. Save what matters in your notes and end it with wait, ask or finish. If work is left, set a wake-up for a minute from now first and wait for it, unless this is the assignment's last run: then finish and say what is left.`,
      ];

/**
 * One run of an agent, as the agent role drives it (agents-rebuild-step-1
 * §5.1): load the prompt, save each answer of the model, carry out its calls,
 * read what arrived in between. Every method takes the lease and holds nothing
 * between calls, so any worker can make the next one.
 */
export class AgentRuntime {
  private readonly local: NonNullable<RunPorts['local']>;
  private readonly pages: AgentPages;

  constructor(private readonly options: AgentRuntimeOptions) {
    this.pages = new AgentPages(options.sql, options.pagesOrigin);
    this.local = localTools({
      sql: options.sql,
      host: options.host,
      caller: (lease, assignment) => this.caller(lease, assignment),
      mailboxes: options.mailboxes,
      pages: this.pages,
    });
  }

  async heartbeat(lease: JobLease) {
    await this.tx(lease, async (tx) => {
      const renewed =
        await tx`update job_runs set lease_until=least(effects_until+${REPORT_GRACE_MS}*interval '1 millisecond',clock_timestamp()+${AGENT_LEASE_MS}*interval '1 millisecond')
        where workspace_id=${lease.workspaceId} and job_id=${lease.jobId} and id=${lease.runId}
        and fence=${lease.fence}::bigint and state='leased' and lease_until>clock_timestamp() returning id`;
      if (!renewed.length) throw new AppError(409, 'stale_lease', 'The run lease expired.');
    });
  }

  private tx<T>(lease: JobLease, fn: (tx: Tx) => Promise<T>) {
    return inWorkspace(this.options.sql, lease.workspaceId, fn);
  }

  /** The definition of the version the assignment, or its call, is pinned to, with its mailbox. */
  private async definition(tx: Tx, lease: JobLease) {
    const [row] = await tx<
      { definition: unknown; validation: unknown; name: string; accounts: JobAccountBinding[] }[]
    >`select v.definition,v.validation-'artifact' as validation,v.name,
        coalesce(coalesce(line.authority,j.authority)->'accounts','[]'::jsonb) as accounts
      from jobs j left join job_runs line on line.workspace_id=j.workspace_id
          and line.id=${lease.runId} and line.kind='call'
        join job_plan_versions v on v.workspace_id=j.workspace_id
          and v.id=coalesce(line.version_id,j.version_id)
      where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
    if (!row) throw new AppError(409, 'stale_lease', 'the assignment is gone');
    return this.pinned(row, row.accounts);
  }
  private pinned(
    version: { definition: unknown; validation: unknown; name: string },
    accounts: JobAccountBinding[],
  ) {
    const definition = storedAgentDefinitionSchema.parse(version.definition);
    return {
      definition,
      name: version.name,
      mail: this.mail(definition, accounts),
      manifest: manifestOf(version.validation),
    };
  }
  /** The mailbox among the bound accounts, found by its provider. */
  private mail(definition: AgentDefinition, accounts: JobAccountBinding[]): Mail | undefined {
    const email = definition.channels.email;
    const adapter = email && this.options.mailboxes[email.provider];
    const account =
      adapter &&
      accounts.find(({ provider }) => provider === (adapter.accountProvider ?? adapter.provider));
    return adapter && account ? { adapter, account } : undefined;
  }

  /** The agent, acting in its assignment. A write carries the action it completes. */
  private async caller(
    lease: JobLease,
    assignment?: Caller['assignment'],
    known?: { name: string; definition: AgentDefinition },
  ): Promise<Caller> {
    const { name, definition } =
      known ?? (await this.tx(lease, (tx) => this.definition(tx, lease)));
    return {
      workspaceId: lease.workspaceId,
      actor: { type: 'agent', id: lease.jobId, name },
      scopes: ['read', 'write'],
      ...(definition.recordsOnlyMembers && { recordsOnlyMembers: definition.recordsOnlyMembers }),
      ...(assignment && { assignment }),
    };
  }

  private run(lease: JobLease): AgentRun {
    const { sql, engine } = this.options;
    return new AgentRun(
      {
        sql,
        engine,
        service: (action) =>
          action.kind === 'whatsapp'
            ? this.options.whatsapp
            : action.kind === 'call'
              ? this.options.calls
              : action.kind === 'tool' && action.account_binding
                ? (adapterFor(this.options.mailboxes, action.account_binding)?.service ??
                  this.options.extensions?.service)
                : undefined,
        ...(this.options.wakeFunction && { wakeFunction: this.options.wakeFunction }),
        local: this.local,
        refuseEnding: (held, decision) => this.refuseEnding(held, decision),
        report: (held, decision) => this.report(held, decision),
      },
      { lease },
    );
  }

  /** `wait` must name something that exists and will wake the assignment, or call its routine. */
  private async refuseEnding(lease: JobLease, decision: SavedDecision) {
    const ending = decision.ending as AgentEnding | null;
    if (!ending) return null;
    const ws = lease.workspaceId;
    return this.tx(lease, async (tx): Promise<EndingRefusal | null> => {
      const waitsForCall = ending.kind === 'wait' && ending.for === 'call';
      // While the phone rings or somebody talks, only that wait ends a run (step 3 §6.3).
      if (await isOnCall(tx, lease.jobId))
        return waitsForCall ? null : { code: 'call_in_progress' };
      if (waitsForCall)
        return {
          code: 'wait_without_wake',
          details: { message: 'No call is going on, so nothing would wake you.' },
        };
      if (ending.kind === 'ask' && ending.to) {
        const member = await liveJobMember(tx, ws, ending.to);
        // A Viewer cannot answer, and nobody else may answer for them.
        return member && member.role !== 'viewer'
          ? null
          : {
              code: 'invalid_input',
              details: { message: '`to` must be an Editor or Admin of this workspace.' },
            };
      }
      if (ending.kind !== 'wait') return null;
      const test = await testOf(tx, ws, lease.jobId);
      const coming = await comingWakes(tx, ws, lease.jobId);
      const routine = await routineDue(tx, ws, lease.jobId, coming);
      const waits: Record<Exclude<typeof ending.for, 'call'>, () => Promise<boolean>> = {
        // One that calls a routine never reaches the model.
        wakeup: async () => coming.some((wake) => !wake.routine),
        routine: async () => !!routine,
        watch: async () => (await pendingWatches(tx, ws, lease.jobId)).length > 0,
        reply: async () =>
          answersEmail(test) ||
          (await ownedAddresses(tx, ws, lease.jobId)).length > 0 ||
          (
            await tx`select 1 from job_threads t where t.workspace_id=${ws}
                and t.job_id=${lease.jobId} and not ${isAddress(tx)}
              union all select 1 from job_actions where workspace_id=${ws} and job_id=${lease.jobId}
                and effect_class='send' and status='done'
                and (kind not in ('whatsapp','call')
                    and (provider_thread_id is not null or provider_message_id is not null)
                  or ${heldForReply(tx)}) limit 1`
          ).length > 0,
        answer: async () =>
          (
            await tx`select 1 from job_questions where workspace_id=${ws} and job_id=${lease.jobId}
              and closed_at is null limit 1`
          ).length > 0,
      };
      if (ending.for !== 'call' && (await waits[ending.for]())) return null;
      return {
        code: 'wait_without_wake',
        ...(routine && {
          details: {
            message: `Nothing would wake you. What is pending only calls the routine ${routine}.`,
            fix: 'If you have nothing left to do, wait for routine: the assignment is left to it. If you have, set a wake-up of your own first and wait for that. finish would end the assignment, and the routine would not be called on it again.',
          },
        }),
      };
    });
  }

  private async notes(lease: JobLease) {
    const [job] = await this.tx(
      lease,
      (tx) => tx<{ notes: Record<string, Json> }[]>`
      select notes from jobs where workspace_id=${lease.workspaceId} and id=${lease.jobId}`,
    );
    return job?.notes ?? {};
  }

  /** The settlement report, with the ending in full for a test. */
  private async report(lease: JobLease, decision: SavedDecision): Promise<RunReport> {
    const ending = decision.ending as unknown as AgentEnding;
    const report = await this.reportOf(lease, ending);
    const testEnding = await this.tx(lease, async (tx) => {
      if (!(await testOf(tx, lease.workspaceId, lease.jobId))) return undefined;
      if (ending.kind !== 'wait' || (ending.for !== 'wakeup' && ending.for !== 'routine'))
        return ending;
      // Its wake-ups are cancelled as it ends, so what it waits for is kept with it.
      const next = (await comingWakes(tx, lease.workspaceId, lease.jobId))
        .filter((wake) => !!wake.routine === (ending.for === 'routine'))
        .sort((a, b) => Number(a.at) - Number(b.at))[0];
      return { ...ending, at: next?.at?.toISOString() ?? null, reason: next?.reason ?? null };
    });
    return { ...report, ...(testEnding && { testEnding: testEnding as unknown as JobInput }) };
  }

  /** From the ending tool's input and the notes as they stand. */
  private async reportOf(lease: JobLease, ending: AgentEnding): Promise<RunReport> {
    const notes = await this.notes(lease);
    if (ending.kind === 'wait' || ending.kind === 'phone_call')
      return {
        report: {
          ending: { kind: 'wait' as const },
          notes,
          log: ending.kind === 'wait' ? ending.note : `Called ${ending.to}.`,
          changed: true,
        },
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
   * Whether the model may be asked again, and how many answers the run has
   * left. A run takes `RUN_ANSWERS`, and an assignment whose model spend
   * passed its limit gets one last answer after its saved calls.
   */
  private async beforeModel(
    run: AgentRun,
    definition: AgentDefinition,
  ): Promise<
    { ended: AgentRunSettlement } | { ended?: undefined; answersLeft: number; handover?: boolean }
  > {
    const lease = run.lease;
    const state = await this.tx(lease, async (tx) => {
      await admitJob(tx, lease);
      const [row] = await tx<{ answers: number }[]>`select model_answers as answers from job_runs
        where workspace_id=${lease.workspaceId} and id=${lease.runId}`;
      const spent = await modelSpend(tx, lease.workspaceId, lease.jobId);
      // A raised limit gives the model its answers back.
      if (spent < definition.limits.modelUsd)
        await tx`update jobs set handover=null where id=${lease.jobId} and handover is not null`;
      return { answers: row?.answers ?? 0, spent };
    });
    if (state.spent >= definition.limits.modelUsd) {
      const last = await this.tx(lease, async (tx) => {
        await admitJob(tx, lease);
        const job = await lockJob(tx, lease.workspaceId, lease.jobId);
        if (!job || (await isOnCall(tx, lease.jobId))) return false;
        if (!job.handover && state.answers < RUN_ANSWERS) {
          await tx`update jobs set handover=${tx.json({ runId: lease.runId, number: state.answers + 1 })} where id=${lease.jobId}`;
          return true;
        }
        return job.handover?.runId === lease.runId && job.handover.number === state.answers + 1;
      });
      if (last) return { answersLeft: 1, handover: true };
      const settled = await this.options.engine.settle(
        lease,
        {
          ending: { kind: 'wait' },
          notes: await this.notes(lease),
          log: 'The model budget is used up. Check the conversation for unfinished work.',
          changed: false,
        },
        { budgetSpent: true },
      );
      return { ended: view(settled) };
    }
    if (state.answers >= RUN_ANSWERS) return { ended: view(await run.fail(noEnding())) };
    return { answersLeft: RUN_ANSWERS - state.answers };
  }

  private async loaded(lease: JobLease): Promise<Loaded> {
    const claimed = await this.options.engine.context(lease);
    return {
      claimed,
      ...this.pinned(claimed.version, claimed.job.authority.accounts),
    };
  }

  /** New events as the model reads them, and the run's limit once it is near. */
  private async events(
    lease: JobLease,
    deliveries: readonly JobDelivery[],
    timeZone: string,
    answersLeft: number,
    opening = false,
  ) {
    const { bodies, live } = await this.tx(lease, async (tx) => {
      // The model may have been answering as the phone rang, so the answer before counts too.
      const [seen] = opening
        ? []
        : await tx<{ at: Date }[]>`select created_at as at from job_decisions
            where workspace_id=${lease.workspaceId} and run_id=${lease.runId}
            order by number desc offset 1 limit 1`;
      return {
        bodies: deliveries.length
          ? await eventBodies(
              tx,
              lease.workspaceId,
              deliveries,
              (await testOf(tx, lease.workspaceId, lease.jobId))?.email,
            )
          : undefined,
        live: await liveCallNote(tx, lease.workspaceId, lease.jobId, seen?.at ?? null),
      };
    });
    return [
      ...deliveries.map((delivery) => renderEvent(delivery, timeZone, bodies)),
      ...live,
      ...answersWarning(answersLeft),
    ];
  }

  /**
   * Opens the run for the model: continues what earlier attempts decided, and
   * returns the prompt, or how the run ended if nothing is left to ask.
   */
  async load(lease: JobLease): Promise<AgentRunLoad> {
    const { claimed, definition, name, mail, manifest } = await this.loaded(lease);
    const run = this.run(lease);
    try {
      const routine = routineDelivery(claimed.deliveries);
      if (routine)
        return { ended: view(await runRoutine(run, this.options.engine, routine, manifest)) };
      await run.recover();
      const finished = await run.finishDecided();
      const settled = await run.end(finished);
      if (settled) return { ended: view(settled) };
      const budget = await this.beforeModel(run, definition);
      if (budget.ended) return { ended: budget.ended };

      const { host } = this.options;
      const caller = await this.caller(lease, undefined, { name, definition });
      const said = manifest?.context ? await this.contextText(run) : undefined;
      const { extensions, recordTypes } = await this.tx(lease, async (tx) => {
        await lockSchemaShared(tx, lease.workspaceId);
        const schema = await getSchema(tx, lease.workspaceId);
        return {
          extensions: await this.listed(tx, lease, definition),
          recordTypes: [...schema.objectsByName.keys()],
        };
      });
      const tools = await toolList(host, caller, definition, !!mail, { manifest, extensions });
      const deliveries = await run.events();
      // Taken before the records are read: a later change is newer than what the model saw.
      const position = await this.tx(lease, (tx) => feedPosition(tx, lease.workspaceId));
      const job = claimed.job;
      const gathered = await this.tx(lease, async (tx) => {
        const current = (await lockJob(tx, lease.workspaceId, lease.jobId)) ?? job;
        return gatherContext(tx, {
          job: current,
          timeZone: claimed.timeZone,
          mailboxes: this.options.mailboxes,
          events: deliveries,
        });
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
                ? `${cutText(text, RECORD_CHARS)}… (cut; read the rest with get_context)`
                : text,
          });
          shown.push(id);
        }
      // Only a refused ending can have changed the decisions since recovery.
      const decisions = finished.at(-1)?.ending ? await run.decisions() : finished;
      const [next] = await this.tx(lease, async (tx) => {
        await admitJob(tx, lease);
        await markSeen(tx, lease, shown, position);
        return tx<{ number: number }[]>`select coalesce(max(number),0)+1 as number
          from job_decisions where workspace_id=${lease.workspaceId} and run_id=${lease.runId}`;
      });
      // The core gives a last run when the runs or the days are used up (§4).
      if (budget.handover) gathered.assignment.limits += handoverNotice(!!claimed.run.final_reason);
      else if (claimed.run.final_reason)
        gathered.assignment.limits += ` This is the assignment's last run (${claimed.run.final_reason === 'run_limit' ? 'its runs are used up' : 'its last day has come'}): wrap up and end with finish. Anything else ends it as expired.`;
      for (const decision of decisions)
        decision.calls = await Promise.all(
          decision.calls.map((call) => this.pages.shown(lease, call)),
        );
      const { summary } = gathered;
      const window = conversationWindow(
        gathered.conversation,
        summary,
        claimed.timeZone,
        deliveries,
      );
      if (summary && !window.previous) {
        // A deletion, edit or late import invalidated the saved history. Do not leave
        // the obsolete version on the page or in the next incoming call.
        await this.tx(lease, async (tx) => {
          await admitJob(tx, lease);
          await tx`update jobs set conversation_summary=null where workspace_id=${lease.workspaceId}
            and id=${lease.jobId} and conversation_summary->>'digest'=${summary.digest}`;
        });
      }
      // Compaction is a paid model answer. The reserved answer is for the member.
      const compact = !budget.handover && next?.number === 1 ? window.compact : undefined;
      const context = renderContext({
        assignment: gathered.assignment,
        openItems: gathered.openItems,
        records,
        conversation: window,
        ...(said && { said }),
        steps: decisions.map(renderStep),
        events: await this.events(lease, deliveries, claimed.timeZone, budget.answersLeft, true),
        now: claimed.now,
        timeZone: claimed.timeZone,
      });
      const until = claimed.run.effects_until ?? claimed.run.lease_until ?? claimed.now;
      return {
        model: definition.model ?? DEFAULT_AGENT_MODEL,
        system: systemPrompt(name, definition, tools, recordTypes),
        context,
        ...(compact && { compact }),
        tools,
        seq: deliveries.at(-1)?.seq ?? '0',
        nextNumber: next?.number ?? 1,
        deadline: until.toISOString(),
        ...(this.options.whatsapp &&
          !claimed.job.test &&
          deliveries.some(({ payload }) => payload.channel === 'whatsapp') && {
            typing: true as const,
          }),
      };
    } catch (error) {
      if (error instanceof Pending) return { pending: true };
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
    const run = this.run(lease);
    try {
      if (step.number > RUN_ANSWERS) throw noEnding();
      if (step.summary !== undefined) {
        if (
          step.number !== 1 ||
          step.calls.length ||
          step.webPending ||
          step.web?.length ||
          step.message !== undefined
        )
          throw noEnding();
        await run.save(
          {
            number: step.number,
            hash: requestHash(step),
            inboxSeq: '0',
            ...(step.usage && { usage: step.usage as Json }),
          },
          async (tx) => {
            const { definition } = await this.definition(tx, lease);
            return {
              calls: [],
              modelUsd: modelUsd(step.usage, definition.model ?? DEFAULT_AGENT_MODEL),
            };
          },
          async (tx) => {
            if (step.summary)
              await tx`update jobs set conversation_summary=${tx.json(step.summary)}
            where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
          },
        );
        return { calls: [] };
      }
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
          const { definition, mail, manifest } = await this.definition(tx, lease);
          const extensions = await this.listed(tx, lease, definition);
          const test = await testOf(tx, lease.workspaceId, lease.jobId);
          decided.length = 0;
          ending = null;
          // Already carried out by the provider. Save receipts in the same
          // transaction as the answer, before reserving any local effects.
          if (
            step.webPending &&
            !definition.tools.some((name) => name === 'web_search' || name === 'web_fetch')
          )
            throw noEnding();
          for (const read of step.web ?? []) {
            if (!definition.tools.includes(read.name)) throw noEnding();
            decided.push({
              call: {
                operation: { kind: 'agent_tool', operation: read.name, effect: 'read' },
                input: read.input,
                call: { tool: read.name },
              },
            });
          }
          for (const call of step.calls) {
            let next = await decideCall(
              tx,
              {
                workspaceId: lease.workspaceId,
                jobId: lease.jobId,
                definition,
                mail,
                manifest,
                extensions,
                test,
              },
              call,
            );
            if (isEndingTool(call.tool) && !next.call.refused) {
              if (ending || (call.tool === AGENT_PHONE_CALL && step.calls.length > 1))
                next = {
                  call: {
                    ...next.call,
                    refused: {
                      code: 'invalid_input',
                      result: {
                        message: ending
                          ? 'An answer ends the run once. Call one of wait, ask, finish or phone_call.'
                          : 'phone_call must be alone in its answer. Do the rest first, then call.',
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
            const read = step.web?.[index];
            if (read && action?.status === 'pending') {
              await tx`update job_actions set status='done',finished_at=clock_timestamp(),result=${tx.json({ content: read.output })}
                where workspace_id=${lease.workspaceId} and id=${action.id}`;
            }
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
      if (!step.calls.length && !step.web?.length && !step.webPending) throw noEnding();
      return {
        calls: saved.calls.slice(step.web?.length ?? 0).map((action) => ({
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
    const run = this.run(lease);
    const read = () =>
      this.tx(lease, (tx) => readAction(tx, lease.workspaceId, lease.jobId, actionId));
    try {
      const action = await read();
      if (isEndingTool(action.tool)) {
        const settled = await run.end();
        if (settled) return { output: { ended: true }, ended: view(settled) };
        return { output: toolOutput(await read()) };
      }
      return { output: toolOutput(await this.pages.shown(lease, await run.carryOut(actionId))) };
    } catch (error) {
      if (error instanceof Pending) return { output: null, pending: true };
      return { output: null, ended: view(await run.fail(error)) };
    }
  }

  /**
   * Before the model is asked again: the events that arrived since `after`, as
   * text for the next step. A retried read returns the same events.
   */
  async next(lease: JobLease, after: string): Promise<AgentRunNext> {
    const { claimed, definition } = await this.loaded(lease);
    const run = this.run(lease);
    try {
      // A call whose step the agent just settled goes on before it is asked again (§6.3).
      await run.continueCalls();
      const settled = await run.end();
      if (settled) return { ended: view(settled) };
      const budget = await this.beforeModel(run, definition);
      if (budget.ended) return { ended: budget.ended };
      const deliveries = await run.events(after);
      const events = await this.events(lease, deliveries, claimed.timeZone, budget.answersLeft);
      if (budget.handover) events.push(handoverNotice(!!claimed.run.final_reason));
      return {
        ...(budget.handover && { handover: true as const }),
        events: events.length ? events.join('\n\n') : null,
        seq: deliveries.at(-1)?.seq ?? after,
      };
    } catch (error) {
      if (error instanceof Pending) return { pending: true };
      return { ended: view(await run.fail(error)) };
    }
  }

  private async listed(tx: Tx, lease: JobLease, definition: AgentDefinition) {
    return (await this.options.extensions?.listed(tx, lease.workspaceId, definition)) ?? [];
  }

  /**
   * What the agent's own `context` function adds to the prompt (§6.4). It has 20
   * seconds from when it is first asked for, and the run goes on without it.
   */
  private async contextText(run: AgentRun): Promise<{ text: string } | { missing: string }> {
    const lease = run.lease;
    const asked = await this.tx(lease, (tx) =>
      reserveJobAction(tx, lease, {
        intent: { scope: 'context' },
        operation: { kind: 'function', operation: 'context', role: 'context' },
        input: null,
      }),
    );
    const left = async () => {
      const [row] = await this.tx(
        lease,
        (tx) => tx<{ ms: number }[]>`select (extract(epoch from created_at-clock_timestamp())*1000
          +${AGENT_CODE_LIMITS.contextSeconds * 1000})::int as ms from job_actions where id=${asked.id}`,
      );
      return row?.ms ?? 0;
    };
    let done = asked;
    if (asked.status !== 'done' && asked.status !== 'failed') {
      const expired = () => this.tx(lease, (tx) => timeOutContext(tx, lease, asked.id));
      const ms = await left();
      if (ms <= 0) done = await expired();
      else
        try {
          done = await run.carryOut(asked.id, Date.now() + ms);
          if (done.status === 'unknown') done = await expired();
        } catch (error) {
          // Less than one look at it is left, so nothing more is waited for.
          if (!(error instanceof Pending) || (await left()) > 1000) throw error;
          done = await expired();
        }
    }
    if (done.status !== 'done') return { missing: toolFailure(done).message };
    const text = typeof done.result === 'string' ? done.result : '';
    return {
      text:
        text.length > AGENT_CODE_LIMITS.contextChars
          ? `${cutText(text, AGENT_CODE_LIMITS.contextChars)}… (cut at ${AGENT_CODE_LIMITS.contextChars} characters)`
          : text,
    };
  }

  /** One request of the agent's voice during a phone call (step 3 §6.4). */
  onTheLine(lease: JobLease, request: LineRequest) {
    return askOnTheLine(
      {
        run: this.run(lease),
        tools: (tx) => this.lineTools(tx, lease),
        ...(this.options.lineWait !== undefined && { wait: this.options.lineWait }),
      },
      request,
    );
  }

  private async lineTools(tx: Tx, lease: JobLease): Promise<LineTools & { name: string }> {
    const { name, definition, manifest } = await this.definition(tx, lease);
    return { name, definition, manifest, extensions: await this.listed(tx, lease, definition) };
  }

  /** What the agent's voice is offered on a call. */
  async speakerTools(lease: JobLease): Promise<CustomerTool[]> {
    const { name, ...tools } = await this.tx(lease, (tx) => this.lineTools(tx, lease));
    const allowed = tools.definition.channels.phone?.tools ?? [];
    if (!allowed.length) return [];
    const { definition, manifest, extensions } = onTheLine(tools);
    const caller = await this.caller(lease, undefined, { name, definition });
    return spokenTools(
      await toolList(this.options.host, caller, definition, false, { manifest, extensions }),
      allowed,
      extensions,
    );
  }

  /** One step of a running function, asked for by its sandbox (§6.2). */
  step(call: FunctionCall, request: AgentStepRequest): Promise<AgentStepResult> {
    const { runId, workspaceId, jobId, fence } = call;
    const lease = { runId, workspaceId, jobId, fence };
    return serveStep(
      {
        sql: this.options.sql,
        context: async (tx, definition) => {
          const { accounts } = await tx<{ accounts: JobAccountBinding[] }[]>`
            select coalesce(coalesce(line.authority,j.authority)->'accounts','[]'::jsonb) as accounts
            from jobs j left join job_runs line on line.workspace_id=j.workspace_id
              and line.id=${runId} and line.kind='call'
            where j.workspace_id=${workspaceId} and j.id=${jobId}`.then(
            ([row]) => row ?? { accounts: [] },
          );
          return {
            workspaceId,
            jobId,
            definition,
            mail: this.mail(definition, accounts),
            test: await testOf(tx, workspaceId, jobId),
            extensions:
              (await this.options.extensions?.boundTo(tx, workspaceId, definition, accounts)) ?? [],
          };
        },
        carryOut: (actionId) => this.run(lease).carryOut(actionId),
        shown: (action) => this.pages.shown(lease, action),
      },
      call,
      request,
    ).catch((error) => {
      if (error instanceof Pending) return { status: 'pending' as const };
      throw error;
    });
  }

  /** Shows typing to the person whose message this run is answering. Best effort. */
  async typing(lease: JobLease) {
    await this.options.whatsapp?.typing(lease).catch(() => {});
    return { ok: true as const };
  }

  /** Whether a running function may go on. Refused once its lease or its call is over. */
  goOn(call: FunctionCall) {
    return checkCall(this.options.sql, call);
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
