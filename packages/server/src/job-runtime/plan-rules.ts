import type { JobFence, JobPlanRules, JobPrevious } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import { jobClock } from './state.js';
import {
  type JobAuthority,
  type JobLease,
  type JobRules,
  type JobVersion,
  SEND_REFUSALS,
} from './types.js';

/** Five jobs that start to fail with no settled run between them pause the plan (jobs-upgrade §11.2). */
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
export async function promptedRun(tx: Tx, lease: JobLease) {
  const rows = await tx<{ kind: string; payload: Record<string, unknown> }[]>`
    select kind,payload from job_inbox where workspace_id=${lease.workspaceId}
      and job_id=${lease.jobId} and run_id=${lease.runId}`;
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
    select max(a.created_at) as at from job_actions a join jobs j
      on j.workspace_id=a.workspace_id and j.id=a.job_id
    where j.workspace_id=${workspaceId} and j.plan_id=${planId} and j.focus_record_id=${focus}
      and (j.test is null or j.id=${jobId}) and a.effect_class='send' and a.status in ('pending','done','unknown')
      and not (a.kind='whatsapp' and coalesce(a.result->>'status','')='failed')
      and not exists(select 1 from customer_conversations c where c.workspace_id=a.workspace_id
        and c.job_action_id=a.id and c.outcome not in ('answered','abandoned'))`;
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
  lease: JobLease,
  checks: JobRules | undefined,
  { checkGap = true }: { checkGap?: boolean } = {},
): Promise<'stop_rule' | 'invalid_stop_rule' | Date | null> {
  const [job] = await tx<
    {
      plan_kind: string;
      plan_id: string;
      focus_record_id: string | null;
      rules: JobPlanRules | null;
    }[]
  >`
    select j.plan_kind,j.plan_id,j.focus_record_id,v.rules from jobs j join job_plan_versions v
      on v.workspace_id=j.workspace_id and v.id=j.version_id
    where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
  if (!job?.focus_record_id || !job.rules) return null;
  if (
    job.plan_kind === 'agent' &&
    (await checks?.invalidStop(tx, lease.workspaceId, job.rules, job.focus_record_id))
  )
    return 'invalid_stop_rule';
  if (checks && (await checks.stopMatches(tx, lease.workspaceId, job.rules, job.focus_record_id)))
    return 'stop_rule';
  if (!checkGap || !job.rules.sendGapHours) return null;
  await lockPlanFocus(tx, lease.workspaceId, job.plan_id, job.focus_record_id);
  if (await promptedRun(tx, lease)) return null;
  const allowed = await sendAllowedAt(
    tx,
    lease.workspaceId,
    job.plan_id,
    job.focus_record_id,
    job.rules,
    await jobClock(tx),
    lease.jobId,
  );
  return allowed;
}

/** What this plan already did for the focus record (§9.2), from `jobs` and `job_actions`. */
export async function planPrevious(
  tx: Tx,
  workspaceId: string,
  planId: string,
  focus: string | null,
  jobId: string,
): Promise<JobPrevious | null> {
  if (!focus) return null;
  const jobs = await tx<
    { id: string; state: 'done' | 'stopped' | 'expired'; outcome: string | null; ended_at: Date }[]
  >`select id,state,outcome,ended_at from jobs where workspace_id=${workspaceId} and plan_id=${planId}
      and focus_record_id=${focus} and id<>${jobId} and ended_at is not null and test is null
    order by ended_at desc,id desc limit 5`;
  const sends = await tx<
    {
      created_at: Date;
      operation: string;
      status: 'pending' | 'done' | 'failed' | 'unknown';
      job_id: string;
    }[]
  >`select a.created_at,a.operation,a.status,a.job_id from job_actions a join jobs j
      on j.workspace_id=a.workspace_id and j.id=a.job_id
    where j.workspace_id=${workspaceId} and j.plan_id=${planId} and j.focus_record_id=${focus}
      and j.test is null and a.effect_class='send' and (a.error_code is null or a.error_code<>all(${SEND_REFUSALS}::text[]))
    order by a.created_at desc,a.id desc limit 20`;
  return {
    jobs: jobs.map((row) => ({
      id: row.id,
      state: row.state,
      outcome: row.outcome,
      endedAt: row.ended_at.toISOString(),
    })),
    sends: sends.map((row) => ({
      at: row.created_at.toISOString(),
      operation: row.operation,
      status: row.status,
      jobId: row.job_id,
    })),
  };
}

