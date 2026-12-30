import {
  type AgentCapabilities,
  type AgentDefinition,
  type AgentDetail,
  type AgentMessageInput,
  type AgentPage,
  type AgentState,
  type AgentSummary,
  type AgentTriggerActivity,
  type AgentVersionDetail,
  type AgentVersionSaved,
  type AnswerQuestionInput,
  type AssignmentAction,
  type AssignmentAddress,
  type AssignmentDetail,
  type AssignmentReceipt,
  type AssignmentRun,
  type AssignmentSummary,
  agentDefinitionSchema,
  agentMessageSchema,
  agentStateSchema,
  answerQuestionSchema,
  type CreateAgentInput,
  createAgentSchema,
  type JsonSchemaSubset,
  type ResolveActionInput,
  resolveActionSchema,
  type SaveAgentVersionInput,
  type StartAssignmentInput,
  saveAgentVersionSchema,
  startAssignmentSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import type { Caller } from '../caller.js';
import { recheckCliDataWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import {
  dropFunctionCall,
  isInFlight,
  refuseReserved,
  settleUnknownAction,
} from '../job-runtime/actions.js';
import { liveJobMember, lockJobMember } from '../job-runtime/authority.js';
import { modelSpend, unknownActions } from '../job-runtime/decisions.js';
import {
  appendJobInbox,
  createJob,
  findLiveRecordJob,
  findReceipt,
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
  saveReceipt,
} from '../job-runtime/delivery.js';
import { setPlanPause } from '../job-runtime/pause.js';
import { agentAuthority } from '../job-runtime/plan-rules.js';
import { closeJob, isLiveJob, lockJob, runsUsed } from '../job-runtime/state.js';
import type { JobAction, JobVersion, JobView } from '../job-runtime/types.js';
import { wakeAgents } from '../job-runtime/wake.js';
import { pendingWakeups } from '../job-runtime/wakeups.js';
import { getSchema } from '../schema/compiled.js';
import { actForPerson, trustRequired } from '../trust.js';
import { ownedAddresses } from './addresses.js';
import { callsOf, liveCall } from './call-view.js';
import type { AgentCalls } from './calls.js';
import { builtInCodeTools, checkState, codeTypes, manifestOf } from './code.js';
import { checkPhone, checkWhatsApp, conversationType, definitionMailbox } from './definition.js';
import type { ExtensionTools } from './extension-tools.js';
import type { Mailboxes } from './mail.js';
import { lockAbout } from './start.js';
import { toolOutput } from './tools.js';
import {
  stopTriggers,
  syncTriggers,
  triggerActivity,
  triggerStatuses,
  triggerTypes,
} from './triggers.js';
import { clearPending, insertVersion, restoreVersion } from './versions.js';
import { openWindow, templatesOf, workspaceNumbers } from './whatsapp.js';
import { deliveryOf, keepSettledSend, lockUnknownSend } from './whatsapp-send.js';

type AgentRow = {
  id: string;
  status: 'draft' | 'active' | 'paused' | 'archived';
  paused_reason: string | null;
  active_version_id: string | null;
  created_at: Date;
  updated_at: Date;
  name: string | null;
  description: string | null;
  number: number | null;
  definition: AgentDefinition | null;
  /** The version being checked, or the last one that did not pass. */
  pending_id: string | null;
  pending_number: number | null;
  pending_validation: unknown;
};
type Member = { userId: string; name: string };

const uuid = z.uuid();
/** The person a message, an answer or a decision is from, as the assignment is told. */
const who = (caller: Caller, member: Member) => ({
  type: caller.actor.type,
  id: caller.actor.id,
  name: caller.actor.name ?? member.name,
});
const pageInput = z.strictObject({
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type PageInput = z.input<typeof pageInput>;

const stateOf = (status: AgentRow['status']): AgentState => (status === 'active' ? 'on' : status);

const refuse = (
  status: 409 | 422,
  code: string,
  message: string,
  details?: Record<string, unknown>,
) => new AppError(status, code, message, details);
const ended = () =>
  refuse(409, 'assignment_ended', 'This assignment has ended. Start a new one to go on.');

export type AgentsOptions = {
  /** Called after a save left a version to check. */
  wakeCheck?: (workspaceId: string, versionId: string) => Promise<void>;
  extensions?: ExtensionTools;
  /** Retainer's own tools, whose schemas an agent's code is typed with. */
  host?: RetainerToolHost;
  voices?: readonly string[] | undefined;
  /** Hangs up on the calls of assignments that were just stopped. */
  hangUp?: AgentCalls['hangUp'] | undefined;
};

/** An agent with the version it runs, or the one that is to be its first. */
const agentRows = (tx: Tx) => tx`select p.id,p.status,p.paused_reason,p.active_version_id,
    p.created_at,p.updated_at,v.name,v.description,a.number,v.definition,w.id as pending_id,w.number as pending_number,w.validation as pending_validation,
    p.created_at::text as stamp
  from job_plans p
    left join job_plan_versions a on a.workspace_id=p.workspace_id and a.id=p.active_version_id
    left join job_plan_versions w on w.workspace_id=p.workspace_id and w.id=p.pending_version_id
    left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=coalesce(a.id,w.id)`;

/**
 * Agents and their assignments (agents-rebuild-step-1 §9). An agent is a plan
 * of kind `agent` and an assignment is one of its jobs, until step 5 renames
 * the tables. Nothing here asks for an approval.
 */
export class Agents {
  constructor(
    private readonly sql: Sql,
    private readonly mailboxes: Mailboxes,
    private readonly options: AgentsOptions = {},
  ) {}

  private get ports() {
    const { extensions, voices = [] } = this.options;
    return { mailboxes: this.mailboxes, extensions, voices };
  }

  private tx<T>(caller: Caller, fn: (tx: Tx) => Promise<T>) {
    return inWorkspace(this.sql, caller.workspaceId, fn);
  }

  /** Reading needs the read scope and nothing more. */
  private reader(caller: Caller) {
    if (!caller.scopes.includes('read')) throw forbidden('this needs the read scope');
  }

  /**
   * The member who acts: a person, or the person whose agent this is when they
   * trust it (agent-trust spec). An Editor may do everything here.
   */
  private async member(tx: Tx, caller: Caller, what: string): Promise<Member> {
    if (!caller.scopes.includes('write')) throw forbidden('this needs the write scope');
    const acting =
      caller.actor.type === 'user' || caller.trusted
        ? caller
        : // An unattended CLI window is the person's yes. It is checked and noted below.
          caller.cli?.windowId
          ? { userId: caller.cli.userId }
          : await actForPerson(tx, caller, 'editor');
    if (!acting?.userId) throw trustRequired('editor', what);
    await lockSchemaShared(tx, caller.workspaceId);
    await lockJobMember(tx, caller.workspaceId, acting.userId);
    const live = await liveJobMember(tx, caller.workspaceId, acting.userId);
    if (!live || live.role === 'viewer')
      throw forbidden(`Only a workspace Editor or Admin can ${what}.`);
    // Only for a window. Trust already holds the login row, and logging out locks in the other order.
    if (caller.cli?.windowId) await recheckCliDataWrite(tx, caller.workspaceId, caller.cli);
    return { userId: acting.userId, name: live.user_name };
  }

  private async row(tx: Tx, workspaceId: string, id: string, lock = false) {
    const [row] = await tx<AgentRow[]>`${agentRows(tx)}
      where p.workspace_id=${workspaceId} and p.id=${uuid.parse(id)} and p.kind='agent'
      ${lock ? tx`for update of p` : tx``}`;
    if (!row) throw notFound('agent');
    return row;
  }

  private summary(row: AgentRow): AgentSummary {
    return {
      id: row.id,
      name: row.name ?? '',
      description: row.description,
      state: stateOf(row.status),
      pausedReason: row.paused_reason,
      versionId: row.active_version_id,
      versionNumber: row.number,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private async detail(tx: Tx, workspaceId: string, row: AgentRow): Promise<AgentDetail> {
    const email = row.definition?.channels.email;
    const named = row.definition
      ? await definitionMailbox(tx, workspaceId, this.mailboxes, row.definition)
      : undefined;
    const actions: AgentDetail['actions'] =
      row.status === 'archived'
        ? []
        : [
            ...(row.status === 'active' ? (['pause'] as const) : (['turn_on'] as const)),
            'archive',
            'save_version',
            ...(row.status === 'draft' ? [] : (['start_assignment'] as const)),
          ];
    return {
      ...this.summary(row),
      pendingVersion:
        row.pending_id && row.pending_number
          ? {
              id: row.pending_id,
              number: row.pending_number,
              ...checkState(row.pending_validation),
            }
          : null,
      triggers: await triggerStatuses(tx, workspaceId, row.id, row.definition),
      definition: row.definition,
      mailbox: email
        ? {
            provider: email.provider,
            accountId: email.accountId,
            label: named?.mailbox?.label ?? null,
          }
        : null,
      actions,
    };
  }

  async list(caller: Caller, input: PageInput = {}): Promise<AgentPage<AgentSummary>> {
    this.reader(caller);
    const { cursor, limit } = pageInput.parse(input);
    return this.tx(caller, async (tx) => {
      const rows = await tx<(AgentRow & { stamp: string })[]>`${agentRows(tx)}
        where p.workspace_id=${caller.workspaceId} and p.kind='agent'
          and ${after(tx, tx`p.created_at`, tx`p.id`, cursor, true)}
        order by p.created_at desc,p.id desc limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      return { items: items.map((row) => this.summary(row)), nextCursor };
    });
  }

  async get(caller: Caller, id: string): Promise<AgentDetail> {
    this.reader(caller);
    return this.tx(caller, async (tx) =>
      this.detail(tx, caller.workspaceId, await this.row(tx, caller.workspaceId, id)),
    );
  }

  /** What fired the agent's triggers, newest first, and why some of it started nothing. */
  async triggerActivity(
    caller: Caller,
    id: string,
    input: PageInput = {},
  ): Promise<AgentPage<AgentTriggerActivity>> {
    this.reader(caller);
    const { cursor, limit } = pageInput.parse(input);
    return this.tx(caller, async (tx) => {
      const agent = await this.row(tx, caller.workspaceId, id);
      return triggerActivity(tx, caller.workspaceId, agent.id, cursor, limit);
    });
  }

  /** What a definition can name: record types, extension tools, and the types its code is checked against. */
  async capabilities(caller: Caller): Promise<AgentCapabilities> {
    this.reader(caller);
    const ws = caller.workspaceId;
    // An app, a key or the CLI lists the accounts of the person it works for.
    const member = caller.userId ?? caller.cli?.userId ?? caller.person?.id ?? null;
    const { recordTypes, extensionTools, ...whatsapp } = await this.tx(caller, async (tx) => ({
      recordTypes: triggerTypes(await getSchema(tx, ws)),
      ...(await this.whatsapp(tx, ws)),
      extensionTools: (await this.options.extensions?.capabilities(tx, ws, member)) ?? [],
    }));
    return {
      recordTypes,
      extensionTools,
      ...whatsapp,
      voices: [...(this.options.voices ?? [])],
      types: codeTypes(
        await builtInCodeTools(this.options.host, ws),
        extensionTools
          .filter((tool) => !tool.unavailable)
          .map(({ name, effect, inputSchema, outputSchema }) => ({
            name,
            effect,
            inputSchema,
            ...(outputSchema && { outputSchema: outputSchema as JsonSchemaSubset }),
          })),
      ),
    };
  }

  private async whatsapp(tx: Tx, workspaceId: string) {
    const numbers = await workspaceNumbers(tx, workspaceId);
    const missing = [
      ...(numbers.some(({ whatsapp }) => whatsapp)
        ? []
        : [
            numbers.length
              ? 'None of the numbers has WhatsApp on. An operator turns it on.'
              : 'The workspace has no phone number. An operator assigns one.',
          ]),
      ...((await conversationType(tx, workspaceId))
        ? []
        : [
            'No conversation event type is bound, and conversations are logged as one. An Admin binds it: read the guide discover_schema.',
          ]),
    ];
    return {
      numbers: numbers.map((number) => ({ ...number })),
      templates: await templatesOf(tx, workspaceId),
      missing,
    };
  }

  private async checking(workspaceId: string, version: { id: string; live: boolean }) {
    if (!version.live) await this.options.wakeCheck?.(workspaceId, version.id);
  }

  /** A new agent is a draft until it is first turned on. */
  async create(caller: Caller, raw: CreateAgentInput): Promise<AgentDetail> {
    const input = createAgentSchema.parse(raw);
    const { agent, version } = await this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'create an agent');
      // Its version may go live in this transaction, which nothing may read half done.
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const [plan] = await tx<{ id: string }[]>`insert into job_plans(workspace_id,kind,created_by)
        values(${caller.workspaceId},'agent',${tx.json(jsonValue(caller.actor))}) returning id`;
      if (!plan) throw new Error('agent insert returned no row');
      const version = await insertVersion(
        tx,
        this.ports,
        { workspaceId: caller.workspaceId, actor: caller.actor, userId: member.userId },
        plan.id,
        {
          name: input.name,
          description: input.description ?? null,
          definition: input.definition,
        },
      );
      const agent = await this.detail(
        tx,
        caller.workspaceId,
        await this.row(tx, caller.workspaceId, plan.id),
      );
      return { agent, version };
    });
    await this.checking(caller.workspaceId, version);
    return agent;
  }

  /**
   * Saves a version and makes it the one that runs, once its code passed its
   * check. A live assignment moves to it at its next run. The undo names the
   * version that ran before.
   */
  async saveVersion(
    caller: Caller,
    id: string,
    raw: SaveAgentVersionInput,
  ): Promise<AgentVersionSaved> {
    const input = saveAgentVersionSchema.parse(raw);
    const result = await this.tx(caller, async (tx): Promise<AgentVersionSaved> => {
      const member = await this.member(tx, caller, 'change an agent');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      await lockPlanRouting(tx, caller.workspaceId, uuid.parse(id));
      const before = await this.row(tx, caller.workspaceId, id, true);
      if (before.status === 'archived') throw archived();
      const version = await insertVersion(
        tx,
        this.ports,
        { workspaceId: caller.workspaceId, actor: caller.actor, userId: member.userId },
        before.id,
        {
          name: input.name ?? before.name ?? '',
          description: input.description ?? before.description,
          definition: input.definition,
        },
      );
      return {
        version: { ...version, check: version.live ? 'passed' : 'checking', problems: [] },
        agent: await this.detail(
          tx,
          caller.workspaceId,
          await this.row(tx, caller.workspaceId, id),
        ),
        undo: before.active_version_id ? { versionId: before.active_version_id } : null,
      };
    });
    await this.checking(caller.workspaceId, result.version);
    return result;
  }

  /** The undo of a saved version: an earlier version runs again, checked first if it never passed. */
  async restoreVersion(caller: Caller, id: string, versionId: string): Promise<AgentDetail> {
    const { agent, version } = await this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'change an agent');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      await lockPlanRouting(tx, caller.workspaceId, uuid.parse(id));
      const before = await this.row(tx, caller.workspaceId, id, true);
      if (before.status === 'archived') throw archived();
      const version = await restoreVersion(
        tx,
        this.ports,
        { workspaceId: caller.workspaceId, userId: member.userId },
        before.id,
        uuid.parse(versionId),
      );
      if (!version) throw notFound('agent version');
      const agent = await this.detail(
        tx,
        caller.workspaceId,
        await this.row(tx, caller.workspaceId, id),
      );
      return { agent, version };
    });
    await this.checking(caller.workspaceId, version);
    return agent;
  }

  /** One version: its definition, what its check found and what its code exports. */
  async version(caller: Caller, id: string, versionId: string): Promise<AgentVersionDetail> {
    this.reader(caller);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const agent = await this.row(tx, ws, id);
      const [version] = await tx<
        {
          id: string;
          number: number;
          name: string;
          description: string | null;
          definition: AgentDefinition;
          validation: unknown;
          created_at: Date;
        }[]
      >`select id,number,name,description,definition,validation,created_at from job_plan_versions
        where workspace_id=${ws} and plan_id=${agent.id} and id=${uuid.parse(versionId)}
          and definition is not null`;
      if (!version) throw notFound('agent version');
      const manifest = manifestOf(version.validation);
      return {
        id: version.id,
        number: version.number,
        ...checkState(version.validation),
        agentId: agent.id,
        name: version.name,
        description: version.description,
        definition: version.definition,
        exports: manifest && {
          tools: manifest.tools.map(({ name }) => name),
          routines: manifest.routines,
          context: manifest.context,
        },
        active: agent.active_version_id === version.id,
        createdAt: version.created_at.toISOString(),
      };
    });
  }

  /** Turns an agent on, pauses it or archives it. Archiving stops its assignments for good. */
  async setState(caller: Caller, id: string, raw: { state: string }): Promise<AgentDetail> {
    const { state } = agentStateSchema.parse(raw);
    const ws = caller.workspaceId;
    const agent = await this.tx(caller, async (tx) => {
      await this.member(tx, caller, 'turn an agent on or off');
      await lockJobConfiguration(tx, ws, true);
      await lockPlanRouting(tx, ws, uuid.parse(id));
      const row = await this.row(tx, ws, id, true);
      if (row.status === 'archived') {
        if (state !== 'archived') throw archived();
      } else if (state === 'archived') {
        const live = await tx<JobView[]>`select * from jobs where workspace_id=${ws}
          and plan_id=${row.id} and state in ('running','waiting','needs_you') order by id for update`;
        for (const job of live) await closeJob(tx, job, 'stopped', 'agent_archived');
        await clearPending(tx, ws, row.id);
        await stopTriggers(tx, ws, row.id);
        await tx`update job_plans set status='archived',stop_on_retirement=true,paused_reason=null,
          updated_at=clock_timestamp() where workspace_id=${ws} and id=${row.id}`;
      } else if (state === 'paused') {
        if (row.status === 'draft')
          throw refuse(
            409,
            'agent_not_on',
            'This agent was never turned on, so there is nothing to pause.',
            {
              actions: ['turn_on'],
            },
          );
        // Runs in flight stop now and start again when it is turned on. The inbox is kept.
        await setPlanPause(tx, ws, row, 'paused');
      } else if (!row.active_version_id) {
        const { check, problems } = checkState(row.pending_validation);
        throw check === 'checking'
          ? refuse(
              409,
              'version_checking',
              'Its code is still being checked. Read the agent again in a few seconds, then turn it on.',
              { versionId: row.pending_id },
            )
          : refuse(
              409,
              'version_check_failed',
              'Its code did not pass its check. Fix the problems and save a new version.',
              { versionId: row.pending_id, check, problems },
            );
      } else if (row.status === 'draft') {
        if (row.definition) await this.checkChannels(tx, ws, row.definition);
        await tx`update job_plans set status='active',updated_at=clock_timestamp()
          where workspace_id=${ws} and id=${row.id}`;
        // Its triggers start from now: nothing from before starts work.
        if (row.definition) await syncTriggers(tx, ws, row.id, row.definition, caller.actor);
      } else {
        if (row.definition) await this.checkChannels(tx, ws, row.definition);
        await setPlanPause(tx, ws, row, 'active');
        // What arrived while it was paused is due now.
        wakeAgents(ws);
      }
      return this.detail(tx, ws, await this.row(tx, ws, id));
    });
    if (agent.state === 'archived') await this.options.hangUp?.(ws, { planId: agent.id });
    return agent;
  }

  private async checkChannels(tx: Tx, workspaceId: string, definition: AgentDefinition) {
    await checkWhatsApp(tx, workspaceId, definition);
    await checkPhone(tx, workspaceId, definition, this.ports);
  }

  /**
   * Starts an assignment. With `key: 'record'` the agent keeps one live
   * assignment per record, and a second start returns the live one. The same
   * `idempotencyKey` returns the assignment it started.
   */
  async start(caller: Caller, agentId: string, raw: StartAssignmentInput) {
    const input = startAssignmentSchema.parse(raw);
    if (input.key === 'record' && !input.about)
      throw refuse(
        422,
        'invalid_input',
        'key "record" needs about: the record to keep one assignment for.',
      );
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx): Promise<AssignmentReceipt> => {
      const member = await this.member(tx, caller, 'start an assignment');
      await lockJobConfiguration(tx, ws);
      const found = !input.about || (await lockAbout(tx, ws, input.about));
      await lockPlanRouting(tx, ws, uuid.parse(agentId));
      const agent = await this.row(tx, ws, agentId);
      const { idempotencyKey, ...request } = input;
      const key = {
        planId: agent.id,
        sourceKind: 'start',
        sourceScope: member.userId,
        sourceId: idempotencyKey,
      };
      const hash = requestHash(request);
      const prior = await findReceipt(tx, ws, key, hash);
      if (prior?.jobId)
        return { assignment: await this.assignmentSummary(tx, ws, prior.jobId), created: false };
      if (agent.status === 'draft' || agent.status === 'archived' || !agent.active_version_id)
        throw refuse(
          409,
          agent.status === 'archived' ? 'agent_archived' : 'agent_not_on',
          agent.status === 'archived'
            ? 'This agent is archived and takes no more assignments.'
            : 'Turn the agent on before you start an assignment.',
          { actions: agent.status === 'archived' ? [] : ['turn_on'] },
        );
      if (!found) throw refuse(422, 'invalid_input', 'There is no record with the ID in about.');
      const existing =
        input.key === 'record'
          ? await findLiveRecordJob(tx, ws, agent.id, input.about ?? null)
          : undefined;
      if (existing) {
        await saveReceipt(tx, ws, key, hash, 'active_job_conflict', existing.id);
        return { assignment: await this.assignmentSummary(tx, ws, existing.id), created: false };
      }
      const [version] = await tx<JobVersion[]>`select * from job_plan_versions
        where workspace_id=${ws} and id=${agent.active_version_id}`;
      if (!version) throw new Error('missing active agent version');
      const job = await createJob(tx, ws, {
        planId: agent.id,
        planKind: 'agent',
        versionId: version.id,
        keyMode: input.key === 'record' ? 'record' : 'occurrence',
        focusRecordId: input.about ?? null,
        input: {
          goal: input.goal,
          ...(input.instructions && { instructions: input.instructions }),
        },
        authority: agentAuthority({
          principalUserId: member.userId,
          questionRecipientUserId: member.userId,
        }),
        limits: version.limits,
        startedBy: caller.actor,
      });
      const accepted = await saveReceipt(tx, ws, key, hash, 'started', job.id);
      await appendJobInbox(tx, ws, job, accepted, 'start', {
        goal: input.goal,
        ...(input.instructions && { instructions: input.instructions }),
        by: who(caller, member),
      });
      return { assignment: await this.assignmentSummary(tx, ws, job.id), created: true };
    });
  }

  /** A message to the agent starts an assignment with the message as its goal. */
  messageAgent(caller: Caller, agentId: string, raw: AgentMessageInput) {
    const { text, idempotencyKey } = agentMessageSchema.parse(raw);
    return this.start(caller, agentId, { goal: text, idempotencyKey });
  }

  private async assignment(tx: Tx, workspaceId: string, id: string, lock = false) {
    const [found] = await tx<JobView[]>`select * from jobs
      where workspace_id=${workspaceId} and id=${uuid.parse(id)} and plan_kind='agent'`;
    if (!found) throw notFound('assignment');
    if (!lock) return found;
    await lockPlanRouting(tx, workspaceId, found.plan_id);
    const job = await lockJob(tx, workspaceId, id);
    if (!job) throw notFound('assignment');
    return job;
  }

  /** A member's word to a live assignment. It wakes the assignment as a `note` event. */
  async messageAssignment(caller: Caller, id: string, raw: AgentMessageInput) {
    const { text, idempotencyKey } = agentMessageSchema.parse(raw);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'message an assignment');
      await lockJobConfiguration(tx, ws);
      const job = await this.assignment(tx, ws, id);
      const receipt = await routeJobDelivery(tx, ws, {
        planId: job.plan_id,
        sourceKind: 'note',
        sourceScope: `${job.id}/${member.userId}`,
        sourceId: idempotencyKey,
        kind: 'note',
        payload: {
          text,
          author: who(caller, member),
        },
        jobIds: [job.id],
      });
      if (receipt.disposition === 'ignored') throw ended();
      return { delivered: true, assignment: await this.assignmentSummary(tx, ws, job.id) };
    });
  }

  async answer(caller: Caller, id: string, questionId: string, raw: AnswerQuestionInput) {
    const answer = answerQuestionSchema.parse(raw);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'answer a question');
      await lockJobConfiguration(tx, ws);
      const job = await this.assignment(tx, ws, id, true);
      const [question] = await tx<
        {
          id: string;
          options: string[] | null;
          closed_at: Date | null;
          recipient_user_id: string | null;
        }[]
      >`select id,options,closed_at,recipient_user_id from job_questions
        where workspace_id=${ws} and job_id=${job.id} and id=${uuid.parse(questionId)} for update`;
      if (!question) throw notFound('question');
      // A question is answered by the member it was put to, as in Jobs.
      if (question.recipient_user_id && question.recipient_user_id !== member.userId)
        throw forbidden('This question was put to another member.');
      const payload = {
        questionId,
        answer: 'text' in answer ? answer.text : answer.option,
        by: who(caller, member),
      };
      const key = {
        planId: job.plan_id,
        sourceKind: 'answer' as const,
        sourceScope: job.id,
        sourceId: questionId,
      };
      if (question.closed_at || !isLiveJob(job.state)) {
        // The same answer again is the answer already given.
        const prior = await findReceipt(
          tx,
          ws,
          key,
          requestHash({ kind: 'answer', payload }),
        ).catch((error: unknown) => {
          if (error instanceof AppError && error.code === 'idempotency_conflict') return undefined;
          throw error;
        });
        if (prior) return { answered: true };
        throw refuse(
          409,
          'question_closed',
          'This question already has an answer, or its assignment ended.',
        );
      }
      if ('option' in answer && !question.options?.includes(answer.option))
        throw refuse(
          422,
          'invalid_input',
          'Choose one of the offered options, or answer with text.',
          {
            options: question.options ?? [],
          },
        );
      await tx`update job_questions set answer=${tx.json(jsonValue(answer))},
        answered_by=${tx.json(jsonValue(caller.actor))},closed_at=clock_timestamp()
        where id=${question.id}`;
      await routeJobDelivery(tx, ws, { ...key, kind: 'answer', payload, jobIds: [job.id] });
      return { answered: true };
    });
  }

  /**
   * Settles an action whose result is unknown: it arrived, or it did not. Or
   * drops a call that is stuck before it was sent, so the run stops waiting on it.
   */
  async resolveAction(caller: Caller, id: string, actionId: string, raw: ResolveActionInput) {
    const input = resolveActionSchema.parse(raw);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'settle an action');
      await lockJobConfiguration(tx, ws);
      await lockUnknownSend(tx, ws, uuid.parse(id), uuid.parse(actionId));
      const job = await this.assignment(tx, ws, id, true);
      const evidence = {
        by: who(caller, member),
        ...(input.note && { note: input.note }),
      };
      const [action] = await tx<JobAction[]>`select * from job_actions where workspace_id=${ws}
        and job_id=${job.id} and id=${uuid.parse(actionId)} for update`;
      if (!action) throw notFound('action');
      if (input.outcome === 'dropped' && action.kind === 'function') {
        if (action.status === 'done' || action.status === 'failed')
          throw refuse(409, 'action_not_droppable', 'This call has ended already.', {
            status: action.status,
          });
        if (await isInFlight(tx, action))
          throw refuse(
            409,
            'action_not_droppable',
            'This call is running now. Try again when its run has ended, or stop the assignment.',
          );
        wakeAgents(ws, job.id);
        const dropped = await dropFunctionCall(tx, ws, job.plan_id, action);
        return { actionId: dropped.id, status: dropped.status };
      }
      if (input.outcome === 'dropped') {
        if (action.status !== 'pending' || action.dispatch_state !== 'reserved')
          throw refuse(
            409,
            'action_not_droppable',
            'Only a call that was never sent can be dropped. Settle a sent one as done or not_done.',
          );
        wakeAgents(ws, job.id);
        const dropped = await refuseReserved(tx, action, 'dropped');
        return { actionId: dropped.id, status: dropped.status };
      }
      const settled = await settleUnknownAction(
        tx,
        ws,
        job.id,
        action.id,
        input.outcome === 'done'
          ? { status: 'done', evidence }
          : { status: 'failed', errorCode: 'not_done', evidence },
      );
      await keepSettledSend(tx, ws, settled);
      return { actionId: settled.id, status: settled.status };
    });
  }

  /**
   * Ends the assignment at once. A run in progress loses its lease and dispatches
   * nothing more, and a phone call is hung up.
   */
  async stop(caller: Caller, id: string): Promise<AssignmentSummary> {
    const ws = caller.workspaceId;
    const stopped = await this.tx(caller, async (tx) => {
      await this.member(tx, caller, 'stop an assignment');
      await lockJobConfiguration(tx, ws);
      const job = await this.assignment(tx, ws, id, true);
      if (job.state !== 'stopped') {
        if (!isLiveJob(job.state)) throw ended();
        await closeJob(tx, job, 'stopped', 'person_stopped');
      }
      return this.assignmentSummary(tx, ws, job.id);
    });
    await this.options.hangUp?.(ws, { jobId: stopped.id });
    return stopped;
  }

  private summaries(tx: Tx, workspaceId: string, where: ReturnType<Tx>, limit: number) {
    return tx<SummaryRow[]>`select j.id,j.plan_id,v.name as agent_name,j.input->>'goal' as goal,
        j.input->>'instructions' as instructions,j.focus_record_id,r.label as about_label,j.state,
        j.state_reason,j.outcome,j.started_by,j.started_at,j.ended_at,j.expires_at,j.timer_at,
        j.notes,j.call_brief,j.send_count,j.version_id,j.started_at::text as stamp
      from jobs j join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
        left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
        left join records r on r.workspace_id=j.workspace_id and r.id=j.focus_record_id
      where j.workspace_id=${workspaceId} and j.plan_kind='agent' and ${where}
      order by j.started_at desc,j.id desc limit ${limit}`;
  }

  private async assignmentSummary(tx: Tx, workspaceId: string, id: string) {
    const [row] = await this.summaries(tx, workspaceId, tx`j.id=${id}`, 1);
    if (!row) throw notFound('assignment');
    return summary(row);
  }

  async listAssignments(
    caller: Caller,
    agentId: string,
    input: PageInput = {},
  ): Promise<AgentPage<AssignmentSummary>> {
    this.reader(caller);
    const { cursor, limit } = pageInput.parse(input);
    return this.tx(caller, async (tx) => {
      const agent = await this.row(tx, caller.workspaceId, agentId);
      const rows = await this.summaries(
        tx,
        caller.workspaceId,
        tx`j.plan_id=${agent.id} and ${after(tx, tx`j.started_at`, tx`j.id`, cursor, true)}`,
        limit + 1,
      );
      const { items, nextCursor } = page(rows, limit);
      return { items: items.map(summary), nextCursor };
    });
  }

  /** An assignment with its notes and open items, enough to answer or settle without another read. */
  async getAssignment(caller: Caller, id: string): Promise<AssignmentDetail> {
    this.reader(caller);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const [row] = await this.summaries(tx, ws, tx`j.id=${uuid.parse(id)}`, 1);
      if (!row) throw notFound('assignment');
      const [version] = await tx<{ definition: AgentDefinition | null; runs: number }[]>`
        select definition, ${runsUsed(tx, row.id)} as runs from job_plan_versions where workspace_id=${ws} and id=${row.version_id}`;
      const limits = agentDefinitionSchema.shape.limits.parse(version?.definition?.limits);
      const spent = await modelSpend(tx, ws, row.id);
      const questions = await tx<
        {
          id: string;
          question: string;
          options: string[] | null;
          created_at: Date;
          recipient_user_id: string;
          name: string | null;
        }[]
      >`select q.id,q.question,q.options,q.created_at,q.recipient_user_id,u.name
        from job_questions q left join retainer_workspace_members() u
          on u.user_id=q.recipient_user_id
        where q.workspace_id=${ws} and q.job_id=${row.id} and q.closed_at is null
        order by q.created_at`;
      const wakeups = await pendingWakeups(tx, ws, row.id);
      const watches = await tx<
        { id: string; record_id: string; label: string | null; reason: string }[]
      >`select w.id,w.record_id,r.label,w.reason from job_watches w
          left join records r on r.workspace_id=w.workspace_id and r.id=w.record_id
        where w.workspace_id=${ws} and w.job_id=${row.id} and w.cancelled_at is null
          and w.fired_at is null order by w.created_at,w.id`;
      const unknown = (await unknownActions(tx, ws, row.id)) as (JobAction & {
        created_at?: Date;
      })[];
      const live = isLiveJob(row.state);
      return {
        ...summary(row),
        instructions: row.instructions,
        notes: String((row.notes as { text?: unknown }).text ?? ''),
        limits: {
          ...limits,
          runsUsed: version?.runs ?? 0,
          sendsUsed: row.send_count,
          modelUsdUsed: spent,
        },
        openItems: {
          questions: questions.map((q) => ({
            id: q.id,
            question: q.question,
            options: q.options ?? [],
            recipient: { id: q.recipient_user_id, name: q.name },
            askedAt: q.created_at.toISOString(),
          })),
          wakeups: wakeups.map((w) => ({ id: w.id, at: w.at.toISOString(), reason: w.reason })),
          watches: watches.map((w) => ({
            id: w.id,
            record: { id: w.record_id, label: w.label },
            reason: w.reason,
          })),
          unknownActions: unknown.map((a) => ({
            id: a.id,
            tool: a.tool ?? a.operation,
            summary: JSON.stringify((a.request as { input?: unknown } | null)?.input ?? null).slice(
              0,
              500,
            ),
            since: (a.created_at ?? new Date(0)).toISOString(),
          })),
        },
        addresses: live ? await addressViews(tx, ws, row.id) : [],
        callBrief: row.call_brief,
        liveCall: (await liveCall(tx, ws, row.id)) ?? null,
        actions: live
          ? [
              'message',
              'stop',
              ...(questions.length ? (['answer'] as const) : []),
              ...(unknown.length ? (['resolve_action'] as const) : []),
            ]
          : [],
      };
    });
  }

  async runs(caller: Caller, id: string, input: PageInput = {}): Promise<AgentPage<AssignmentRun>> {
    this.reader(caller);
    const { cursor, limit } = pageInput.parse(input);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const job = await this.assignment(tx, ws, id);
      const rows = await tx<
        {
          id: string;
          kind: 'run' | 'call';
          number: number;
          state: string;
          attempt: number;
          claimed_at: Date;
          finished_at: Date | null;
          reported_ending: { kind: string } | null;
          log_line: string | null;
          failure_code: string | null;
          model_answers: number;
          model_usd: string;
          stamp: string;
        }[]
      >`select id,kind,number,state,attempt,claimed_at,finished_at,reported_ending,log_line,failure_code,
          model_answers,model_usd::text,claimed_at::text as stamp
        from job_runs where workspace_id=${ws} and job_id=${job.id}
          and ${after(tx, tx`claimed_at`, tx`id`, cursor, true)}
        order by claimed_at desc,id desc limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      const calls = await callsOf(
        tx,
        ws,
        job.id,
        items.filter(({ kind }) => kind === 'call').map((run) => run.id),
      );
      return {
        items: items.map((run) => ({
          id: run.id,
          kind: run.kind,
          call: calls.get(run.id) ?? null,
          number: run.number,
          state: run.state,
          attempt: run.attempt,
          startedAt: run.claimed_at.toISOString(),
          finishedAt: run.finished_at?.toISOString() ?? null,
          ending: run.reported_ending
            ? { kind: run.reported_ending.kind, text: run.log_line ?? '' }
            : null,
          failure: run.failure_code,
          modelAnswers: run.model_answers,
          modelUsd: Number(run.model_usd),
        })),
        nextCursor,
      };
    });
  }

  /** The action log: every tool call the agent made, reads included, with what it was shown. */
  async actions(
    caller: Caller,
    id: string,
    input: PageInput = {},
  ): Promise<AgentPage<AssignmentAction>> {
    this.reader(caller);
    const { cursor, limit } = pageInput.parse(input);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const job = await this.assignment(tx, ws, id);
      const rows = await tx<
        (JobAction & { created_at: Date; finished_at: Date | null; stamp: string })[]
      >`select a.*,a.created_at::text as stamp from job_actions a
        where a.workspace_id=${ws} and a.job_id=${job.id}
          and ${after(tx, tx`a.created_at`, tx`a.id`, cursor, true)}
        order by a.created_at desc,a.id desc limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      const calls = await callsOf(
        tx,
        ws,
        job.id,
        items.filter(({ kind }) => kind === 'call').map((a) => a.id),
      );
      return {
        items: items.map((a) => ({
          id: a.id,
          call: calls.get(a.id) ?? null,
          runId: a.first_run_id,
          parentId: a.parent_id,
          step: a.step,
          tool: a.tool ?? a.operation,
          effect: a.effect_class,
          status: a.status,
          error: a.error_code,
          input: (a.request as { input?: unknown } | null)?.input ?? null,
          result: a.status === 'pending' ? null : toolOutput(a),
          createdAt: a.created_at.toISOString(),
          finishedAt: a.finished_at?.toISOString() ?? null,
          delivery: deliveryOf(a),
        })),
        nextCursor,
      };
    });
  }
}

/** The addresses an assignment owns, with whether free text can be sent there now. */
async function addressViews(
  tx: Tx,
  workspaceId: string,
  jobId: string,
): Promise<AssignmentAddress[]> {
  const views: AssignmentAddress[] = [];
  for (const { channel, number, person } of await ownedAddresses(tx, workspaceId, jobId)) {
    const until = channel === 'whatsapp' ? await openWindow(tx, workspaceId, number, person) : null;
    views.push({
      channel,
      number,
      person,
      freeTextUntil: until?.toISOString() ?? null,
    });
  }
  return views;
}

type SummaryRow = {
  id: string;
  plan_id: string;
  agent_name: string | null;
  goal: string | null;
  instructions: string | null;
  focus_record_id: string | null;
  about_label: string | null;
  state: AssignmentSummary['state'];
  state_reason: string | null;
  outcome: string | null;
  started_by: AssignmentSummary['startedBy'];
  started_at: Date;
  ended_at: Date | null;
  expires_at: Date;
  timer_at: Date | null;
  notes: unknown;
  call_brief: string | null;
  send_count: number;
  version_id: string;
  stamp: string;
};

function summary(row: SummaryRow): AssignmentSummary {
  return {
    id: row.id,
    agentId: row.plan_id,
    agentName: row.agent_name ?? '',
    goal: row.goal ?? '',
    about: row.focus_record_id ? { id: row.focus_record_id, label: row.about_label } : null,
    state: row.state,
    reason: row.state_reason,
    outcome: row.outcome,
    startedBy: row.started_by,
    startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null,
    expiresAt: row.expires_at.toISOString(),
    nextWakeupAt: row.timer_at?.toISOString() ?? null,
  };
}

const archived = () =>
  refuse(409, 'agent_archived', 'This agent is archived. Create a new agent to go on.', {
    actions: [],
  });
