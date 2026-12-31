import {
  type AgentCapabilities,
  type AgentConversation,
  type AgentConversationDetail,
  type AgentConversationFilter,
  type AgentDefinition,
  type AgentDetail,
  type AgentFilter,
  type AgentMessageInput,
  type AgentPage,
  type AgentState,
  type AgentSummary,
  type AgentTestReceipt,
  type AgentTriggerActivity,
  type AgentUpdate,
  type AgentVersionDetail,
  type AgentVersionSaved,
  type AgentVersionSummary,
  type AnswerQuestionInput,
  type AssignmentAction,
  type AssignmentAddress,
  type AssignmentDetail,
  type AssignmentFilter,
  type AssignmentReceipt,
  type AssignmentRun,
  type AssignmentSummary,
  agentConversationFilterSchema,
  agentDefinitionSchema,
  agentFilterSchema,
  agentMessageSchema,
  agentStateSchema,
  agentUpdateFilterSchema,
  answerQuestionSchema,
  assignmentFilterSchema,
  type CreateAgentInput,
  createAgentSchema,
  type JsonSchemaSubset,
  type ResolveActionInput,
  resolveActionSchema,
  type SaveAgentVersionInput,
  type StartAssignmentInput,
  saveAgentVersionSchema,
  startAssignmentSchema,
  type TestAgentInput,
  testAgentSchema,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import { z } from 'zod';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import {
  dropFunctionCall,
  isInFlight,
  refuseReserved,
  settleUnknownAction,
} from '../assignment-runtime/actions.js';
import { liveJobMember, lockJobMember } from '../assignment-runtime/authority.js';
import { modelSpend } from '../assignment-runtime/decisions.js';
import {
  appendJobInbox,
  createJob,
  findLiveRecordJob,
  findReceipt,
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
  saveReceipt,
} from '../assignment-runtime/delivery.js';
import { setPlanPause } from '../assignment-runtime/pause.js';
import { agentAuthority } from '../assignment-runtime/rules.js';
import { closeJob, isLiveJob, jobClock, lockJob, runsUsed } from '../assignment-runtime/state.js';
import type { JobAction, JobView } from '../assignment-runtime/types.js';
import { wakeAgents } from '../assignment-runtime/wake.js';
import { pendingWakeups } from '../assignment-runtime/wakeups.js';
import type { Caller } from '../caller.js';
import { recheckCliDataWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { after, page } from '../db/pagination.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { withoutPageAddresses, withoutPageKeys } from '../page-address.js';
import { requireObject } from '../records/service.js';
import { getSchema } from '../schema/compiled.js';
import { actForPerson, readTrust, trustConnection, trustRequired } from '../trust.js';
import { ownedAddresses } from './addresses.js';
import { callsOf, liveCall } from './call-view.js';
import type { AgentCalls } from './calls.js';
import { builtInCodeTools, checkState, codeTypes, manifestOf } from './code.js';
import { listConversations, readConversation } from './conversations.js';
import {
  builderWarnings,
  checkPhone,
  checkReferences,
  checkWhatsApp,
  conversationType,
  definitionMailbox,
} from './definition.js';
import type { ExtensionTools } from './extension-tools.js';
import type { Mailboxes } from './mail.js';
import { createAssignment, lockAbout, versionById } from './start.js';
import { notMatched, sampleStart } from './test-start.js';
import { toolOutput } from './tools.js';
import {
  stopTriggers,
  syncTriggers,
  triggerActivity,
  triggerStatuses,
  triggerTypes,
} from './triggers.js';
import { clearPending, insertVersion, restoreVersion } from './versions.js';
import {
  type AgentCounts,
  actionTarget,
  agentCounts,
  assignmentPage,
  assignmentRow,
  assignmentSummary,
  closedQuestions,
  memberMessages,
  openQuestion,
  pendingCheck,
  savedNames,
  targetLabels,
  testResult,
  unknownItems,
} from './views.js';
import { openWindow, templatesOf, workspaceNumbers } from './whatsapp.js';
import { deliveryOf, keepSettledSend, lockUnknownSend } from './whatsapp-send.js';

const TEST_REVIEW =
  'Read the assignment until test.ending or test.failure is present. A finish is not a pass. Check the assignment actions for held and refused calls, exact recipients, wording and order. Compare each promised effect with an action. Retry with a fresh key to test a bypass or missing prerequisite.';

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
  /** The member its newest version acts for. */
  member_id: string | null;
  /** The member the version it runs, which is the one a test names, acts for. */
  active_member_id: string | null;
};
type CountedAgentRow = AgentRow & { counts: AgentCounts };
type Member = {
  userId: string;
  name: string;
  /** Acts as the member. Without it, a connection only prepares its own person's drafts. */
  trusted: boolean;
};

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
  /** Resolved at startup. Scripted runtimes inject their own dependencies. */
  execution?: { ready: boolean; code: boolean };
  /** Called after a save left a version to check. */
  wakeCheck?: (workspaceId: string, versionId: string) => Promise<void>;
  extensions?: ExtensionTools;
  /** Retainer's own tools, whose schemas an agent's code is typed with. */
  host?: RetainerToolHost;
  voices?: readonly string[] | undefined;
  /** Hangs up on the calls of assignments that were just stopped. */
  hangUp?: AgentCalls['hangUp'] | undefined;
  /** Where people open Retainer, and whether an address there names the workspace. */
  web?: { origin: string; slugs: boolean } | undefined;
};

