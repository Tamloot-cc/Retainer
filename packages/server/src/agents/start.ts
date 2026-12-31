import type { Actor, AssignmentStartInput } from '@retainer/shared';
import {
  appendJobInbox,
  createJob,
  findLiveRecordJob,
  findReceipt,
  MAX_CAUSE_DEPTH,
  saveReceipt,
} from '../assignment-runtime/delivery.js';
import { agentAuthority } from '../assignment-runtime/rules.js';
import type {
  AgentVersionRow,
  AssignmentLease,
  JobInput,
  JobTest,
  JobView,
  Json,
} from '../assignment-runtime/types.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';

/** A chain of agents' effects stops at this depth (agents-rebuild-step-2 §8.4). */

type Start = {
  planId: string;
  version: Pick<AgentVersionRow, 'id' | 'limits'>;
  goal: string;
  instructions?: string | undefined;
  focusRecordId: string | null;
  keyMode: 'record' | 'occurrence';
  /** More of the job's own input, such as the trigger that keeps it. */
  input?: Record<string, Json>;
  member: { principalUserId: string; questionRecipientUserId: string };
  startedBy: Actor;
  test?: JobTest;
};

/** Creates an assignment. The caller holds the agent's routing lock and appends the event. */
export const createAssignment = (tx: Tx, workspaceId: string, start: Start) =>
  createJob(tx, workspaceId, {
    planId: start.planId,
    versionId: start.version.id,
    keyMode: start.keyMode,
    focusRecordId: start.focusRecordId,
    input: {
      goal: start.goal,
      ...(start.instructions && { instructions: start.instructions }),
      ...start.input,
    } as JobInput,
    authority: agentAuthority(start.member),
    limits: start.version.limits,
    startedBy: start.startedBy,
    test: start.test,
  });

/**
 * Whether the record work is about to start on is there, locked until the work
 * exists: a deletion at the same time then finds the work and stops it. Taken
 * before the agent's routing lock.
 */
export async function lockAbout(tx: Tx, workspaceId: string, recordId: string) {
  const [record] = await tx`select 1 from records where workspace_id=${workspaceId}
    and id=${recordId} and deleted_at is null for share`;
  return !!record;
}

/** The live version of an agent that is on, or why nothing can be started on it. */
export async function activeVersion(tx: Tx, workspaceId: string, planId: string) {
  const [version] = await tx<(AgentVersionRow & { status: string })[]>`select v.*,p.status
    from agents p join agent_versions v on v.workspace_id=p.workspace_id
      and v.id=p.active_version_id
    where p.workspace_id=${workspaceId} and p.id=${planId}
      and p.status in ('active','paused')`;
  return version;
}

export async function versionById(tx: Tx, workspaceId: string, id: string | null) {
  const [version] = await tx<AgentVersionRow[]>`select * from agent_versions
    where workspace_id=${workspaceId} and id=${id}`;
  return version;
}

const invalid = (message: string) => new AppError(422, 'invalid_input', message);

/**
 * `ctx.assignment_start`: more work for the agent whose code asks, acting for
 * the same member. It runs in the transaction that saves the step's result,
 * which holds the agent's routing lock.
 */
export async function startFromStep(
  tx: Tx,
  lease: AssignmentLease,
  actionId: string,
  input: AssignmentStartInput,
) {
  const ws = lease.workspaceId;
  const [me] = await tx<(JobView & { cause: string[]; cause_depth: number; agent: string })[]>`
    select j.*,r.cause,r.cause_depth,v.name as agent from assignments j
      join assignment_runs r on r.workspace_id=j.workspace_id and r.id=${lease.runId}
      join agent_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    where j.workspace_id=${ws} and j.id=${lease.jobId}`;
  // What a test starts would run on its own version, which need not be live.
  const version =
    me &&
    (me.test ? await versionById(tx, ws, me.version_id) : await activeVersion(tx, ws, me.agent_id));
  if (!me || !version) throw new AppError(409, 'agent_not_on', 'This agent is not on.');
  const depth = me.cause_depth + 1;
  if (depth >= MAX_CAUSE_DEPTH)
    throw new AppError(
      409,
      'limit_reached',
      `This assignment is ${me.cause_depth} starts deep and the limit is ${MAX_CAUSE_DEPTH}. Do the work here.`,
      { limit: 'depth' },
    );
  const about = input.about ?? null;
  // Locked since before routing.
  if (about && !(await lockAbout(tx, ws, about)))
    throw invalid('There is no record with the ID in about.');
  const live = input.key ? await findLiveRecordJob(tx, ws, me.agent_id, about) : undefined;
  if (live?.id === me.id)
    throw invalid('This assignment is the live one for that record. Do the work here.');
  const { goal, instructions } = input;
  const job =
    live ??
    (await createAssignment(tx, ws, {
      planId: me.agent_id,
      version,
      goal,
      instructions,
      focusRecordId: about,
      keyMode: input.key ? 'record' : 'occurrence',
      member: me.authority,
      startedBy: { type: 'agent', id: me.id, name: me.agent },
    }));
  const key = {
    planId: me.agent_id,
    sourceKind: 'start',
    sourceScope: me.id,
    sourceId: actionId,
  };
  const hash = requestHash(input);
  // The step's own result is what a retry reads, so this is a guard and not an answer.
  if (await findReceipt(tx, ws, key, hash)) throw new Error('this step already started its work');
  const receipt = await saveReceipt(tx, ws, key, hash, live ? 'delivered' : 'started', job.id);
  await appendJobInbox(
    tx,
    ws,
    job,
    receipt,
    'start',
    jsonValue({
      goal,
      ...(instructions && { instructions }),
      by: { type: 'agent', id: me.id, name: me.agent },
      startedByJob: me.id,
    }) as JobInput,
    [...new Set([...me.cause, me.agent_id])].sort(),
    depth,
  );
  return { assignmentId: job.id, started: !live };
}