/** Whether a fence lets a job reach anything the one before it did not. */
export function widensFence(before: JobFence, after: JobFence | undefined) {
  return (
    !after ||
    !!after.outsideContacts?.some(
      ({ email }) => !before.outsideContacts?.some((contact) => contact.email === email),
    ) ||
    after.family.some((key) => !before.family.includes(key)) ||
    (after.calendarEntryField !== undefined &&
      after.calendarEntryField !== before.calendarEntryField)
  );
}

/**
 * Whether the member who started a job still has to agree to this version: it
 * widens the job's grant, and someone else approved it.
 */
export function needsMemberApproval(old: JobAuthority, version: JobVersion): boolean {
  const grant = version.grant_ceiling;
  return (
    !old.trigger &&
    version.approved_by?.id !== old.principalUserId &&
    ((old.fence && widensFence(old.fence, grant.fence)) ||
      (grant.model && !old.model) ||
      (grant.calendar && !old.calendar) ||
      (grant.calls && requestHash(grant.calls) !== requestHash(old.calls ?? null)) ||
      (grant.messages && requestHash(grant.messages) !== requestHash(old.messages ?? null)) ||
      grant.pages?.some((page) => !old.pages?.includes(page)) ||
      grant.functions?.some((name) => !old.functions?.includes(name)) ||
      grant.records.some(
        (op) =>
          !old.records.some(
            (before) =>
              before.objectTypeId === op.objectTypeId && before.operation === op.operation,
          ),
      ) ||
      grant.tools.some(
        (tool) => !old.tools.some((before) => requestHash(tool) === requestHash(before)),
      ))
  );
}

/**
 * The grant a live job takes when it moves to a new version (§11.1): the
 * version's records, model, calendar and tools, for the same member. A job a trigger
 * started takes the version's named accounts when it names the same member;
 * otherwise it keeps the accounts it was bound to. Returns null when it names
 * someone else, the member still has to agree to it, or a granted tool has no
 * bound account.
 */
export function movedAuthority(old: JobAuthority, version: JobVersion): JobAuthority | null {
  const grant = version.grant_ceiling;
  const named = grant.triggerMember;
  if (old.trigger && named?.userId !== old.principalUserId) return null;
  if (needsMemberApproval(old, version)) return null;
  const accounts =
    old.trigger && named?.userId === old.principalUserId
      ? named.accounts
      : old.accounts.filter((account) =>
          grant.tools.some((tool) => tool.registrationId === account.registrationId),
        );
  if (grant.tools.some((tool) => !accounts.some((a) => a.registrationId === tool.registrationId)))
    return null;
  const {
    calendar: _calendar,
    calls: _calls,
    messages: _messages,
    pages: _pages,
    functions: _functions,
    fence: _fence,
    ...kept
  } = old;
  return {
    ...kept,
    records: grant.records,
    ...(grant.fence ? { fence: grant.fence } : {}),
    model: grant.model,
    ...(grant.calendar ? { calendar: true as const } : {}),
    ...(grant.calls ? { calls: grant.calls } : {}),
    ...(grant.messages ? { messages: grant.messages } : {}),
    ...(grant.pages ? { pages: grant.pages } : {}),
    ...(grant.functions ? { functions: grant.functions } : {}),
    tools: grant.tools,
    accounts,
  };
}

// The starter remains the principal. Claim binds the pinned version's mailbox.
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
