import type { JobPlanRules } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { jobClock } from './state.js';
import type { AgentRules, AssignmentLease, JobAuthority } from './types.js';

/** Five assignments that start to fail with no settled run between them pause the plan (assignments-upgrade §11.2). */
export const PLAN_FAILURE_PAUSE = 5;
const HOUR_MS = 3_600_000;

/** Kinds of delivery that a person or the outside world sends: they make a run prompted. */
const PROMPTING_KINDS = ['reply', 'event', 'answer', 'note', 'action_retry', 'message'] as const;

/**
 * Whether a delivery was sent by a person or from outside: a reply, an event,
 * an answer, a note, an authorized resend, or a start by a person (no
 * trigger, and no other job's code) or by an event. Such a delivery is claimed first, and a run that
 * holds one is exempt from send spacing (§10.2, §11.4).
 */
export function promptingDelivery(kind: string, payload: Record<string, unknown>) {
  if ((PROMPTING_KINDS as readonly string[]).includes(kind)) return true;
  // A conversation is like the person writing. A call nobody answered is like a timer.
  if (kind === 'call') return payload.outcome === 'answered';
  if (kind !== 'start') return false;
  // An email's start names its event, and a chat's its channel.
  if (payload.eventId !== undefined || payload.channel !== undefined) return true;
  return payload.triggerId === undefined && payload.startedByJob === undefined;
}

/** Whether this run's batch holds a prompting delivery. */
export async function promptedRun(tx: Tx, lease: AssignmentLease) {
  const rows = await tx<{ kind: string; payload: Record<string, unknown> }[]>`
    select kind,payload from assignment_inbox where workspace_id=${lease.workspaceId}
      and assignment_id=${lease.jobId} and run_id=${lease.runId}`;
  return rows.some((row) => promptingDelivery(row.kind, row.payload));
}

/**
 * The plan's last send to one focus record, in any job: a pending or Unknown
 * send counts as sent, a failed or refused one does not. Neither does a call
 * nobody answered: the person received nothing. What a test held counts only for itself.
 */
async function lastPlanSend(
  tx: Tx,
  workspaceId: string,
  planId: string,
  focus: string,
  jobId: string | null,
) {
  const [row] = await tx<{ at: Date | null }[]>`
    select max(a.created_at) as at from assignment_actions a join assignments j
      on j.workspace_id=a.workspace_id and j.id=a.assignment_id
    where j.workspace_id=${workspaceId} and j.agent_id=${planId} and j.about_id=${focus}
      and (j.test is null or j.id=${jobId}) and a.effect_class='send' and a.status in ('pending','done','unknown')
      and not (a.kind='whatsapp' and coalesce(a.result->>'status','')='failed')
      and not exists(select 1 from customer_conversations c where c.workspace_id=a.workspace_id
        and c.assignment_action_id=a.id and c.outcome not in ('answered','abandoned'))`;
  return row?.at ?? null;
}

/** When the next unprompted send to the focus is allowed, or null when it is allowed now. */
export async function sendAllowedAt(
  tx: Tx,
  workspaceId: string,
  planId: string,
  focus: string | null,
  rules: JobPlanRules | null,
  now: Date,
  jobId: string | null = null,
) {
  if (!focus || !rules?.sendGapHours) return null;
  const last = await lastPlanSend(tx, workspaceId, planId, focus, jobId);
  if (!last) return null;
  const allowed = new Date(last.getTime() + rules.sendGapHours * HOUR_MS);
  return allowed > now ? allowed : null;
}

/** Serializes the gap check of every job of one plan that sends to one record. */
async function lockPlanFocus(tx: Tx, workspaceId: string, planId: string, focus: string) {
  await tx`select pg_advisory_xact_lock(21439,hashtext(${`${workspaceId}:${planId}:${focus}`}))`;
}

/**
 * Why a send must be refused before it is admitted, or null (§10.1, §10.2).
 * The caller holds the job lock.
 */
export async function sendRefusal(
  tx: Tx,
  lease: AssignmentLease,
  checks: AgentRules | undefined,
  { checkGap = true }: { checkGap?: boolean } = {},
): Promise<'stop_rule' | 'invalid_stop_rule' | Date | null> {
  const [job] = await tx<
    {
      agent_id: string;
      about_id: string | null;
      rules: JobPlanRules | null;
    }[]
  >`
    select j.agent_id,j.about_id,v.rules from assignments j join agent_versions v
      on v.workspace_id=j.workspace_id and v.id=j.version_id
    where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
  if (!job?.about_id || !job.rules) return null;
  if (await checks?.invalidStop(tx, lease.workspaceId, job.rules, job.about_id))
    return 'invalid_stop_rule';
  if (checks && (await checks.stopMatches(tx, lease.workspaceId, job.rules, job.about_id)))
    return 'stop_rule';
  if (!checkGap || !job.rules.sendGapHours) return null;
  await lockPlanFocus(tx, lease.workspaceId, job.agent_id, job.about_id);
  if (await promptedRun(tx, lease)) return null;
  const allowed = await sendAllowedAt(
    tx,
    lease.workspaceId,
    job.agent_id,
    job.about_id,
    job.rules,
    await jobClock(tx),
    lease.jobId,
  );
  return allowed;
}

export function agentAuthority(
  member: Pick<JobAuthority, 'principalUserId' | 'questionRecipientUserId'>,
): JobAuthority {
  return {
    basis: 'member',
    trigger: false,
    principalUserId: member.principalUserId,
    questionRecipientUserId: member.questionRecipientUserId,
    scopes: ['read', 'write'],
    records: [],
    model: false,
    tools: [],
    accounts: [],
  };
}