/** Whom the caller reads for: a member, or the person it works for. */
const reads = (caller: Caller) => caller.userId ?? caller.cli?.userId ?? caller.person?.id ?? null;

/** An agent with the version it runs, or the one that is to be its first. */
const agentRows = (
  tx: Tx,
  { counts, columns }: { counts: Fragment; columns: Fragment } = { counts: tx``, columns: tx`` },
) => tx`select p.id,p.status,p.paused_reason,p.active_version_id,
    p.created_at,p.updated_at,v.name,v.description,a.number,v.definition,w.id as pending_id,w.number as pending_number,w.validation as pending_validation,
    coalesce(w.member_user_id,a.member_user_id) as member_id,
    a.member_user_id as active_member_id${columns},
    p.created_at::text as stamp
  from agents p
    ${counts}
    left join agent_versions a on a.workspace_id=p.workspace_id and a.id=p.active_version_id
    left join agent_versions w on w.workspace_id=p.workspace_id and w.id=p.pending_version_id
    left join agent_versions v on v.workspace_id=p.workspace_id and v.id=coalesce(a.id,w.id)`;

/** The same with its counts, which read every assignment it had: only where they are shown. */
const countedRows = (tx: Tx, member: string | null) =>
  agentRows(tx, { counts: agentCounts(tx, member), columns: tx`,to_jsonb(counts) as counts` });

/**
 * Agents and their assignments (agents-rebuild-step-1 §9). An agent is a plan
 * of kind `agent` and an assignment is one of its assignments, until step 5 renames
 * the tables. Nothing here asks for an approval.
 */
export class Agents {
  constructor(
    private readonly sql: Sql,
    private readonly mailboxes: Mailboxes,
    private readonly options: AgentsOptions = {},
  ) {}

  private requireExecution(code = false) {
    const runtime = this.options.execution;
    if (!runtime) return;
    if (!runtime.ready)
      throw new AppError(
        503,
        'agent_runtime_unavailable',
        'Configure the agent model and assignment worker before starting new work.',
      );
    if (code && !runtime.code)
      throw new AppError(
        503,
        'agent_check_unavailable',
        'Agent code checking needs the isolated runner and its API origin.',
      );
  }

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
  private async member(
    tx: Tx,
    caller: Caller,
    what: string,
    {
      agentId,
      drafts = false,
    }: {
      /** What it is about, for the link its person gets. */
      agentId?: string;
      /** Also a connection its person does not trust, for their own drafts (step 4 §4.1). */
      drafts?: boolean;
    } = {},
  ): Promise<Member> {
    if (!caller.scopes.includes('write')) throw forbidden('this needs the write scope');
    const acting =
      caller.actor.type === 'user' || caller.trusted
        ? caller
        : // An unattended CLI window is the person's yes. It is checked and noted below.
          caller.cli?.windowId
          ? { userId: caller.cli.userId }
          : await actForPerson(tx, caller, 'editor');
    const userId = acting?.userId ?? (drafts ? trustConnection(caller)?.userId : undefined);
    if (!userId) throw await this.needsTrust(tx, caller, what, agentId);
    await lockSchemaShared(tx, caller.workspaceId);
    await lockJobMember(tx, caller.workspaceId, userId);
    const live = await liveJobMember(tx, caller.workspaceId, userId);
    if (!live || live.role === 'viewer')
      throw forbidden(`Only a workspace Editor or Admin can ${what}.`);
    // Only for a window. Trust already holds the login row, and logging out locks in the other order.
    if (caller.cli?.windowId) await recheckCliDataWrite(tx, caller.workspaceId, caller.cli);
    return { userId, name: live.user_name, trusted: !!acting?.userId };
  }

  /** The refusal, with where the person does it themselves or trusts the connection. */
  private async needsTrust(tx: Tx, caller: Caller, what: string, agentId?: string) {
    const known = agentId && uuid.safeParse(agentId).data;
    return trustRequired('editor', what, {
      url: (known && (await this.link(tx, caller.workspaceId, known))) || undefined,
      settings:
        (await this.address(tx, caller.workspaceId, 'settings?tab=connections')) ?? undefined,
    });
  }

