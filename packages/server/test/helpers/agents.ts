import { equal } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type {
  AgentDefinition,
  AgentMailProvider,
  AgentRunLoad,
  AgentRunPending,
  AgentRunSettlement,
} from '@retainer/shared';
import type { AgentCalls } from '../../src/agents/calls.js';
import { bindAgentAccounts } from '../../src/agents/definition.js';
import type { ExtensionTools } from '../../src/agents/extension-tools.js';
import {
  emailSender,
  type MailAdapter,
  type Mailbox,
  type Mailboxes,
  type MailMessage,
  type OutsideService,
  type ResolvedMail,
} from '../../src/agents/mail.js';
import { AgentPages } from '../../src/agents/page-links.js';
import { jobRules } from '../../src/agents/rules.js';
import { AgentRuntime } from '../../src/agents/runtime.js';
import { Agents } from '../../src/agents/service.js';
import { AgentTriggers } from '../../src/agents/triggers.js';
import type { AgentWhatsApp } from '../../src/agents/whatsapp-send.js';
import { AssignmentEngine } from '../../src/assignment-runtime/engine.js';
import {
  type AssignmentLease,
  type JobAccountBinding,
  type JobAction,
  type JobActionOutcome,
  jobThreadAccount,
} from '../../src/assignment-runtime/types.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { AppError } from '../../src/errors.js';
import { agentToolHost } from '../../src/mcp/agent-tools.js';
import { logEventFor } from '../../src/memory/service.js';
import { normalizeEmail } from '../../src/records/derive.js';
import { claimedMessageThread } from '../../src/sources/assignment-messages.js';
import type { TestDatabase } from './db.js';
import { addMember, type TestMember, workspaceWithMembers } from './members.js';

export function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('expected a value');
  return value;
}

/** Where the test workspaces’ pages are read. */
export const PAGES_ORIGIN = 'https://pages.example.test';
export const MAIL_PROVIDERS: AgentMailProvider[] = ['resend_inbox'];
const SEND: Record<AgentMailProvider, string> = {
  resend_inbox: 'inbox_send_email',
};
const REPLY: Record<AgentMailProvider, string> = {
  resend_inbox: 'inbox_reply',
};

export type FakeSent = {
  actionId: string;
  operation: string;
  to: string[];
  subject: string | null;
  body: string;
  threadId: string;
  messageId: string;
};
type Incoming = {
  eventId: string;
  threadId: string;
  from: string;
  at: Date;
  title: string;
  text: string;
};

/**
 * Workspace inbox that records accepted sends.
 */
export class FakeMail {
  /** Every request that reached the provider, accepted or not. */
  requests: string[] = [];
  accepted: FakeSent[] = [];
  /** What the provider does next: accept; accept but lose the answer; or refuse. */
  mode: 'accept' | 'lose' | 'reject' | 'crash' = 'accept';
  /** Held before each request reaches the provider. */
  gate: (() => Promise<void>) | undefined;
  /** A send is answered with its message and no thread, as the Resend inbox answers. */
  messageOnly = false;
  /** The provider's queue refuses the message as too long. */
  tooLong = false;
  /** Runs as a worker in `crash` mode dies. */
  crashed: (() => Promise<unknown>) | undefined;
  /** Takes a send into a queue of the provider, where it waits before it is granted. */
  queue: OutsideService['dispatch'];
  incoming: Incoming[] = [];
  account!: JobAccountBinding;

  constructor(
    readonly provider: AgentMailProvider,
    /** Whether a send can be looked up, and whether a repeated key is recognized. */
    readonly can: { lookup: boolean; repeatKey: boolean } = { lookup: false, repeatKey: false },
  ) {}

  private identity(threadId: string) {
    return {
      provider: this.provider,
      accountId: jobThreadAccount(this.account),
      providerThreadId: threadId,
    };
  }

  private outcome(sent: FakeSent): JobActionOutcome {
    return {
      status: 'done',
      result: { sent: true, messageId: sent.messageId },
      providerMessageId: sent.messageId,
      // The Resend inbox's queue names only the message of a new send.
      ...(!this.messageOnly && { providerThreadId: sent.threadId }),
    };
  }

