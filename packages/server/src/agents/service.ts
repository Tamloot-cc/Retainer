import {
  type AgentDefinition,
  type AgentDetail,
  type AgentMessageInput,
  type AgentPage,
  type AgentState,
  type AgentSummary,
  type AgentVersionSaved,
  type AnswerQuestionInput,
  type AssignmentAction,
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
  type ResolveActionInput,
  resolveActionSchema,
  type SaveAgentVersionInput,
  type StartAssignmentInput,
  saveAgentVersionSchema,
  startAssignmentSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import { recheckCliDataWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { refuseReserved, settleUnknownAction } from '../job-runtime/actions.js';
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
import { closeJob, isLiveJob, lockJob } from '../job-runtime/state.js';
import type { JobAction, JobVersion, JobView } from '../job-runtime/types.js';
import { pendingWakeups } from '../job-runtime/wakeups.js';
import { actForPerson, trustRequired } from '../trust.js';
import { definitionMailbox, PLAN_ERA, versionColumns } from './definition.js';
import type { Mailboxes } from './mail.js';
import { toolOutput } from './tools.js';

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

/**
 * Agents and their assignments (agents-rebuild-step-1 §9). An agent is a plan
 * of kind `agent` and an assignment is one of its jobs, until step 5 renames
 * the tables. Nothing here asks for an approval.
 */
export class Agents {
  constructor(
    private readonly sql: Sql,
    private readonly mailboxes: Mailboxes,
    /** Called after a commit left an assignment due, so a hosted run starts at once. */
    private readonly wake: (workspaceId: string, assignmentId: string) => void = () => {},
  ) {}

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
    await recheckCliDataWrite(tx, caller.workspaceId, caller.cli);
    return { userId: acting.userId, name: live.user_name };
  }

  private async row(tx: Tx, workspaceId: string, id: string, lock = false) {
    const [row] = await tx<AgentRow[]>`select p.id,p.status,p.paused_reason,p.active_version_id,
        p.created_at,p.updated_at,v.name,v.description,v.number,v.definition
      from job_plans p left join job_plan_versions v
        on v.workspace_id=p.workspace_id and v.id=p.active_version_id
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
      const rows = await tx<(AgentRow & { stamp: string })[]>`select p.id,p.status,p.paused_reason,
          p.active_version_id,p.created_at,p.updated_at,v.name,v.description,v.number,v.definition,
          p.created_at::text as stamp
        from job_plans p left join job_plan_versions v
          on v.workspace_id=p.workspace_id and v.id=p.active_version_id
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

  private async insertVersion(
    tx: Tx,
    caller: Caller,
    member: Member,
    planId: string,
    input: { name: string; description: string | null; definition: AgentDefinition },
  ) {
    const ws = caller.workspaceId;
    const columns = await versionColumns(tx, ws, this.mailboxes, input.definition, member);
    // The core runs only an approved version. Saving is the approval: there is no step for it.
    const [version] = await tx<{ id: string }[]>`
      insert into job_plan_versions(workspace_id,plan_id,number,name,description,goal,
        completion_criteria,input_schema,definition,grant_ceiling,limits,rules,approved_at,
        approved_by,created_by)
      select ${ws},${planId},coalesce(max(number),0)+1,${input.name},${input.description},
        ${PLAN_ERA.goal},${PLAN_ERA.completionCriteria},${tx.json(PLAN_ERA.inputSchema)},
        ${tx.json(jsonValue(input.definition))},${tx.json(jsonValue(columns.grant))},
        ${tx.json(jsonValue(columns.limits))},
        ${columns.rules ? tx.json(jsonValue(columns.rules)) : null},clock_timestamp(),
        ${tx.json(jsonValue(caller.actor))},${tx.json(jsonValue(caller.actor))}
      from job_plan_versions where workspace_id=${ws} and plan_id=${planId} returning id`;
    if (!version) throw new Error('agent version insert returned no row');
    await tx`update job_plans set active_version_id=${version.id},updated_at=clock_timestamp()
      where workspace_id=${ws} and id=${planId}`;
    return version.id;
  }

  /** A new agent is a draft until it is first turned on. */
  async create(caller: Caller, raw: CreateAgentInput): Promise<AgentDetail> {
    const input = createAgentSchema.parse(raw);
    return this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'create an agent');
      await lockJobConfiguration(tx, caller.workspaceId);
      const [plan] = await tx<{ id: string }[]>`insert into job_plans(workspace_id,kind,created_by)
        values(${caller.workspaceId},'agent',${tx.json(jsonValue(caller.actor))}) returning id`;
      if (!plan) throw new Error('agent insert returned no row');
      await this.insertVersion(tx, caller, member, plan.id, {
        name: input.name,
        description: input.description ?? null,
        definition: input.definition,
      });
      return this.detail(tx, caller.workspaceId, await this.row(tx, caller.workspaceId, plan.id));
    });
  }

  /**
   * Saves a version and makes it the one that runs. A live assignment moves to
   * it at its next run. The undo names the version that ran before.
   */
  async saveVersion(
    caller: Caller,
    id: string,
    raw: SaveAgentVersionInput,
  ): Promise<AgentVersionSaved> {
    const input = saveAgentVersionSchema.parse(raw);
    return this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'change an agent');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      await lockPlanRouting(tx, caller.workspaceId, uuid.parse(id));
      const before = await this.row(tx, caller.workspaceId, id, true);
      if (before.status === 'archived') throw archived();
      await this.insertVersion(tx, caller, member, before.id, {
        name: input.name ?? before.name ?? '',
        description: input.description ?? before.description,
        definition: input.definition,
      });
      return {
        agent: await this.detail(
          tx,
          caller.workspaceId,
          await this.row(tx, caller.workspaceId, id),
        ),
        undo: before.active_version_id ? { versionId: before.active_version_id } : null,
      };
    });
  }

  /** The undo of a saved version: an earlier version runs again. */
  async restoreVersion(caller: Caller, id: string, versionId: string): Promise<AgentDetail> {
    return this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'change an agent');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      await lockPlanRouting(tx, caller.workspaceId, uuid.parse(id));
      const before = await this.row(tx, caller.workspaceId, id, true);
      if (before.status === 'archived') throw archived();
      // The same checks as saving it: only the member who connected a mailbox gives it to an agent.
      const [version] = await tx<{ definition: AgentDefinition | null }[]>`
        select definition from job_plan_versions where workspace_id=${caller.workspaceId}
          and plan_id=${before.id} and id=${uuid.parse(versionId)}`;
      if (!version?.definition) throw notFound('agent version');
      const columns = await versionColumns(
        tx,
        caller.workspaceId,
        this.mailboxes,
        version.definition,
        member,
      );
      // The mailbox may have been connected again since: the version gets today's grant.
      await tx`update job_plan_versions set grant_ceiling=${tx.json(jsonValue(columns.grant))}
        where workspace_id=${caller.workspaceId} and id=${uuid.parse(versionId)}`;
      const [restored] = await tx`update job_plans p set active_version_id=v.id,
          updated_at=clock_timestamp() from job_plan_versions v
        where p.workspace_id=${caller.workspaceId} and p.id=${before.id}
          and v.workspace_id=p.workspace_id and v.plan_id=p.id and v.id=${uuid.parse(versionId)}
        returning p.id`;
      if (!restored) throw notFound('agent version');
      return this.detail(tx, caller.workspaceId, await this.row(tx, caller.workspaceId, id));
    });
  }

  /** Turns an agent on, pauses it or archives it. Archiving stops its assignments for good. */
  async setState(caller: Caller, id: string, raw: { state: string }): Promise<AgentDetail> {
    const { state } = agentStateSchema.parse(raw);
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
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
      } else if (row.status === 'draft')
        await tx`update job_plans set status='active',updated_at=clock_timestamp()
          where workspace_id=${ws} and id=${row.id}`;
      else await setPlanPause(tx, ws, row, 'active');
      return this.detail(tx, ws, await this.row(tx, ws, id));
    });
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
    const receipt = await this.tx(caller, async (tx): Promise<AssignmentReceipt> => {
      const member = await this.member(tx, caller, 'start an assignment');
      await lockJobConfiguration(tx, ws);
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
      if (input.about) {
        const [record] = await tx`select 1 from records where workspace_id=${ws}
          and id=${input.about} and deleted_at is null`;
        if (!record) throw refuse(422, 'invalid_input', 'There is no record with the ID in about.');
      }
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
        authority: agentAuthority(
          { principalUserId: member.userId, questionRecipientUserId: member.userId },
          version,
        ),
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
    if (receipt.created) this.wake(ws, receipt.assignment.id);
    return receipt;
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
    const result = await this.tx(caller, async (tx) => {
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
    this.wake(ws, id);
    return result;
  }

  async answer(caller: Caller, id: string, questionId: string, raw: AnswerQuestionInput) {
    const answer = answerQuestionSchema.parse(raw);
    const ws = caller.workspaceId;
    const result = await this.tx(caller, async (tx) => {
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
    this.wake(ws, id);
    return result;
  }

  /**
   * Settles an action whose result is unknown: it arrived, or it did not. Or
   * drops a call that is stuck before it was sent, so the run stops waiting on it.
   */
  async resolveAction(caller: Caller, id: string, actionId: string, raw: ResolveActionInput) {
    const input = resolveActionSchema.parse(raw);
    const ws = caller.workspaceId;
    const result = await this.tx(caller, async (tx) => {
      const member = await this.member(tx, caller, 'settle an action');
      await lockJobConfiguration(tx, ws);
      const job = await this.assignment(tx, ws, id, true);
      const evidence = {
        by: who(caller, member),
        ...(input.note && { note: input.note }),
      };
      const [action] = await tx<JobAction[]>`select * from job_actions where workspace_id=${ws}
        and job_id=${job.id} and id=${uuid.parse(actionId)} for update`;
      if (!action) throw notFound('action');
      if (input.outcome === 'dropped') {
        if (action.status !== 'pending' || action.dispatch_state !== 'reserved')
          throw refuse(
            409,
            'action_not_droppable',
            'Only a call that was never sent can be dropped. Settle a sent one as done or not_done.',
          );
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
      return { actionId: settled.id, status: settled.status };
    });
    this.wake(ws, id);
    return result;
  }

  /** Ends the assignment at once. A run in progress loses its lease and dispatches nothing more. */
  async stop(caller: Caller, id: string): Promise<AssignmentSummary> {
    const ws = caller.workspaceId;
    return this.tx(caller, async (tx) => {
      await this.member(tx, caller, 'stop an assignment');
      await lockJobConfiguration(tx, ws);
      const job = await this.assignment(tx, ws, id, true);
      if (job.state !== 'stopped') {
        if (!isLiveJob(job.state)) throw ended();
        await closeJob(tx, job, 'stopped', 'person_stopped');
      }
      return this.assignmentSummary(tx, ws, job.id);
    });
  }

  private summaries(tx: Tx, workspaceId: string, where: ReturnType<Tx>, limit: number) {
    return tx<SummaryRow[]>`select j.id,j.plan_id,v.name as agent_name,j.input->>'goal' as goal,
        j.input->>'instructions' as instructions,j.focus_record_id,r.label as about_label,j.state,
        j.state_reason,j.outcome,j.started_by,j.started_at,j.ended_at,j.expires_at,j.timer_at,
        j.notes,j.send_count,j.runs_started,j.version_id,j.started_at::text as stamp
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
      const [version] = await tx<{ definition: AgentDefinition | null }[]>`
        select definition from job_plan_versions where workspace_id=${ws} and id=${row.version_id}`;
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
          runsUsed: row.runs_started,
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
      >`select id,number,state,attempt,claimed_at,finished_at,reported_ending,log_line,failure_code,
          model_answers,model_usd::text,claimed_at::text as stamp
        from job_runs where workspace_id=${ws} and job_id=${job.id}
          and ${after(tx, tx`claimed_at`, tx`id`, cursor, true)}
        order by claimed_at desc,id desc limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      return {
        items: items.map((run) => ({
          id: run.id,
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
      return {
        items: items.map((a) => ({
          id: a.id,
          runId: a.first_run_id,
          tool: a.tool ?? a.operation,
          effect: a.effect_class,
          status: a.status,
          error: a.error_code,
          input: (a.request as { input?: unknown } | null)?.input ?? null,
          result: a.status === 'pending' ? null : toolOutput(a),
          createdAt: a.created_at.toISOString(),
          finishedAt: a.finished_at?.toISOString() ?? null,
        })),
        nextCursor,
      };
    });
  }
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
  send_count: number;
  runs_started: number;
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