  /** What the caller may do here, for what a read offers next. */
  private async reach(tx: Tx, caller: Caller): Promise<'all' | 'drafts' | 'none'> {
    // The CLI gets its scope from each route it calls, so its member's role says what it may write.
    if (!caller.scopes.includes('write') && (!caller.cli || caller.cli.role === 'viewer'))
      return 'none';
    if (caller.actor.type === 'user' || caller.trusted || caller.cli?.windowId) return 'all';
    const connection = trustConnection(caller);
    if (!connection) return 'none';
    return (await readTrust(tx, connection)) ? 'all' : 'drafts';
  }

  private async address(tx: Tx, workspaceId: string, path: string): Promise<string | null> {
    const { web } = this.options;
    if (!web) return null;
    if (!web.slugs) return new URL(`/app/${path}`, web.origin).href;
    const [workspace] = await tx<{ slug: string }[]>`select slug from workspaces
      where id=${workspaceId}`;
    return workspace ? new URL(`/app/w/${workspace.slug}/${path}`, web.origin).href : null;
  }

  /** The page of an agent, or of one of its assignments, for a person to open. */
  private link(tx: Tx, workspaceId: string, agentId: string, assignmentId?: string) {
    return this.address(
      tx,
      workspaceId,
      `agents/${agentId}${assignmentId ? `?assignment=${assignmentId}` : ''}`,
    );
  }

  private async row(tx: Tx, caller: Caller, id: string, lock = false) {
    const { workspaceId } = caller;
    const [row] = await tx<AgentRow[]>`${agentRows(tx)}
      where p.workspace_id=${workspaceId} and p.id=${uuid.parse(id)}
      ${lock ? tx`for update of p` : tx``}`;
    if (!row) throw notFound('agent');
    return row;
  }