  private refuse = (): OutsideService['dispatch'] =>
    this.tooLong
      ? async () => {
          throw new AppError(422, 'invalid_input', '`text` takes at most 18000 characters');
        }
      : this.queue;

  private service(): OutsideService {
    const refuse = this.refuse;
    return {
      // A provider that sends through a queue refuses there, before the request leaves.
      get dispatch() {
        return refuse();
      },
      perform: async (action) => {
        await this.gate?.();
        this.requests.push(action.id);
        if (this.mode === 'reject') return { status: 'failed', errorCode: 'provider_rejected' };
        const known = this.accepted.find((sent) => sent.actionId === action.id);
        const input = (action.request as { input: Record<string, unknown> }).input;
        const resolved = action.resolved_input as { threadId?: string; to: string[] } | null;
        const sent: FakeSent = known ?? {
          actionId: action.id,
          operation: action.operation,
          to: resolved?.to ?? [],
          subject: typeof input.subject === 'string' ? input.subject : null,
          body: String(input.body ?? ''),
          threadId: resolved?.threadId ?? action.provider_thread_id ?? `thread-${action.id}`,
          messageId: `message-${action.id}`,
        };
        if (!known) this.accepted.push(sent);
        // The provider took it and the worker died before it read the answer.
        if (this.mode === 'crash') {
          this.mode = 'accept';
          await this.crashed?.();
          throw new Error('the worker was killed');
        }
        return this.mode === 'lose' ? { status: 'unknown' } : this.outcome(sent);
      },
      ...(this.can.lookup && {
        find: async (action: JobAction) => {
          const sent = this.accepted.find((entry) => entry.actionId === action.id);
          return sent ? this.outcome(sent) : null;
        },
      }),
      ...(this.can.repeatKey && { repeatable: true }),
    };
  }

  adapter(tools: Mailbox['tools']): MailAdapter {
    const provider = this.provider;
    return {
      provider,

      lookup: this.can.lookup,
      repeatKey: this.can.repeatKey,
      mailbox: async (_tx, _ws, accountId) =>
        accountId === jobThreadAccount(this.account)
          ? { account: this.account, tools, label: 'clinic@example.test' }
          : undefined,
      received: async (tx, ws, _account, eventId) => {
        const mail = this.incoming.find((entry) => entry.eventId === eventId);
        return mail && { record: await emailSender(tx, ws, eventId, mail.from) };
      },
      resolve: async (_tx, _ws, _account, request, pretend): Promise<ResolvedMail> => {
        const invalid = (message: string) => new AppError(422, 'invalid_input', message);
        if (request.tool === 'email_send') {
          const { to, subject, text } = request.input;
          if (to.length !== 1) throw invalid('This mailbox sends to one recipient.');
          const recipients = to.map(normalizeEmail);
          return {
            operation: SEND[provider],
            input: { to: recipients, subject, body: text },
            resolvedInput: { to: recipients },
            recipients,
          };
        }
        if (pretend?.eventId === request.input.replyTo)
          return {
            operation: REPLY[provider],
            input: { replyTo: pretend.eventId, body: request.input.text },
            recipients: [normalizeEmail(pretend.from)],
          };
        const target = this.incoming.find((mail) => mail.eventId === request.input.replyTo);
        if (!target) throw invalid('`replyTo` must be an email in this agent’s mailbox.');
        const recipients = [target.from].map(normalizeEmail);
        return {
          operation: REPLY[provider],
          input: { replyTo: target.eventId, body: request.input.text },
          resolvedInput: { to: recipients, threadId: target.threadId },
          recipients,
          thread: { identity: this.identity(target.threadId), messageIds: [] },
        };
      },
      conversation: async (_tx, _ws, _account, { threads }) =>
        this.incoming
          .filter((mail) => threads.includes(mail.threadId))
          .map(
            (mail): MailMessage => ({
              providerMessageId: `in-${mail.eventId}`,
              eventId: mail.eventId,
              at: mail.at,
              title: mail.title,
              text: mail.text,
            }),
          ),
      service: this.service(),
    };
  }
}

