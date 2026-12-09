import { jobAgentRequestSchema, parseJobAgentAnswer } from '@retainer/shared';
import { z } from 'zod';
import type { AgentTaskParent } from '../caller.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { readAction, resolveJobAction } from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import { lockJob } from '../job-runtime/state.js';
import type { JobLease } from '../job-runtime/types.js';

export type JobAgentParent = Extract<AgentTaskParent, { kind: 'job' }>;

/** Strip agent-specific bindings before issuing or comparing a job lease. */
export const jobAgentLease = ({ workspaceId, jobId, runId, fence }: JobAgentParent): JobLease => ({
  workspaceId,
  jobId,
  runId,
  fence,
});

export async function readJobAgentParent(tx: Tx | Sql, sessionId: string) {
  const [parent] = await tx<
    {
      workspaceId: string;
      jobId: string;
      runId: string;
      actionId: string;
      fence: string;
      dispatchNonce: string;
    }[]
  >`select t.workspace_id as "workspaceId",a.job_id as "jobId",t.job_run_id as "runId",
      t.job_action_id as "actionId",t.job_fence::text as fence,t.job_dispatch_nonce as "dispatchNonce"
    from agent_tasks t join job_actions a on a.workspace_id=t.workspace_id and a.id=t.job_action_id
    where t.session_id=${sessionId} and t.caller_kind='job'`;
  return parent ? ({ ...parent, kind: 'job', mode: 'run' } satisfies JobAgentParent) : undefined;
}

export async function jobAgentParentForSession(tx: Tx, sessionId: string) {
  const [task] =
    await tx`select 1 from agent_tasks where session_id=${sessionId} and caller_kind='job'`;
  return task ? readJobAgentParent(tx, sessionId) : undefined;
}

export function jobAgentFenced(error: unknown) {
  return (
    error instanceof AppError &&
    ['turn_cancelled', 'stale_lease', 'job_authority_lost'].includes(error.code)
  );
}

/** Lock the parent before the agent's session and turn, including on close after Stop. */
export async function lockJobAgentParent(tx: Tx, parent: JobAgentParent) {
  const lease = jobAgentLease(parent);
  await lockJobAdmission(tx, lease);
  await lockJob(tx, lease.workspaceId, lease.jobId);
}

export async function admitJobAgentParent(tx: Tx, parent: JobAgentParent) {
  const lease = jobAgentLease(parent);
  const grant = await admitJob(tx, lease);
  const action = await readAction(tx, lease.workspaceId, lease.jobId, parent.actionId);
  if (
    !grant.authority.model ||
    action.kind !== 'agent_call' ||
    action.operation !== 'agent.turn' ||
    action.status !== 'pending' ||
    action.dispatch_state !== 'submitted' ||
    action.dispatch_run_id !== lease.runId ||
    action.dispatch_fence !== lease.fence ||
    action.dispatch_nonce !== parent.dispatchNonce
  )
    throw new AppError(409, 'turn_cancelled', 'this agent call has ended or was replaced');
  return { grant, action };
}

export async function completeJobAgentAction(
  tx: Tx,
  parent: JobAgentParent,
  completion: { status: 'completed'; answer: unknown } | { status: 'failed'; code: string },
) {
  try {
    const { action } = await admitJobAgentParent(tx, parent);
    const parsed = jobAgentRequestSchema.safeParse(action.resolved_input);
    const answer = (() => {
      if (completion.status !== 'completed' || !parsed.success) return undefined;
      try {
        return z.json().parse(parseJobAgentAnswer(completion.answer, parsed.data.output));
      } catch {
        return undefined;
      }
    })();
    await resolveJobAction(
      tx,
      parent.workspaceId,
      parent.actionId,
      parent.dispatchNonce,
      answer !== undefined
        ? { status: 'done', result: answer }
        : {
            status: 'failed',
            errorCode: completion.status === 'failed' ? completion.code : 'invalid_output',
          },
    );
    return true;
  } catch (error) {
    if (jobAgentFenced(error)) return false;
    throw error;
  }
}