  private summary(row: CountedAgentRow): AgentSummary {
    return {
      id: row.id,
      name: row.name ?? '',
      description: row.description,
      state: stateOf(row.status),
      pausedReason: row.paused_reason,
      versionId: row.active_version_id,
      versionNumber: row.number,
      live: { work: row.counts.work, routines: row.counts.routines },
      questionsForYou: row.counts.questions,
      unknownResults: row.counts.unknown,
      failing: row.counts.failing,
      blockedTriggers: row.counts.blocked,
      pendingCheck: pendingCheck(row.pending_id, row.pending_validation),
      recordAction: row.definition?.recordAction ?? null,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private async actionsOn(tx: Tx, caller: Caller, row: AgentRow): Promise<AgentDetail['actions']> {
    const reach = await this.reach(tx, caller);
    if (row.status === 'archived' || reach === 'none') return [];
    const tests = row.active_version_id ? (['test'] as const) : [];
    if (reach === 'drafts') {
      const me = reads(caller);
      if (row.status !== 'draft' || !me) return [];
      return [
        ...(row.member_id === me ? (['save_version'] as const) : []),
        ...(row.active_member_id === me ? tests : []),
      ];
    }
    const checking = checkingFirst(row);
    return [
      ...(row.status === 'active'
        ? (['pause'] as const)
        : row.active_version_id && !checking
          ? (['turn_on'] as const)
          : []),
      'archive',
      'save_version',
      ...(row.status === 'draft' ? [] : (['start_assignment'] as const)),
      ...tests,
    ];
  }

  private async detail(tx: Tx, caller: Caller, id: string): Promise<AgentDetail> {
    const { workspaceId } = caller;
    const [row] = await tx<CountedAgentRow[]>`${countedRows(tx, reads(caller))}
      where p.workspace_id=${workspaceId} and p.id=${uuid.parse(id)} `;
    if (!row) throw notFound('agent');
    const email = row.definition?.channels.email;
    const named = row.definition
      ? await definitionMailbox(tx, workspaceId, this.mailboxes, row.definition)
      : undefined;
    return {
      ...this.summary(row),
      url: await this.link(tx, workspaceId, row.id),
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
      actions: await this.actionsOn(tx, caller, row),
    };
  }

  async list(
    caller: Caller,
    input: PageInput & AgentFilter = {},
  ): Promise<AgentPage<AgentSummary>> {
    this.reader(caller);
    const { cursor, limit, objectType } = pageInput.extend(agentFilterSchema.shape).parse(input);
    return this.tx(caller, async (tx) => {
      const type =
        objectType && !isUuid(objectType)
          ? requireObject(await getSchema(tx, caller.workspaceId), objectType).id
          : objectType?.toLowerCase();
      const rows = await tx<
        (CountedAgentRow & { stamp: string })[]
      >`${countedRows(tx, reads(caller))}
        where p.workspace_id=${caller.workspaceId}
          ${
            type
              ? tx`and p.status='active' and a.definition->'recordAction'->>'objectTypeId'=${type}`
              : tx``
          }
          and ${after(tx, tx`p.created_at`, tx`p.id`, cursor, true)}
        order by p.created_at desc,p.id desc limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      return { items: items.map((row) => this.summary(row)), nextCursor };
    });
  }

  async get(caller: Caller, id: string): Promise<AgentDetail> {
    this.reader(caller);
    return this.tx(caller, async (tx) => this.detail(tx, caller, id));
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
      const agent = await this.row(tx, caller, id);
      return triggerActivity(tx, caller.workspaceId, agent.id, cursor, limit);
    });
  }

  /** What a definition can name: record types, extension tools, and the types its code is checked against. */
  async capabilities(caller: Caller): Promise<AgentCapabilities> {
    this.reader(caller);
    const ws = caller.workspaceId;
    // An app, a key or the CLI lists the accounts of the person it works for.
    const member = reads(caller);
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
    const answers = await tx<{ number_id: string; agentId: string; name: string }[]>`
      select t.source_spec->>'numberId' as number_id, a.id as "agentId", v.name
      from agent_triggers t
      join agents a on a.workspace_id=t.workspace_id and a.id=t.agent_id
      join agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
      where t.workspace_id=${workspaceId} and t.source_kind='phone' and t.status='enabled'
        and a.status in ('active','paused') order by t.enabled_at,t.id`;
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
      numbers: numbers.map((number) => {
        const answer = answers.find((entry) => entry.number_id === number.id);
        return {
          ...number,
          answeredBy: answer ? { agentId: answer.agentId, name: answer.name } : null,
        };
      }),
      templates: await templatesOf(tx, workspaceId),
      missing,
    };
  }

  /** The agent as create and save return it, with what its builder should review. */
  private async detailToReview(
    tx: Tx,
    caller: Caller,
    id: string,
    definition: AgentDefinition,
  ): Promise<AgentDetail> {
    const extensions = definition.code
      ? await this.options.extensions?.listed(tx, caller.workspaceId, definition)
      : [];
    const sends = (extensions ?? []).filter(
      ({ codeOnly, tool }) => !codeOnly && tool.effect === 'send',
    );
    return {
      ...(await this.detail(tx, caller, id)),
      warnings: builderWarnings(
        definition,
        sends.map(({ name }) => name),
      ),
    };
  }

  private async checking(workspaceId: string, version: { id: string; live: boolean }) {
    if (!version.live) await this.options.wakeCheck?.(workspaceId, version.id);
  }

  /** A new agent is a draft until it is first turned on. */
  async create(caller: Caller, raw: CreateAgentInput): Promise<AgentDetail> {
    const input = createAgentSchema.parse(raw);
    this.requireExecution(!!input.definition.code);
    const { agent, version } = await this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'create an agent', { drafts: true });
      // Its version may go live in this transaction, which nothing may read half done.
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const [plan] = await tx<{ id: string }[]>`insert into agents(workspace_id,created_by)
        values(${caller.workspaceId},${tx.json(jsonValue(caller.actor))}) returning id`;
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
      const agent = await this.detailToReview(tx, caller, plan.id, input.definition);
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
    this.requireExecution(!!input.definition.code);
    const result = await this.tx(caller, async (tx): Promise<AgentVersionSaved> => {
      const what = 'change an agent';
      const member = await this.member(tx, caller, what, { drafts: true });
      await lockJobConfiguration(tx, caller.workspaceId, true);
      await lockPlanRouting(tx, caller.workspaceId, uuid.parse(id));
      const before = await this.row(tx, caller, id, true);
      if (before.status === 'archived') throw archived();
      // Under the lock, so a draft that is turned on meanwhile is not changed.
      if (!member.trusted && (before.status !== 'draft' || before.member_id !== member.userId))
        throw await this.needsTrust(tx, caller, what);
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
        agent: await this.detailToReview(tx, caller, id, input.definition),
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
      const before = await this.row(tx, caller, id, true);
      if (before.status === 'archived') throw archived();
      const version = await restoreVersion(
        tx,
        this.ports,
        { workspaceId: caller.workspaceId, userId: member.userId },
        before.id,
        uuid.parse(versionId),
      );
      if (!version) throw notFound('agent version');
      const agent = await this.detail(tx, caller, id);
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
      const agent = await this.row(tx, caller, id);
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
      >`select id,number,name,description,definition,validation,created_at from agent_versions
        where workspace_id=${ws} and agent_id=${agent.id} and id=${uuid.parse(versionId)}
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
          tools: manifest.tools.map(({ name, description }) => ({ name, description })),
          routines: manifest.routines,
          context: manifest.context,
        },
        active: agent.active_version_id === version.id,
        createdAt: version.created_at.toISOString(),
      };
    });
  }