export type ScriptedCall = { tool: string; input: unknown; id?: string };
export type ScriptedAnswer = { message?: string; calls: ScriptedCall[] };
/** What the scripted model sees before each answer. */
export type ModelTurn = {
  /** The prompt (parts 2 to 7), on the run's first answer. */
  context: string | null;
  system: string | null;
  /** Events that arrived since the last answer. */
  events: string | null;
  /** What the calls of the last answer returned. */
  results: unknown[];
  /** The action IDs of the last answer's calls. */
  actionIds: string[];
};
export type Script = (
  | ScriptedAnswer
  | ((turn: ModelTurn) => ScriptedAnswer | Promise<ScriptedAnswer>)
)[];
export type RunResult = {
  ended: AgentRunSettlement;
  turns: ModelTurn[];
  load: AgentRunLoad;
  lease: AssignmentLease;
};

type Results = Record<string, unknown> & { error?: { code: string } & Record<string, unknown> };
/** A call's result as an object, for assertions. */
export const result = (turn: ModelTurn, index = 0) => (turn.results[index] ?? {}) as Results;

/** Asks again while the server says that what was asked for still goes on, as the role does. */
export async function repeated<T extends object>(
  ask: () => Promise<T>,
): Promise<Exclude<T, AgentRunPending>> {
  for (;;) {
    const answer = await ask();
    if (!('pending' in answer && answer.pending)) return answer as Exclude<T, AgentRunPending>;
  }
}

export type AgentWorld = Awaited<ReturnType<typeof agentWorld>>;

/** A workspace with an agent's mailbox of one provider, and the server side of a run. */
export async function agentWorld(
  db: TestDatabase,
  provider: AgentMailProvider = 'resend_inbox',
  can?: { lookup: boolean; repeatKey: boolean },
  options: {
    extensions?: (sql: Sql) => ExtensionTools;
    whatsapp?: (sql: Sql) => AgentWhatsApp;
    calls?: (sql: Sql, bind: ReturnType<typeof bindAgentAccounts>) => AgentCalls;
    /** How long an agent's voice waits for a tool, in milliseconds. */
    lineWait?: number;
  } = {},
) {
  const owner = db.owner;
  const { workspaceId } = await workspaceWithMembers(owner, { name: 'Agents' });
  const ada = await addMember(owner, workspaceId, 'Ada Admin', 'admin');
  const eve = await addMember(owner, workspaceId, 'Eve Editor', 'editor');
  const sql = db.connect({ role: RUNTIME_ROLE });
  const callerOf = (member: TestMember): Caller => ({
    workspaceId,
    actor: { type: 'user', id: member.id, name: member.name },
    userId: member.id,
    scopes: ['admin', 'read', 'write', 'schema:write'],
  });
  const caller = callerOf(ada);

  const mail = new FakeMail(provider, can);
  const installationId = randomUUID();
  const registrationId = randomUUID();
  const actor = owner.json(caller.actor);
  await owner`insert into extension_installations(id,workspace_id,registration_id,version,
      release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
    values(${installationId},${workspaceId},${registrationId},'1.0.0','test','active','ok','agent',
      '["read","write"]',${actor})`;
  mail.account = {
    provider,
    installationId,
    registrationId,
    connectionId: null,
    ownerId: null,
    generation: null,
  };
  const tool = (operation: string) => ({
    operation,
    effectClass: 'send' as const,
    registrationId,
    functionId: randomUUID(),
    connection: 'workspace' as const,
    inputDigest: 'test',
    outputDigest: 'test',
    model: false,
  });
  const mailboxes: Mailboxes = {
    [provider]: mail.adapter([...new Set([SEND[provider], REPLY[provider]])].map(tool)),
  };

  const extensions = options.extensions?.(sql);
  const bind = bindAgentAccounts(mailboxes, extensions);
  const calls = options.calls?.(sql, bind);
  const engine = new AssignmentEngine(sql, {
    bindMailbox: bind,
    rules: jobRules,
  });
  const host = agentToolHost(sql, {});
  const agents = new Agents(sql, mailboxes, {
    host,
    web: { origin: 'https://retainer.example.test', slugs: true },
    ...(extensions && { extensions }),
    ...(calls && {
      voices: ['marin', 'cedar'],
      hangUp: (workspaceId, stopped) => calls.hangUp(workspaceId, stopped),
    }),
  });
  const runtime = new AgentRuntime({
    sql,
    engine,
    mailboxes,
    host,
    extensions,
    whatsapp: options.whatsapp?.(sql),
    calls,
    lineWait: options.lineWait,
    pagesOrigin: PAGES_ORIGIN,
  });
  const triggers = new AgentTriggers(sql, mailboxes);
  const accountId = jobThreadAccount(mail.account);

  const definition = (changes: Partial<AgentDefinition> = {}): AgentDefinition => ({
    instructions: 'You follow up with patients of the clinic.',
    tools: ['search', 'query_records', 'get_context', 'upsert_record', 'email_send', 'email_reply'],
    channels: { email: { provider, accountId } },
    limits: { days: 30, runs: 20, sends: 5, modelUsd: 5 },
    ...changes,
  });

  /** Creates an agent and turns it on. */
  async function agent(changes: Partial<AgentDefinition> = {}, name = 'Follow-up') {
    const created = await agents.create(caller, { name, definition: definition(changes) });
    return agents.setState(caller, created.id, { state: 'on' });
  }

  let started = 0;
  async function start(
    agentId: string,
    input: { goal?: string; about?: string; key?: 'record' } = {},
  ) {
    const receipt = await agents.start(caller, agentId, {
      goal: input.goal ?? 'Follow up with the patient.',
      ...(input.about && { about: input.about }),
      ...(input.key && { key: input.key }),
      idempotencyKey: `start-${++started}-${randomUUID()}`,
    });
    return receipt.assignment.id;
  }

  /** One run as the agent role drives it: its own lease, the scripted model, the server's steps. */
  class Session {
    seq = '0';
    number = 1;
    turns: ModelTurn[] = [];
    load!: AgentRunLoad;
    constructor(readonly lease: AssignmentLease) {}

    /** Opens the run. Returns how it ended if the model is not asked. */
    async open(): Promise<AgentRunSettlement | undefined> {
      this.load = await repeated(() => runtime.load(this.lease));
      if (this.load.ended) return this.load.ended;
      this.seq = this.load.seq;
      this.number = this.load.nextNumber;
      this.turns.push({
        context: this.load.context,
        system: this.load.system,
        events: null,
        results: [],
        actionIds: [],
      });
      return undefined;
    }

    /** Saves one answer and returns its action IDs, or how the run ended. */
    async save(answer: ScriptedAnswer) {
      return runtime.save(this.lease, {
        number: this.number,
        ...(answer.message !== undefined && { message: answer.message }),
        calls: answer.calls,
        seq: this.seq,
        usage: { model: 'claude-sonnet-5-6', inputTokens: 1000, outputTokens: 100 },
      });
    }

    /** One answer of the model, carried out. Returns how the run ended, if it did. */
    async answer(answer: ScriptedAnswer): Promise<AgentRunSettlement | undefined> {
      const saved = await this.save(answer);
      if (saved.ended) return saved.ended;
      const results: unknown[] = [];
      for (const call of saved.calls) {
        const carried = await repeated(() => runtime.carry(this.lease, call.actionId));
        results.push(carried.output);
        if (carried.ended) return carried.ended;
      }
      const next = await repeated(() => runtime.next(this.lease, this.seq));
      if (next.ended) return next.ended;
      this.seq = next.seq;
      this.number++;
      this.turns.push({
        context: null,
        system: null,
        events: next.events,
        results,
        actionIds: saved.calls.map((call) => call.actionId),
      });
      return undefined;
    }
  }

  async function claim(assignmentId: string) {
    const claimed = await engine.claim(workspaceId, assignmentId);
    return claimed ? new Session(claimed.lease) : undefined;
  }

  /** Claims the assignment and runs the scripted model to the run's end. */
  async function run(assignmentId: string, script: Script): Promise<RunResult> {
    let session = await claim(assignmentId);
    // A claim skips a job that a worker still holds for a moment. The next pass takes it.
    for (let tries = 0; !session && tries < 40; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      session = await claim(assignmentId);
    }
    if (!session) throw new Error('the assignment had no run to claim');
    let ended = await session.open();
    for (const next of script) {
      if (ended) {
        const [failed] = await owner`select failure_code from assignment_runs
          where id=${session.lease.runId}`;
        throw new Error(
          `the run ended (${ended.state}) before the script did: ${JSON.stringify(failed)}`,
        );
      }
      const turn = required(session.turns.at(-1));
      ended = await session.answer(typeof next === 'function' ? await next(turn) : next);
    }
    if (!ended) throw new Error('the model was asked once more than scripted');
    return { ended, turns: session.turns, load: session.load, lease: session.lease };
  }

  const received = new Map<string, Date>();
  /** An email arriving in the agent's mailbox, imported and routed as a source does. */
  async function deliver(input: {
    threadId: string;
    from: string;
    text: string;
    title?: string;
    id?: string;
  }) {
    const externalId = input.id ?? randomUUID();
    const logged = await logEventFor(
      sql,
      { workspaceId, actor: { type: 'agent', id: 'sync' }, scopes: ['read', 'write'] },
      {
        type: 'conversation',
        channel: 'email',
        externalId,
        occurredAt: (
          received.get(externalId) ??
          (received.set(externalId, new Date(Date.now() - 1000)).get(externalId) as Date)
        ).toISOString(),
        title: input.title ?? 'Re: your visit',
        summary: input.text,
        fields: {},
        participants: [{ handle: input.from, role: 'from' }],
        about: [],
      },
    );
    const eventId = logged.id;
    await owner`insert into event_bodies(event_id,workspace_id,occurred_at,body,search)
      values(${eventId},${workspaceId},now(),${input.text},to_tsvector('simple',${input.text}))
      on conflict do nothing`;
    if (!mail.incoming.some((entry) => entry.eventId === eventId))
      mail.incoming.push({
        eventId,
        threadId: input.threadId,
        from: input.from,
        at: new Date(),
        title: input.title ?? 'Re: your visit',
        text: input.text,
      });
    const routed = await inWorkspace(sql, workspaceId, async (tx) => {
      const thread = await claimedMessageThread(tx, workspaceId, {
        provider,
        installationId,
        connectionId: null,
        sourceAccountId: installationId,
        threadId: input.threadId,
        outbound: false,
      });
      return {
        owner: thread.owner?.jobId ?? null,
        delivered: await thread.settle(eventId, { first: false, receivedAt: new Date() }),
      };
    });
    return { eventId, ...routed };
  }

  const inbox = (assignmentId: string) =>
    owner<{ seq: string; kind: string; payload: Record<string, unknown>; consumed: boolean }[]>`
      select seq::text,kind,payload,handled_at is not null as consumed from assignment_inbox
      where assignment_id=${assignmentId} order by seq`;
  const actions = (assignmentId: string) =>
    owner<
      JobAction[]
    >`select * from assignment_actions where assignment_id=${assignmentId} order by created_at,id`;
  const job = async (assignmentId: string) =>
    required(
      (
        await owner<
          {
            state: string;
            send_count: number;
            runs_started: number;
            next_run_at: Date | null;
            state_reason: string | null;
            notes: { text?: string };
          }[]
        >`select state,send_count,runs_started,next_run_at,state_reason,notes from assignments where id=${assignmentId}`
      )[0],
    );

  return {
    owner,
    sql,
    workspaceId,
    provider,
    ada,
    eve,
    caller,
    callerOf,
    mail,
    engine,
    agents,
    triggers,
    runtime,
    host,
    mailboxes,
    extensions,
    calls,
    pages: new AgentPages(sql, PAGES_ORIGIN),
    definition,
    agent,
    start,
    claim,
    run,
    deliver,
    inbox,
    actions,
    job,
    Session,
  };
}

/** An answer that ends the run. */
export const finish = (outcome = 'Done.'): ScriptedAnswer => ({
  calls: [{ tool: 'finish', input: { outcome } }],
});
export const call = (tool: string, input: unknown): ScriptedAnswer => ({
  calls: [{ tool, input }],
});

export function expectError(turn: ModelTurn, code: string, index = 0) {
  // Not Vitest's own, so that the browser tests can use this world too.
  equal(result(turn, index).error?.code, code, JSON.stringify(turn.results[index]));
}