  /** Every version of an agent, newest first. */
  async versions(
    caller: Caller,
    id: string,
    input: PageInput = {},
  ): Promise<AgentPage<AgentVersionSummary>> {
    this.reader(caller);
    const { cursor, limit } = pageInput.parse(input);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const agent = await this.row(tx, caller, id);
      const rows = await tx<
        {
          id: string;
          number: number;
          name: string;
          description: string | null;
          validation: unknown;
          created_at: Date;
          created_by: AgentVersionSummary['createdBy'];
          stamp: string;
        }[]
      >`select id,number,name,description,validation,created_at,created_by,created_at::text as stamp
        from agent_versions where workspace_id=${ws} and agent_id=${agent.id}
          and definition is not null and ${after(tx, tx`created_at`, tx`id`, cursor, true)}
        order by created_at desc,id desc limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      return {
        items: items.map((version) => ({
          id: version.id,
          number: version.number,
          name: version.name,
          description: version.description,
          check: checkState(version.validation).check,
          active: version.id === agent.active_version_id,
          pending: version.id === agent.pending_id,
          createdAt: version.created_at.toISOString(),
          createdBy: version.created_by,
        })),
        nextCursor,
      };
    });
  }

  /** Turns an agent on, pauses it or archives it. Archiving stops its assignments for good. */
  async setState(caller: Caller, id: string, raw: { state: string }): Promise<AgentDetail> {
    const { state } = agentStateSchema.parse(raw);
    if (state === 'on') this.requireExecution();
    const ws = caller.workspaceId;
    const agent = await this.tx(caller, async (tx) => {
      await this.member(tx, caller, 'turn an agent on or off', { agentId: id });
      await lockJobConfiguration(tx, ws, true);
      await lockPlanRouting(tx, ws, uuid.parse(id));
      const row = await this.row(tx, caller, id, true);
      if (row.status === 'archived') {
        if (state !== 'archived') throw archived();
      } else if (state === 'archived') {
        const live = await tx<JobView[]>`select * from assignments where workspace_id=${ws}
          and agent_id=${row.id} and state in ('running','waiting','needs_you') order by id for update`;
        for (const job of live) await closeJob(tx, job, 'stopped', 'agent_archived');
        await clearPending(tx, ws, row.id);
        await stopTriggers(tx, ws, row.id);
        await tx`update agents set status='archived',paused_reason=null,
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
      } else if (!row.active_version_id || checkingFirst(row)) {
        throw unchecked(row);
      } else if (row.status === 'draft') {
        if (row.definition) await this.checkFits(tx, ws, row.definition);
        await tx`update agents set status='active',updated_at=clock_timestamp()
          where workspace_id=${ws} and id=${row.id}`;
        // Its triggers start from now: nothing from before starts work.
        if (row.definition) await syncTriggers(tx, ws, row.id, row.definition, caller.actor);
      } else {
        if (row.definition) await this.checkFits(tx, ws, row.definition);
        await setPlanPause(tx, ws, row, 'active');
        // What arrived while it was paused is due now.
        wakeAgents(ws);
      }
      return this.detail(tx, caller, id);
    });
    if (agent.state === 'archived') await this.options.hangUp?.(ws, { planId: agent.id });
    return agent;
  }

  private async checkFits(tx: Tx, workspaceId: string, definition: AgentDefinition) {
    checkReferences(tx, workspaceId, await getSchema(tx, workspaceId), definition);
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
    this.requireExecution();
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
      const agent = await this.row(tx, caller, agentId);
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
        return {
          assignment: await this.assignmentSummary(tx, caller, prior.jobId),
          created: false,
        };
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
        return {
          assignment: await this.assignmentSummary(tx, caller, existing.id),
          created: false,
        };
      }
      const version = await versionById(tx, ws, agent.active_version_id);
      if (!version) throw new Error('missing active agent version');
      const job = await createJob(tx, ws, {
        planId: agent.id,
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
      return { assignment: await this.assignmentSummary(tx, caller, job.id), created: true };
    });
  }

  /**
   * Runs one version once on a sample and holds everything it would do
   * (agents-rebuild-step-4 §5). The same `idempotencyKey` returns what it
   * returned the first time, also after a newer version.
   */
  async test(caller: Caller, agentId: string, raw: TestAgentInput): Promise<AgentTestReceipt> {
    const input = testAgentSchema.parse(raw);
    this.requireExecution();
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx): Promise<AgentTestReceipt> => {
      const what = 'test an agent';
      const member = await this.member(tx, caller, what, { drafts: true });
      await lockJobConfiguration(tx, ws);
      const found = !input.about || (await lockAbout(tx, ws, input.about));
      await lockPlanRouting(tx, ws, uuid.parse(agentId));
      const agent = await this.row(tx, caller, agentId);
      const key = {
        planId: agent.id,
        sourceKind: 'test',
        sourceScope: member.userId,
        sourceId: input.idempotencyKey,
      };
      const { idempotencyKey: _key, ...request } = input;
      const hash = requestHash(request);
      const prior = await findReceipt(tx, ws, key, hash);
      if (prior?.jobId)
        return {
          result: 'started',
          review: TEST_REVIEW,
          assignmentId: prior.jobId,
          url: await this.link(tx, ws, agent.id, prior.jobId),
          created: false,
        };
      if (prior) {
        const [{ code } = { code: '' }] = await tx<{ code: string }[]>`
          select ignored_reason as code from assignment_delivery_receipts where id=${prior.id}`;
        return { result: 'not_matched', reason: notMatched(code) };
      }
      if (agent.status === 'archived') throw archived();
      const version = await versionById(tx, ws, input.versionId);
      if (agent.pending_id === input.versionId) throw unchecked(agent);
      if (!version || version.id !== agent.active_version_id)
        throw refuse(
          409,
          'version_changed',
          agent.active_version_id
            ? 'Read get_agent and retry with the active versionId and a fresh idempotencyKey.'
            : 'This is not a version that could run.',
          { versionId: agent.active_version_id, pendingVersionId: agent.pending_id },
        );
      // The member of the version tested, which a restore may have changed.
      if (!member.trusted && (agent.status !== 'draft' || version.member_user_id !== member.userId))
        throw await this.needsTrust(tx, caller, what);
      if (!found) throw refuse(422, 'invalid_input', 'There is no record with the ID in about.');
      const start = await sampleStart(
        {
          tx,
          workspaceId: ws,
          definition: agentDefinitionSchema.parse(version.definition),
          mailboxes: this.mailboxes,
          by: who(caller, member),
          now: await jobClock(tx),
        },
        input,
      );
      if ('code' in start) {
        await saveReceipt(tx, ws, key, hash, 'ignored', null, null, start.code);
        return { result: 'not_matched', reason: start };
      }
      const job = await createAssignment(tx, ws, {
        planId: agent.id,
        version,
        goal: start.goal,
        instructions: start.instructions,
        focusRecordId: start.record,
        keyMode: 'occurrence',
        member: { principalUserId: member.userId, questionRecipientUserId: member.userId },
        startedBy: caller.actor,
        test: start.test,
      });
      const [first, ...more] = start.events;
      if (!first) throw new Error('a test needs an event');
      const accepted = await saveReceipt(tx, ws, key, hash, 'started', job.id);
      await appendJobInbox(tx, ws, job, accepted, first.kind, first.payload);
      for (const [index, event] of more.entries()) {
        const id = { ...key, sourceScope: job.id, sourceId: String(index) };
        await appendJobInbox(
          tx,
          ws,
          job,
          await saveReceipt(tx, ws, id, requestHash(event), 'delivered', job.id),
          event.kind,
          event.payload,
        );
      }
      return {
        result: 'started',
        review: TEST_REVIEW,
        assignmentId: job.id,
        url: await this.link(tx, ws, agent.id, job.id),
        created: true,
      };
    });
  }

  /** A message to the agent starts an assignment with the message as its goal. */
  messageAgent(caller: Caller, agentId: string, raw: AgentMessageInput) {
    const { text, idempotencyKey } = agentMessageSchema.parse(raw);
    return this.start(caller, agentId, { goal: text, idempotencyKey });
  }

  private async assignment(tx: Tx, workspaceId: string, id: string, lock = false) {
    const [found] = await tx<JobView[]>`select * from assignments
      where workspace_id=${workspaceId} and id=${uuid.parse(id)} `;
    if (!found) throw notFound('assignment');
    if (!lock) return found;
    await lockPlanRouting(tx, workspaceId, found.agent_id);
    const job = await lockJob(tx, workspaceId, id);
    if (!job) throw notFound('assignment');
    return job;
  }

  /** A member's word to a live assignment. It wakes the assignment as a `note` event. */
  async messageAssignment(caller: Caller, id: string, raw: AgentMessageInput) {
    const { text, idempotencyKey } = agentMessageSchema.parse(raw);
    this.requireExecution();
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'message an assignment');
      await lockJobConfiguration(tx, ws);
      const job = await this.assignment(tx, ws, id);
      if (job.test)
        throw refuse(
          409,
          'assignment_is_test',
          'This is a test, which has one run and takes no messages. Test the agent again with another sample.',
        );
      const receipt = await routeJobDelivery(tx, ws, {
        planId: job.agent_id,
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
      return { delivered: true, assignment: await this.assignmentSummary(tx, caller, job.id) };
    });
  }

  async answer(caller: Caller, id: string, questionId: string, raw: AnswerQuestionInput) {
    const answer = answerQuestionSchema.parse(raw);
    this.requireExecution();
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
      >`select id,options,closed_at,recipient_user_id from assignment_questions
        where workspace_id=${ws} and assignment_id=${job.id} and id=${uuid.parse(questionId)} for update`;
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
        planId: job.agent_id,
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
      await tx`update assignment_questions set answer=${tx.json(jsonValue(answer))},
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
      const [action] = await tx<
        JobAction[]
      >`select * from assignment_actions where workspace_id=${ws}
        and assignment_id=${job.id} and id=${uuid.parse(actionId)} for update`;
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
        const dropped = await dropFunctionCall(tx, ws, job.agent_id, action);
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
      // A member has taken over. Keep the ending and its reason in history.
      if (
        job.state === 'expired' &&
        ['model_budget', 'invalid_stop_rule'].includes(job.state_reason ?? '')
      ) {
        await tx`update assignments set takeover_needed_at=null where workspace_id=${ws} and id=${job.id}`;
      } else if (job.state !== 'stopped') {
        if (!isLiveJob(job.state)) throw ended();
        await closeJob(tx, job, 'stopped', 'person_stopped');
      }
      return this.assignmentSummary(tx, caller, job.id);
    });
    await this.options.hangUp?.(ws, { jobId: stopped.id });
    return stopped;
  }

  private async assignmentSummary(tx: Tx, caller: Caller, id: string) {
    const row = await assignmentRow(tx, caller.workspaceId, id);
    if (!row) throw notFound('assignment');
    return assignmentSummary(row, reads(caller));
  }

  async updates(
    caller: Caller,
    input: PageInput & { agent?: string } = {},
  ): Promise<AgentPage<AgentUpdate>> {
    this.reader(caller);
    const { agent, cursor, limit } = pageInput.extend(agentUpdateFilterSchema.shape).parse(input);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      if (agent) await this.row(tx, caller, agent);
      // The settled call itself is the post. Replaying a decision reuses the same action.
      const rows = await tx<
        (AgentUpdate & { stamp: string })[]
      >`select a.id,j.agent_id as "agentId",
          v.name as "agentName",j.id as "assignmentId",a.request->'input'->>'text' as text,
          a.finished_at::text as stamp
        from assignment_actions a join assignments j on j.workspace_id=a.workspace_id and j.id=a.assignment_id
        join agent_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
        where a.workspace_id=${ws}  and j.test is null
          and a.kind='agent_tool' and a.operation='post_update' and a.status='done' and not a.held and a.finished_at is not null
          ${agent ? tx`and j.agent_id=${agent}` : tx``}
          and ${after(tx, tx`a.finished_at`, tx`a.id`, cursor, true)}
        -- The order of assignment_actions_updates_idx, or the index cannot serve it.
        order by a.finished_at desc nulls last,a.id desc nulls last limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      return {
        items: items.map(({ stamp, ...item }) => ({
          ...item,
          text: withoutPageAddresses(item.text),
          postedAt: new Date(stamp).toISOString(),
        })),
        nextCursor,
      };
    });
  }

  /**
   * Assignments, newest first: of one agent, about one record, or those that
   * ask the caller something. Tests are left out.
   */
  async listAssignments(
    caller: Caller,
    input: AssignmentFilter & PageInput,
  ): Promise<AgentPage<AssignmentSummary>> {
    this.reader(caller);
    const filter = pageInput.extend(assignmentFilterSchema.shape).parse(input);
    if (!filter.agent && !filter.about && filter.attention !== 'mine')
      throw refuse(
        422,
        'invalid_input',
        'Say which assignments: give agent, about, or attention "mine".',
      );
    return this.tx(caller, async (tx) => {
      if (filter.agent) await this.row(tx, caller, filter.agent);
      return assignmentPage(tx, caller.workspaceId, reads(caller), filter);
    });
  }

  /** An assignment with its notes and open items, enough to answer or settle without another read. */
  async getAssignment(caller: Caller, id: string): Promise<AssignmentDetail> {
    this.reader(caller);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      const row = await assignmentRow(tx, ws, uuid.parse(id));
      if (!row) throw notFound('assignment');
      const [version] = await tx<{ definition: AgentDefinition | null; runs: number }[]>`
        select definition, ${runsUsed(tx, row.id)} as runs from agent_versions where workspace_id=${ws} and id=${row.version_id}`;
      const limits = agentDefinitionSchema.shape.limits.parse(version?.definition?.limits);
      const wakeups = await pendingWakeups(tx, ws, row.id);
      const watches = await tx<
        { id: string; record_id: string; label: string | null; reason: string }[]
      >`select w.id,w.record_id,r.label,w.reason from assignment_watches w
          left join records r on r.workspace_id=w.workspace_id and r.id=w.record_id
        where w.workspace_id=${ws} and w.assignment_id=${row.id} and w.cancelled_at is null
          and w.fired_at is null order by w.created_at,w.id`;
      const questions = openQuestion(row, reads(caller));
      const unknown = await unknownItems(tx, ws, row.id);
      const live = isLiveJob(row.state);
      const acts = (await this.reach(tx, caller)) === 'all';
      return {
        ...assignmentSummary(row, reads(caller)),
        url: await this.link(tx, ws, row.agent_id, row.id),
        test: await testResult(tx, ws, row),
        instructions: row.instructions,
        notes: String((row.notes as { text?: unknown }).text ?? ''),
        limits: {
          ...limits,
          runsUsed: version?.runs ?? 0,
          sendsUsed: row.send_count,
          modelUsdUsed: await modelSpend(tx, ws, row.id),
        },
        openItems: {
          questions,
          wakeups: wakeups.map((w) => ({ id: w.id, at: w.at.toISOString(), reason: w.reason })),
          watches: watches.map((w) => ({
            id: w.id,
            record: { id: w.record_id, label: w.label },
            reason: w.reason,
          })),
          unknownActions: unknown,
        },
        messages: await memberMessages(tx, ws, row.id),
        answers: await closedQuestions(tx, ws, row.id),
        addresses: live ? await addressViews(tx, ws, row.id) : [],
        conversationSummary: row.conversation_summary?.text ?? null,
        callBrief: row.call_brief,
        liveCall: (await liveCall(tx, ws, row.id)) ?? null,
        actions: acts
          ? [
              ...(live && !row.test ? (['message'] as const) : []),
              ...(live || row.takeover_needed_at ? (['stop'] as const) : []),
              ...(live && questions.some(({ yours }) => yours) ? (['answer'] as const) : []),
              ...(unknown.length ? (['resolve_action'] as const) : []),
            ]
          : [],
      };
    });
  }

  /** What was said to people and by them on every channel, the latest conversation first. */
  async conversations(
    caller: Caller,
    id: string,
    input: AgentConversationFilter & PageInput = {},
  ): Promise<AgentPage<AgentConversation>> {
    this.reader(caller);
    const { cursor, limit, ...filter } = pageInput
      .extend(agentConversationFilterSchema.shape)
      .parse(input);
    return this.tx(caller, async (tx) => {
      const agent = await this.row(tx, caller, id);
      return listConversations(
        tx,
        { workspaceId: caller.workspaceId, agentId: agent.id, ...filter },
        { cursor, limit },
      );
    });
  }

  /** One conversation, its latest messages first. The next page has those before. */
  async conversation(
    caller: Caller,
    id: string,
    key: string,
    input: PageInput = {},
  ): Promise<AgentConversationDetail> {
    this.reader(caller);
    const paging = pageInput.parse(input);
    return this.tx(caller, async (tx) => {
      const agent = await this.row(tx, caller, id);
      return readConversation(
        tx,
        { workspaceId: caller.workspaceId, agentId: agent.id },
        key,
        paging,
      );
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
          version_number: number | null;
          routine: string | null;
          failure_code: string | null;
          model_answers: number;
          model_usd: string;
          stamp: string;
        }[]
      >`select r.id,r.kind,r.number,r.state,r.attempt,r.claimed_at,r.finished_at,r.reported_ending,
          r.log_line,r.failure_code,r.model_answers,r.model_usd::text,r.claimed_at::text as stamp,
          v.number as version_number,
          (select coalesce(i.payload->'routine'->>'name',i.payload->>'routine') from assignment_inbox i
            where i.workspace_id=r.workspace_id and i.run_id=r.id and i.payload ? 'routine'
            order by i.seq limit 1) as routine
        from assignment_runs r left join agent_versions v on v.workspace_id=r.workspace_id
          and v.id=r.version_id
        where r.workspace_id=${ws} and r.assignment_id=${job.id}
          and ${after(tx, tx`r.claimed_at`, tx`r.id`, cursor, true)}
        order by r.claimed_at desc,r.id desc limit ${limit + 1}`;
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
          versionNumber: run.version_number,
          routine: run.routine,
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
      >`select a.*,a.created_at::text as stamp from assignment_actions a
        where a.workspace_id=${ws} and a.assignment_id=${job.id}
          and ${after(tx, tx`a.created_at`, tx`a.id`, cursor, true)}
        order by a.created_at desc,a.id desc limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      const calls = await callsOf(
        tx,
        ws,
        job.id,
        items.filter(({ kind }) => kind === 'call').map((a) => a.id),
      );
      const labels = await targetLabels(tx, ws, items);
      const names = await savedNames(tx, ws, items);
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
          held: a.held,
          target: actionTarget(a, labels),
          input: withoutPageKeys((a.request as { input?: unknown } | null)?.input),
          names: names(a),
          resolved: withoutPageKeys(a.resolved_input),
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
    const until =
      channel === 'whatsapp' ? await openWindow(tx, workspaceId, number, person, jobId) : null;
    views.push({
      channel,
      number,
      person,
      freeTextUntil: until?.toISOString() ?? null,
    });
  }
  return views;
}

/** A draft whose newest version waits for its check: turned on now, an older one would run. */
const checkingFirst = (row: AgentRow) =>
  row.status === 'draft' && pendingCheck(row.pending_id, row.pending_validation) === 'checking';

const unchecked = (row: AgentRow) => {
  const { check, problems } = checkState(row.pending_validation);
  const now = { versionId: row.pending_id, activeVersionId: row.active_version_id };
  return check === 'checking'
    ? refuse(
        409,
        'version_checking',
        'Its code is still being checked. Read the agent again in a few seconds, then try again.',
        now,
      )
    : refuse(
        409,
        'version_check_failed',
        'Its code did not pass its check. Fix the problems and save a new version.',
        { ...now, check, problems },
      );
};

const archived = () =>
  refuse(409, 'agent_archived', 'This agent is archived. Create a new agent to go on.', {
    actions: [],
  });
