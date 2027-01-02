import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AGENT_RUN_SECONDS, jobStartDeadline } from '@retainer/shared';
import type { Fragment } from 'postgres';
import { planWaits } from '../db/agent-work.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { endOpenCalls } from './actions.js';
import { admitJob, checkLiveAuthority, lockAuthorities, lockJobAdmission } from './authority.js';
import { hasDecisionsToRecover } from './decisions.js';
import { lockJobConfiguration, lockPlanRouting, routeJobDelivery } from './delivery.js';
import {
  agentAuthority,
  movedAuthority,
  needsMemberApproval,
  PLAN_FAILURE_PAUSE,
} from './plan-rules.js';
import { closeMissedStart, missedStart, startWindow } from './start-time.js';
import {
  abandonDispatches,
  addRunCause,
  assertJobPlanNotStopping,
  CHAT_PAUSE_MAX_SECONDS,
  cancelWaits,
  causeOf,
  chatPause,
  closeJob,
  closeQuestions,
  failureBackoff,
  fenceJobRun,
  flagJob,
  hasRunLeft,
  hasUnclaimedDelivery,
  isLiveJob,
  isOnCall,
  jobClock,
  keptByCall,
  lockJob,
  loseAccess,
  MAX_ATTEMPTS,
  noError,
  onCall,
  openRun,
  REPORT_GRACE_MS,
  returnDeliveries,
  runsUsed,
  scheduleUnread,
  staleLease,
  stopRetiredJobs,
  unclaimedDelivery,
} from './state.js';
import {
  type ClaimedJobRun,
  endingSchema,
  type FinalReason,
  type JobAuthority,
  type JobDelivery,
  type JobInput,
  type JobLease,
  type JobReport,
  type JobRules,
  type JobRun,
  type JobSettlement,
  type JobState,
  type JobVersion,
  type JobView,
  liveJobStates,
  reportSchema,
} from './types.js';
import { wakeAgents, wakesAgents } from './wake.js';
import { fireDueWakeups, syncTimer } from './wakeups.js';

/** When a question with no time is looked at again. */
const QUESTION_CHECK_MS = 300_000;
/** Live runs at a time in one workspace, by default (`RETAINER_JOBS_CONCURRENCY`). */
const DEFAULT_JOBS_CONCURRENCY = 4;
// Leave room for context metadata and JSON escaping on 8,000-character notes.
const RUNTIME_DELIVERY_PAGE_SIZE = 12;
const shifted = (date: Date, ms: number) => new Date(date.getTime() + ms);
const earlier = (a: Date, b: Date) => (a < b ? a : b);

export async function discoverJobWorkspaces(
  executor: Sql,
  limit: number,
  afterId: string | null = null,
) {
  const rows = await executor<{ workspace_id: string }[]>`
    select workspace_id from retainer_jobs_due(${afterId}::uuid,${limit}::integer)`;
  return rows.map((row) => row.workspace_id);
}

/** Workspaces with a prepared automation to take live. */
export async function discoverAutomationWorkspaces(
  executor: Sql,
  limit: number,
  afterId: string | null = null,
) {
  const rows = await executor<{ workspace_id: string }[]>`
    select workspace_id from retainer_automations_due(${afterId}::uuid,${limit}::integer)`;
  return rows.map((row) => row.workspace_id);
}

/** The rules of the version a run is pinned to. */
async function runRules(tx: Tx, lease: JobLease, run: JobRun, job: JobView) {
  const [version] = await tx<Pick<JobVersion, 'rules'>[]>`select rules from job_plan_versions
    where workspace_id=${lease.workspaceId} and id=${run.version_id ?? job.version_id}`;
  return { rules: version?.rules ?? null };
}

/**
 * The plan row before any of its job rows: settlement and failures update the
 * plan's failure count, and feed routing holds the plan row while it delivers
 * to jobs (§11.2).
 */
async function lockPlanRow(tx: Tx, workspaceId: string, planId: string | Fragment) {
  await tx`select 1 from job_plans where workspace_id=${workspaceId} and id=${planId}
    for no key update`;
}

/** Stable for the transaction only after lockJobConfiguration. */
async function planHoldsExecution(tx: Tx, workspaceId: string, job: JobView) {
  const [row] = await tx`select 1 from job_plans p where p.workspace_id=${workspaceId}
    and p.id=${job.plan_id} and (p.stop_on_retirement
      or (${!job.test} and ${planWaits(tx, tx`p`)}))`;
  return !!row;
}

/** The work a workspace can start now, a person's first. */
const dueJobs = (tx: Tx, workspaceId: string, jobId?: string, kind?: 'plan' | 'agent') =>
  tx<{ id: string }[]>`
  select j.id from jobs j join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
  left join job_runs r on r.job_id=j.id and r.kind='run' and r.state in ('leased','retry_due')
  where j.workspace_id=${workspaceId} and not ${onCall(tx, tx`j.id`)} and (${jobId ?? null}::uuid is null or j.id=${jobId ?? null})
  and (${kind ?? null}::text is null or (p.kind='agent')=(${kind ?? null}::text='agent'))
  and not p.stop_on_retirement and (j.test is not null or not ${planWaits(tx, tx`p`)}) and j.state in ('running','waiting','needs_you')
  and (j.start_at is null or j.runs_started>0 or
    (j.start_at<=statement_timestamp() and j.start_at>statement_timestamp()-${startWindow(tx)}))
  and (r.lease_until<=clock_timestamp() or r.available_at<=clock_timestamp() and r.state='retry_due'
    or (r.id is null and j.next_run_at<=clock_timestamp()))
  order by j.urgent_at is null,j.urgent_at,coalesce(r.lease_until,j.next_run_at,r.available_at),j.id limit 20`;

/**
 * A run ended. What arrived for its assignment meanwhile is taken up, and so is
 * other work that found the workspace at its limit (agents-rebuild-step-3 §5.3).
 */
async function wakeWaiting(tx: Tx, job: JobView) {
  if (!wakesAgents()) return;
  const { workspace_id: workspaceId, id } = job;
  if (job.plan_kind === 'agent') {
    // The woken worker waits out a chat's pause. A retry is later.
    const [soon] = await tx`select 1 from jobs j where j.workspace_id=${workspaceId} and j.id=${id}
      and j.state=any(${[...liveJobStates]}::text[])
      and (j.next_run_at is null or j.next_run_at<=clock_timestamp()+${CHAT_PAUSE_MAX_SECONDS}*interval '1 second')
      and exists (select 1 from job_inbox i where i.workspace_id=j.workspace_id and i.job_id=j.id
        and i.handled_at is null and i.run_id is null)`;
    if (soon) wakeAgents(workspaceId, id);
  }
  const due = await dueJobs(tx, workspaceId, undefined, 'agent');
  if (due.some((other) => other.id !== id)) wakeAgents(workspaceId);
}

export type EngineOptions = {
  bindMailbox?: (
    tx: Tx,
    workspaceId: string,
    version: JobVersion,
  ) => Promise<Pick<JobAuthority, 'tools' | 'accounts' | 'optionalAccounts'> | null>;
  /** Live runs at a time in one workspace. */
  concurrency?: number;
  /** The stop-rule check (jobs-upgrade §10.1). Without it, no job stops by rule. */
  rules?: JobRules;
};

/**
 * A run is a routine's or the model's, never both (agents-rebuild-step-2 §7).
 * The oldest delivery decides: a routine's is taken alone, otherwise all that
 * belong to none. An assignment's last run is for wrapping up, so it is the model's.
 */
function claimable<T extends { routine: boolean }>(waiting: T[], last: boolean): T[] {
  const [first] = waiting;
  const others = waiting.filter(({ routine }) => !routine);
  return first?.routine && !(last && others.length) ? [first] : others;
}

/** Whether an agent's trigger started it. It then acts for the live version's member (step 2 §8.2). */
const startedByTrigger = (job: JobView) =>
  job.plan_kind === 'agent' && job.started_by.type === 'system' && !!job.input.triggerId;

/** Whom an assignment acts for on a version: its starter, or for a trigger's the version's member. */
export const assignmentAuthority = (job: JobView, version: JobVersion) =>
  agentAuthority(
    startedByTrigger(job) && version.member_user_id
      ? {
          principalUserId: version.member_user_id,
          questionRecipientUserId: version.member_user_id,
        }
      : job.authority,
  );

/** The plan's active version when a live job should move to it (jobs-upgrade §11.1). */
async function activeTarget(tx: Tx, workspaceId: string, job: JobView) {
  if (job.plan_kind === 'one_off' || job.test) return undefined;
  // An assignment first finishes what failed runs decided, on the version they decided it for.
  // One a trigger started still acts for the active version's member meanwhile (step 2 §8.1).
  if (
    job.plan_kind === 'agent' &&
    job.state_reason !== 'invalid_stop_rule' &&
    (await hasDecisionsToRecover(tx, workspaceId, job.id))
  ) {
    if (!startedByTrigger(job)) return undefined;
    const [kept] = await tx<JobVersion[]>`select v.*,a.member_user_id from job_plans p
      join job_plan_versions a on a.workspace_id=p.workspace_id and a.id=p.active_version_id
      join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=${job.version_id}
      where p.workspace_id=${workspaceId} and p.id=${job.plan_id}
        and a.member_user_id::text<>${job.authority.principalUserId}
        and a.approved_at is not null and a.withdrawn_at is null`;
    return kept;
  }
  const [version] = await tx<JobVersion[]>`select v.* from job_plans p join job_plan_versions v
    on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where p.workspace_id=${workspaceId} and p.id=${job.plan_id} and (v.id<>${job.version_id}
        or (${startedByTrigger(job)} and v.member_user_id::text<>${job.authority.principalUserId}))
      and v.approved_at is not null and v.withdrawn_at is null`;
  return version;
}

/** Whether this run holds the last answer the model gets once its budget is spent. */
const isHandover = (job: JobView, run: JobRun) => job.handover?.runId === run.id;
// A worker may recover a saved answer. A lost request must never buy another one.
const handoverPending = (job: JobView, run: JobRun) =>
  isHandover(job, run) && run.model_answers < (job.handover?.number ?? 0);

// Settlement and worker loss must agree about which events the last answer read.
// With no saved answer the inbox held at claim was part of the request, but
// events delivered since then still need a reader. Never hold beyond the last day.
async function holdAtBudget(
  tx: Tx,
  job: JobView,
  run: JobRun,
  ending?: JobReport['ending'],
  late?: Awaited<ReturnType<typeof unclaimedDelivery>>,
) {
  if (job.test || run.final_reason === 'time_limit') return false;
  // A routine can run on its own: honor the model's outcome or member question first.
  if (late?.routines && ending && ending.kind !== 'wait') return false;
  if (!job.handover) return hasUnclaimedDelivery(tx, job);
  if (!isHandover(job, run)) return true;
  if (handoverPending(job, run)) return hasUnclaimedDelivery(tx, job);
  const [unread] = await tx`select 1 from job_inbox i where i.workspace_id=${job.workspace_id}
    and i.job_id=${job.id} and i.handled_at is null
    and i.seq>coalesce((select d.inbox_seq from job_decisions d
      where d.workspace_id=i.workspace_id and d.run_id=${run.id}
        and d.number=${job.handover?.number ?? 0}),0) limit 1`;
  return !!unread;
}

/** Whether no other run can follow a failed one: after a test's, a handover, or the job's time. */
const endsWithRun = async (tx: Tx, job: JobView, run: JobRun) =>
  !!job.test ||
  ((isHandover(job, run) || run.final_reason === 'time_limit') && !(await keptByCall(tx, job)));

// Both holds give back all unread deliveries. Publishing a fixed rule or a
// higher budget wakes the assignment. A version already published is due now.
async function holdWork(tx: Tx, job: JobView, reason: 'invalid_stop_rule' | 'model_budget') {
  const held = await fenceJobRun(tx, job, reason);
  if (held) {
    await returnDeliveries(tx, held);
    if (reason === 'invalid_stop_rule' && handoverPending(job, held))
      await tx`update jobs set handover=null where id=${job.id}`;
  }
  if (job.test) return closeJob(tx, job, 'expired', reason);
  const [plan] =
    await tx`select active_version_id from job_plans where workspace_id=${job.workspace_id} and id=${job.plan_id}`;

  const routineWaiting =
    !held?.final_reason &&
    reason === 'model_budget' &&
    (
      await tx`select 1 from job_inbox
    where workspace_id=${job.workspace_id} and job_id=${job.id} and handled_at is null
    and run_id is null and payload ? 'routine' limit 1`
    ).length > 0;
  return flagJob(tx, job, reason, {
    failures: job.failure_streak,
    retryAt:
      routineWaiting || plan?.active_version_id !== job.version_id ? await jobClock(tx) : null,
    newsAt: null,
  });
}

export class JobEngine {
  private readonly concurrency: number;
  private readonly rules: JobRules | undefined;

  constructor(
    private readonly sql: Sql,
    private readonly endingSecret: string | Buffer = randomBytes(32),
    private readonly options: EngineOptions = {},
  ) {
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_JOBS_CONCURRENCY);
    this.rules = options.rules;
  }

  private async stopMatches(
    tx: Tx,
    workspaceId: string,
    job: JobView,
    version: Pick<JobVersion, 'rules'>,
  ) {
    if (!this.rules || !job.focus_record_id || !version.rules?.stopWhen) return false;
    return this.rules.stopMatches(tx, workspaceId, version.rules, job.focus_record_id);
  }

  private async invalidStop(
    tx: Tx,
    workspaceId: string,
    job: JobView,
    version: Pick<JobVersion, 'rules'>,
  ) {
    if (!this.rules || job.plan_kind !== 'agent') return false;
    return this.rules.invalidStop(tx, workspaceId, version.rules, job.focus_record_id);
  }

  /**
   * `kind` keeps the two workers apart: the Jobs worker asks for `plan` and
   * never claims an assignment, the agents worker asks for `agent` and never
   * claims a job. Without it any due job of the workspace is taken.
   */
  async claim(
    workspaceId: string,
    jobId?: string,
    kind?: 'plan' | 'agent',
  ): Promise<ClaimedJobRun | null> {
    const candidates = await inWorkspace(this.sql, workspaceId, (tx) =>
      dueJobs(tx, workspaceId, jobId, kind),
    );
    for (const { id } of candidates) {
      const claimed = await inWorkspace(this.sql, workspaceId, (tx) =>
        this.claimOne(tx, workspaceId, id),
      );
      if (claimed) return claimed;
    }
    return null;
  }

  /** How long the assignment still waits for its person to finish writing, in ms, or null. */
  async pause(workspaceId: string, assignmentId: string) {
    return inWorkspace(this.sql, workspaceId, (tx) => chatPause(tx, workspaceId, assignmentId));
  }

  private async claimOne(
    tx: Tx,
    workspaceId: string,
    jobId: string,
  ): Promise<ClaimedJobRun | null> {
    await lockSchemaShared(tx, workspaceId);
    const [candidate] = await tx<
      JobView[]
    >`select * from jobs where workspace_id=${workspaceId} and id=${jobId}`;
    if (!candidate) return null;
    // A move to the active version may bind accounts of other releases: lock both grants first.
    const agent = candidate.plan_kind === 'agent';
    const planned = await activeTarget(tx, workspaceId, candidate);
    // A retry keeps its pinned version even when a newer one is available.
    const [pinned] = agent
      ? await tx<JobVersion[]>`select v.* from job_plan_versions v
      where v.workspace_id=${workspaceId} and v.id=${candidate.version_id}
        and (${!planned} or exists(select 1 from job_runs where job_id=${jobId} and kind='run'
          and state in ('leased','retry_due')))`
      : [];
    const bindingVersion = pinned ?? planned;
    const binding =
      agent && bindingVersion && this.options.bindMailbox
        ? await this.options.bindMailbox(tx, workspaceId, bindingVersion)
        : null;
    const plannedAuthority =
      planned &&
      (candidate.plan_kind === 'agent'
        ? assignmentAuthority(candidate, planned)
        : movedAuthority(candidate.authority, planned));
    const accounts = agent
      ? (binding?.accounts ?? [])
      : [...candidate.authority.accounts, ...(plannedAuthority?.accounts ?? [])];
    await lockAuthorities(tx, workspaceId, [
      { ...candidate.authority, accounts },
      ...(plannedAuthority ? [{ ...plannedAuthority, accounts }] : []),
    ]);
    await lockJobConfiguration(tx, workspaceId);
    if (await planHoldsExecution(tx, workspaceId, candidate)) return null;
    await tx`select pg_advisory_xact_lock(21438,hashtext(${workspaceId}))`;
    const [count] = await tx<
      { n: number }[]
    >`select count(*)::integer as n from job_runs where workspace_id=${workspaceId}
      and kind='run' and state='leased' and lease_until>clock_timestamp()`;
    if (!count || count.n >= this.concurrency) return null;
    await lockPlanRow(tx, workspaceId, candidate.plan_id);
    // A failure that paused the plan may have committed while this claim waited for the row.
    if (await planHoldsExecution(tx, workspaceId, candidate)) return null;
    let [job] = await tx<
      JobView[]
    >`select * from jobs where workspace_id=${workspaceId} and id=${jobId} for update skip locked`;
    if (!job || !isLiveJob(job.state)) return null;
    // It is on the phone. The end of the call wakes it.
    if (agent && (await isOnCall(tx, jobId))) return null;
    let run = await openRun(tx, job);
    const now = await jobClock(tx);
    // Another worker may have dealt with it since it was picked. Look before anything can flag it.
    if (!run && (!job.next_run_at || job.next_run_at > now)) return null;
    // Its person may still be writing, whatever set the time this claim goes by.
    if (agent && (await chatPause(tx, workspaceId, jobId))) {
      if (!run) await scheduleUnread(tx, job);
      return null;
    }
    if (!run) {
      // Approval takes the configuration lock exclusively, so the active version is stable here.
      const target = await activeTarget(tx, workspaceId, job);
      if (target) {
        if (
          target.id !== planned?.id ||
          target.member_user_id !== planned.member_user_id ||
          job.authority.principalUserId !== candidate.authority.principalUserId
        )
          return null;
        if (!plannedAuthority || (plannedAuthority.fence && !job.focus_record_id)) {
          await loseAccess(
            tx,
            job,
            needsMemberApproval(job.authority, target)
              ? 'job_version_refused'
              : 'job_authority_lost',
          );
          return null;
        }
        if (
          job.plan_kind !== 'agent' &&
          !job.authority.trigger &&
          target.approved_by?.id !== job.authority.principalUserId &&
          (plannedAuthority.calls ||
            plannedAuthority.messages ||
            plannedAuthority.pages ||
            plannedAuthority.accounts.some(({ ownerId }) => ownerId))
        ) {
          const [prior] = await tx<
            Pick<
              JobVersion,
              'source_digest' | 'definition' | 'goal' | 'completion_criteria' | 'rules'
            >[]
          >`
            select source_digest,definition,goal,completion_criteria,rules from job_plan_versions
            where workspace_id=${workspaceId} and id=${job.version_id}`;
          if (
            !prior ||
            prior.source_digest !== target.source_digest ||
            requestHash(prior.definition) !== requestHash(target.definition) ||
            prior.goal !== target.goal ||
            prior.completion_criteria !== target.completion_criteria ||
            requestHash(prior.rules) !== requestHash(target.rules) ||
            target.limits.maxSends > job.limits.maxSends ||
            target.limits.maxDays > job.limits.maxDays ||
            target.limits.maxRuns > job.limits.maxRuns
          ) {
            await loseAccess(tx, job, 'job_version_refused');
            return null;
          }
        }
        [job] = await tx<JobView[]>`update jobs set version_id=${target.id},
          authority=${tx.json(jsonValue(plannedAuthority))},limits=${tx.json(jsonValue(target.limits))},
          expires_at=case when final_due_at is null then started_at+${target.limits.maxDays}*interval '24 hours' else expires_at end
          where id=${jobId} returning *`;
        if (!job) throw new Error('job version move returned no row');
      }
    }
    const firstStart = job.runs_started === 0 ? job.start_at : null;
    if (firstStart && (firstStart > now || missedStart(job, now))) return null;
    if (job.expires_at <= now && !job.final_due_at) return null;
    if (run?.lease_until && run.lease_until > now) return null;
    if (run?.available_at && run.available_at > now) return null;
    const windowMs = (agent ? AGENT_RUN_SECONDS : job.limits.runSeconds) * 1000;
    const leaseMs = agent ? 120_000 : windowMs + REPORT_GRACE_MS;
    const finalWindowMs = windowMs + REPORT_GRACE_MS;
    if (!run && job.final_due_at && shifted(job.final_due_at, finalWindowMs) <= now) return null;
    if (agent && this.options.bindMailbox) {
      if (bindingVersion?.id !== job.version_id) return null;
      if (!binding) {
        await loseAccess(tx, job);
        return null;
      }
      // The assignment carries the claim's live authority for admission and dispatch.
      job.authority = { ...job.authority, ...binding };
    }
    let actor: ClaimedJobRun['actor'];
    try {
      ({ actor } = await checkLiveAuthority(tx, workspaceId, job));
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'job_authority_lost') throw error;
      await loseAccess(tx, job);
      return null;
    }
    const versionId = run?.version_id ?? job.version_id;
    const [version] = await tx<
      JobVersion[]
    >`select * from job_plan_versions where workspace_id=${workspaceId} and id=${versionId}`;
    if (!version) throw new Error('missing pinned job version');
    if (await this.invalidStop(tx, workspaceId, job, version)) {
      await holdWork(tx, job, 'invalid_stop_rule');
      return null;
    }
    if (job.state_reason === 'invalid_stop_rule') {
      await tx`update jobs set ${noError(tx)} where id=${jobId}`;
      job.state_reason = null;
      job.failing_since = null;
    }
    if (await this.stopMatches(tx, workspaceId, job, version)) {
      if (firstStart && missedStart(job, await jobClock(tx))) return null;
      await closeJob(tx, job, 'stopped', 'stop_rule');
      return null;
    }
    const deadline = job.final_due_at
      ? (run?.retry_until ?? shifted(now, finalWindowMs))
      : job.expires_at;
    const effectsUntil = earlier(
      shifted(now, windowMs),
      job.final_due_at ? shifted(deadline, -REPORT_GRACE_MS) : deadline,
    );
    const leaseUntil = earlier(
      shifted(now, leaseMs),
      earlier(
        shifted(effectsUntil, REPORT_GRACE_MS),
        job.final_due_at ? deadline : shifted(deadline, REPORT_GRACE_MS),
      ),
    );
    if (effectsUntil <= now) return null;
    if (
      run &&
      handoverPending(job, run) &&
      run.state === 'leased' &&
      run.lease_until &&
      run.lease_until <= now
    ) {
      await this.endFailedRun(tx, job, run, 'lease_expired');
      return null;
    }
    if (run) {
      const resumingPause = run.failure_code === 'plan_paused';
      const spent = !resumingPause && run.attempt >= MAX_ATTEMPTS;
      if (job.test || spent || run.retry_until <= now) {
        await this.endFailedRun(tx, job, run, 'lease_expired');
        return null;
      }
      await abandonDispatches(tx, run);
      [run] = await tx<JobRun[]>`update job_runs set state='leased',
        attempt=attempt+${resumingPause ? 0 : 1},fence=fence+1,
        lease_until=${leaseUntil},effects_until=${effectsUntil},failure_code=null where id=${run.id} returning *`;
    } else {
      const [spent] = await tx<{ runs: number }[]>`select ${runsUsed(tx, jobId)} as runs`;
      const used = spent?.runs ?? 0;
      if (!(await hasRunLeft(tx, job))) {
        await closeJob(tx, job, 'expired', job.final_due_at ? 'time_limit' : 'run_limit');
        return null;
      }
      const number = job.runs_started + 1;
      const finalReason: FinalReason | null = job.final_due_at
        ? 'time_limit'
        : used + 1 >= job.limits.maxRuns
          ? 'run_limit'
          : null;
      const waiting = await tx<
        { id: string; cause: string[]; cause_depth: number; routine: boolean }[]
      >`select id,cause,cause_depth,${agent}::boolean and payload ? 'routine' as routine from job_inbox
        where workspace_id=${workspaceId} and job_id=${jobId} and handled_at is null and run_id is null
        order by job_inbox.seq`;
      // The run past the limit is there to read a call, not for a routine that waited longer.
      const last = !!job.final_due_at || used >= job.limits.maxRuns;
      // A held model delivery must not starve deterministic routines.
      const routine =
        !last &&
        !finalReason &&
        job.state_reason === 'model_budget' &&
        waiting.find((item) => item.routine);
      const pending = routine ? [routine] : claimable(waiting, last);
      if (!pending.length) {
        // Nothing to run, so nothing left to retry: access is back, or the work was withdrawn.
        await tx`update jobs set next_run_at=null,${noError(tx)} where id=${jobId}`;
        return null;
      }
      const { cause, depth } = causeOf(pending);
      // A scheduled first lease samples the clock in the insert itself, after validation.
      [run] = await tx<JobRun[]>`with lease as (
        select claimed_at,
          least(claimed_at+${windowMs}*interval '1 millisecond',${deadline}::timestamptz) as effects_until
        from (select case when ${firstStart}::timestamptz is null then ${now}::timestamptz
          else clock_timestamp() end as claimed_at) sample
      )
      insert into job_runs(workspace_id,job_id,number,version_id,state,lease_until,effects_until,retry_until,
        available_at,claimed_at,final_reason,timer_at_claim,timer_reason_at_claim,notes_at_claim,focus_at_claim,cause,cause_depth)
        select ${workspaceId},${jobId},${number},${job.version_id},'leased',
          least(claimed_at+${leaseMs}*interval '1 millisecond',effects_until+${REPORT_GRACE_MS}*interval '1 millisecond'),effects_until,
          ${deadline},claimed_at,claimed_at,${finalReason},
          ${job.timer_at},${job.timer_reason},${tx.json(jsonValue(job.notes))},${job.focus_record_id},${tx.json(cause)},${depth}
        from lease where ${firstStart}::timestamptz is null
          or (claimed_at>=${firstStart} and claimed_at<${firstStart ? jobStartDeadline(firstStart) : null})
        returning *`;
      if (!run && firstStart) return null;
      if (!run) throw new Error('job run insert returned no row');
      await tx`update job_inbox set run_id=${run.id} where id=any(${pending.map(({ id }) => id)}::uuid[])`;
      job.runs_started = number;
      if (finalReason) job.final_run_id = run.id;
    }
    if (!run) throw new Error('job run claim returned no row');
    await tx`update jobs set ${binding ? tx`authority=${tx.json(jsonValue(job.authority))},` : tx``} state='running',next_run_at=null,urgent_at=null,runs_started=${job.runs_started},final_run_id=${job.final_run_id} where id=${jobId}`;
    return this.snapshot(
      tx,
      { workspaceId, jobId, runId: run.id, fence: run.fence },
      { ...job, state: 'running', next_run_at: null },
      run,
      version,
      actor,
    );
  }

  async context(lease: JobLease, deliveryAfter?: string) {
    return inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      const { actor } = await admitJob(tx, lease);
      const job = await lockJob(tx, lease.workspaceId, lease.jobId);
      const [run] = await tx<
        JobRun[]
      >`select * from job_runs where workspace_id=${lease.workspaceId} and id=${lease.runId}`;
      if (!job || !run) throw staleLease();
      const [version] = await tx<
        JobVersion[]
      >`select * from job_plan_versions where workspace_id=${lease.workspaceId} and id=${run.version_id ?? job.version_id}`;
      if (!version) throw new Error('missing pinned job version');
      return this.snapshot(tx, lease, job, run, version, actor, deliveryAfter);
    });
  }

  /**
   * Between the steps of an agent's run: claims the deliveries that arrived
   * since, under the job's lock, and returns every delivery of the run after
   * `after`, in order. A retried read returns the same rows again. What belongs
   * to a routine waits for a run of its own. While the assignment is on the
   * phone, what arrives is left for the run after the call.
   */
  async claimDeliveries(lease: JobLease, after: string): Promise<JobDelivery[]> {
    return inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      await admitJob(tx, lease);
      const run = () => tx<JobDelivery[]>`
        select id,seq::text,kind,payload,received_at,cause,cause_depth
        from job_inbox where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
          and run_id=${lease.runId} and seq>${after}::bigint order by job_inbox.seq`;
      if (await isOnCall(tx, lease.jobId)) return run();
      const claimed = await tx<{ cause: string[]; cause_depth: number }[]>`
        update job_inbox set run_id=${lease.runId} where workspace_id=${lease.workspaceId}
          and job_id=${lease.jobId} and handled_at is null and run_id is null
          and not payload ? 'routine' returning cause,cause_depth`;
      // What the run does from now on is also caused by these.
      if (claimed.length) await addRunCause(tx, lease, claimed);
      // Claimed, so nothing is left to bring the job forward for. Settling looks for the rest.
      await tx`update jobs set urgent_at=null,next_run_at=null where workspace_id=${lease.workspaceId}
        and id=${lease.jobId}`;
      return run();
    });
  }

  private async snapshot(
    tx: Tx,
    lease: JobLease,
    job: JobView,
    run: JobRun,
    version: JobVersion,
    actor: ClaimedJobRun['actor'],
    deliveryAfter?: string,
  ): Promise<ClaimedJobRun & { nextDeliveryCursor?: string | null }> {
    const pageSize = deliveryAfter === undefined ? null : RUNTIME_DELIVERY_PAGE_SIZE;
    const deliveries = await tx<
      JobDelivery[]
    >`select id,seq::text,kind,payload,received_at,cause,cause_depth from job_inbox
      where workspace_id=${lease.workspaceId} and job_id=${job.id} and run_id=${run.id}
      and (${deliveryAfter ?? null}::bigint is null or seq>${deliveryAfter ?? null}::bigint)
      order by job_inbox.seq limit ${pageSize === null ? null : pageSize + 1}`;
    const page = pageSize === null ? deliveries : deliveries.slice(0, pageSize);
    const [workspace] = await tx<
      { time_zone: string | null }[]
    >`select settings->>'timeZone' as time_zone from workspaces where id=${lease.workspaceId}`;
    return {
      lease,
      job,
      run,
      deliveries: page,
      ...(pageSize === null
        ? {}
        : {
            nextDeliveryCursor: deliveries.length > page.length ? (page.at(-1)?.seq ?? null) : null,
          }),
      version,
      actor,
      now: await jobClock(tx),
      timeZone: workspace?.time_zone ?? 'UTC',
    };
  }

  async tick(workspaceId: string, limit = 50, kind?: 'plan' | 'agent'): Promise<number> {
    const stopped =
      kind === 'agent'
        ? 0
        : await inWorkspace(this.sql, workspaceId, async (tx) => {
            await lockJobConfiguration(tx, workspaceId);
            return stopRetiredJobs(tx, workspaceId, limit);
          });
    const candidates = await inWorkspace(
      this.sql,
      workspaceId,
      (tx) => tx<{ id: string; plan_id: string; generation: string }[]>`
      select j.id,j.plan_id,j.timer_generation::text as generation from jobs j join job_plans p
        on p.workspace_id=j.workspace_id and p.id=j.plan_id
      left join job_runs r on r.workspace_id=j.workspace_id and r.id=j.final_run_id
      where j.workspace_id=${workspaceId} and not p.stop_on_retirement
      ${kind ? tx`and (j.plan_kind='agent')=${kind === 'agent'}` : tx``}
      and not ${onCall(tx, tx`j.id`)}
      and j.state in ('running','waiting','needs_you')
      and ((j.final_due_at is null and j.expires_at<=clock_timestamp())
        or (j.runs_started=0 and j.start_at<=statement_timestamp()-${startWindow(tx)})
        or (j.final_due_at is not null and coalesce(r.retry_until,
          j.final_due_at+make_interval(secs => (case when j.plan_kind='agent' then ${AGENT_RUN_SECONDS} else (j.limits->>'runSeconds')::integer end) + ${REPORT_GRACE_MS / 1000}))<=clock_timestamp())
        or (j.timer_at<=clock_timestamp() and not ${planWaits(tx, tx`p`)}))
      order by least(j.timer_at,j.expires_at,
        case when j.runs_started=0 then j.start_at+${startWindow(tx)} end),j.id
      limit ${Math.max(1, Math.min(limit, 500))}`,
    );
    let changed = stopped;
    for (const candidate of candidates) {
      changed += await inWorkspace(this.sql, workspaceId, (tx) =>
        this.tickOne(tx, workspaceId, candidate),
      );
    }
    return changed;
  }

  private async tickOne(
    tx: Tx,
    workspaceId: string,
    candidate: { id: string; plan_id: string; generation: string },
  ) {
    // Match source routing and plan control before touching a job or receipt.
    await lockJobConfiguration(tx, workspaceId);
    await lockPlanRouting(tx, workspaceId, candidate.plan_id);
    const [plan] = await tx<
      { paused: boolean; stop_on_retirement: boolean }[]
    >`select ${planWaits(tx, tx`p`)} as paused,p.stop_on_retirement
      from job_plans p where p.workspace_id=${workspaceId} and p.id=${candidate.plan_id}`;
    if (!plan || plan.stop_on_retirement) return 0;
    const { paused } = plan;
    const job = await lockJob(tx, workspaceId, candidate.id);
    if (!job || !isLiveJob(job.state)) return 0;
    // Its wake-ups and its last day wait for the call to end.
    if (await isOnCall(tx, job.id)) return 0;
    const now = await jobClock(tx);
    if (missedStart(job, now)) {
      await closeMissedStart(tx, job);
      return 1;
    }
    if (
      job.state_reason === 'invalid_stop_rule' &&
      job.expires_at <= now &&
      !(await activeTarget(tx, workspaceId, job))
    ) {
      await closeJob(tx, job, 'expired', 'invalid_stop_rule');
      return 1;
    }
    if (job.final_due_at) {
      const [finalRun] = await tx<
        Pick<JobRun, 'retry_until'>[]
      >`select retry_until from job_runs where workspace_id=${workspaceId} and id=${job.final_run_id}`;
      const cutoff =
        finalRun?.retry_until ??
        shifted(
          job.final_due_at,
          (job.plan_kind === 'agent' ? AGENT_RUN_SECONDS : job.limits.runSeconds) * 1000 +
            REPORT_GRACE_MS,
        );
      if (cutoff > now) return 0;
      await closeJob(tx, job, 'expired', 'final_window_expired');
      return 1;
    }
    if (job.expires_at <= now) {
      if (paused || job.test || !(await hasRunLeft(tx, job))) {
        await closeJob(tx, job, 'expired', 'time_limit');
        return 1;
      }
      const prior = await fenceJobRun(tx, job, 'time_limit');
      if (prior) await returnDeliveries(tx, prior);
      await tx`update jobs set final_due_at=${now},timer_at=null,timer_reason=null,timer_generation=timer_generation+1,
        retry_after=null,next_run_at=${now},final_run_id=null where id=${job.id}`;
      await routeJobDelivery(tx, workspaceId, {
        planId: job.plan_id,
        sourceKind: 'expiry',
        sourceScope: job.id,
        // A last run that came and went during a call is given again after it.
        sourceId: job.plan_kind === 'agent' ? `expiry:${job.runs_started}` : 'expiry',
        kind: 'expiry',
        payload: { at: job.expires_at.toISOString() },
        jobIds: [job.id],
      });
      return 1;
    }
    if (
      paused ||
      !job.timer_at ||
      job.timer_at > now ||
      job.timer_generation !== candidate.generation
    )
      return 0;
    // An assignment's timer is its earliest wake-up: each due one is delivered by its own row.
    if (job.plan_kind === 'agent') return fireDueWakeups(tx, job, now);
    await tx`update jobs set timer_at=null,timer_reason=null,timer_generation=timer_generation+1 where id=${job.id}`;
    await routeJobDelivery(tx, workspaceId, {
      planId: job.plan_id,
      sourceKind: 'timer',
      sourceScope: job.id,
      sourceId: job.timer_generation,
      kind: 'timer',
      payload: { at: job.timer_at.toISOString(), reason: job.timer_reason },
      jobIds: [job.id],
    });
    return 1;
  }

  /** The run a lease is for. A call's own lease is not a run: whoever ends the call ends it. */
  private async leaseRows(tx: Tx, lease: JobLease, lockFocus = false) {
    await lockJobAdmission(tx, lease);
    await lockPlanRow(
      tx,
      lease.workspaceId,
      tx`(select plan_id from jobs where workspace_id=${lease.workspaceId} and id=${lease.jobId})`,
    );
    // Inserting a question takes a foreign-key lock on the focus. Take it
    // before the job lock, in the same order as record merge and deletion.
    if (lockFocus)
      await tx`select id from records where workspace_id=${lease.workspaceId} and id=(
        select focus_record_id from jobs where workspace_id=${lease.workspaceId} and id=${lease.jobId}
      ) for key share`;
    const job = await lockJob(tx, lease.workspaceId, lease.jobId);
    const [run] = await tx<
      JobRun[]
    >`select * from job_runs where workspace_id=${lease.workspaceId} and id=${lease.runId}
      and job_id=${lease.jobId} and fence=${lease.fence}::bigint and kind='run' for update`;
    if (!job || !run) throw staleLease();
    const held = await assertJobPlanNotStopping(tx, lease.workspaceId, job.plan_id);
    return { job, run, held, now: await jobClock(tx) };
  }

  private ensureSettleable(job: JobView, run: JobRun, held: boolean, now: Date) {
    if (
      run.state !== 'leased' ||
      !run.lease_until ||
      now >= run.lease_until ||
      job.state !== 'running' ||
      (run.final_reason !== 'time_limit' && now >= job.expires_at) ||
      // Its agent broke during the run. The batch starts again when the agent resumes.
      held
    )
      throw staleLease();
  }

  async validateEnding(lease: JobLease, raw: JobReport['ending']) {
    return inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      const { job, run, held, now } = await this.leaseRows(tx, lease);
      this.ensureSettleable(job, run, held, now);
      await checkLiveAuthority(tx, lease.workspaceId, job);
      const ending = endingSchema.parse(raw);
      const next = this.timer(ending, job, run, now);
      const normalized =
        ending.kind !== 'finish' && next
          ? { ...ending, next: { at: next.at.toISOString(), reason: next.reason } }
          : ending;
      const at = now.toISOString();
      const signature = this.signEnding(lease, normalized, at);
      return { ending: normalized, proof: `${at}/${signature}` };
    });
  }

  private signEnding(lease: JobLease, ending: JobReport['ending'], at: string) {
    return createHmac('sha256', this.endingSecret)
      .update(requestHash({ lease, ending, at }))
      .digest('hex');
  }

  private proofTime(lease: JobLease, report: JobReport, now: Date) {
    if (!report.endingProof) return now;
    const [at, signature, extra] = report.endingProof.split('/');
    if (
      at &&
      signature &&
      !extra &&
      /^[0-9a-f]{64}$/.test(signature) &&
      Date.parse(at) <= now.getTime() &&
      timingSafeEqual(
        Buffer.from(signature, 'hex'),
        Buffer.from(this.signEnding(lease, report.ending, at), 'hex'),
      )
    )
      return new Date(at);
    throw new AppError(
      422,
      'invalid_ending_proof',
      'validate this ending on the current job lease',
    );
  }

  private timer(ending: JobReport['ending'], job: JobView, run: JobRun, validatedAt: Date) {
    const next = ending.kind !== 'finish' ? ending.next : undefined;
    if (!next) return undefined;
    const at = 'at' in next ? new Date(next.at) : shifted(validatedAt, next.delayMs);
    if (
      run.final_reason ||
      !Number.isFinite(at.getTime()) ||
      at < shifted(validatedAt, 60_000) ||
      at > job.expires_at
    )
      throw new AppError(
        422,
        'invalid_job_timer',
        'the timer must be at least one minute away and within the remaining job window',
      );
    return { at, reason: next.reason };
  }

  /** Ends a run in one transaction, then wakes what was waiting for it to end. */
  private ending(
    lease: JobLease,
    end: (tx: Tx) => Promise<JobSettlement>,
    wakes = true,
  ): Promise<JobSettlement> {
    return inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      await lockSchemaShared(tx, lease.workspaceId);
      const settlement = await end(tx);
      const job = wakes && (await lockJob(tx, lease.workspaceId, lease.jobId));
      if (job) await wakeWaiting(tx, job);
      return settlement;
    });
  }

  /**
   * `questionRecipient` is the member an assignment's `ask` names. Without it
   * the question goes to the member the job acts for. A test ends here whatever
   * the ending: `testEnding` is what it is kept as, and nobody is asked.
   */
  async settle(
    lease: JobLease,
    raw: JobReport,
    options: {
      budgetSpent?: boolean;
      routine?: boolean;
      questionRecipient?: string;
      testEnding?: JobInput;
    } = {},
  ): Promise<JobSettlement> {
    const parsed = reportSchema.safeParse(raw);
    if (!parsed.success || Buffer.byteLength(JSON.stringify(raw)) > 65536)
      return this.fail(lease, 'invalid_job_report');
    const report = parsed.data;
    const hash = requestHash(report);
    return this.ending(lease, async (tx) => {
      const { job, run, held, now } = await this.leaseRows(tx, lease, report.ending.kind === 'ask');
      if (run.report_hash === hash && run.settlement_result) return run.settlement_result;
      this.ensureSettleable(job, run, held, now);
      try {
        await checkLiveAuthority(tx, lease.workspaceId, job);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'job_authority_lost') throw error;
        return { jobId: job.id, runId: run.id, state: await loseAccess(tx, job), retrying: false };
      }
      const ending = report.ending;
      let timer: ReturnType<JobEngine['timer']>;
      try {
        timer = this.timer(ending, job, run, this.proofTime(lease, report, now));
      } catch (error) {
        if (!(error instanceof AppError) || error.status !== 422) throw error;
        return this.failAttempt(tx, job, run, now, error.code);
      }
      const rules = await runRules(tx, lease, run, job);
      if (await this.invalidStop(tx, lease.workspaceId, job, rules)) {
        const state = await holdWork(tx, job, 'invalid_stop_rule');
        return { jobId: job.id, runId: run.id, state, retrying: false };
      }
      const late = await unclaimedDelivery(tx, job);
      const handover = options.budgetSpent || isHandover(job, run);
      if (handover && (await holdAtBudget(tx, job, run, ending, late))) {
        const state = await holdWork(tx, job, 'model_budget');
        return { jobId: job.id, runId: run.id, state, retrying: false };
      }
      // A call can come in between the last look at the ending and here. What is said on it
      // is the assignment's, so it neither closes nor asks anybody before the call is over.
      const live = await isOnCall(tx, job.id);
      if (live && ending.kind !== 'wait')
        throw new AppError(409, 'call_in_progress', 'the assignment is on a call');
      let state: JobState = 'waiting';
      if (live) state = 'waiting';
      else if (options.budgetSpent) state = 'expired';
      else if (job.test) state = 'done';
      else if (ending.kind === 'finish' && !late) state = 'done';
      else if (handover && ending.kind === 'finish' && late?.routines) state = 'running';
      else if (handover && ending.kind !== 'ask') state = 'expired';
      else if (run.final_reason && !(await keptByCall(tx, job))) state = 'expired';
      // A send this run was refused by the stop rule ends the job when the run ends (§10.1).
      else if (await this.stopMatches(tx, lease.workspaceId, job, rules)) state = 'stopped';
      else if (late) state = 'running';
      else if (ending.kind === 'ask') state = 'needs_you';
      else if (ending.kind === 'wait') {
        const [question] =
          await tx`select 1 from job_questions where job_id=${job.id} and closed_at is null`;
        if (question) state = 'needs_you';
      }
      if (job.test && state === 'expired') {
        await closeJob(tx, job, 'expired', 'model_budget');
        return { jobId: job.id, runId: run.id, state: 'stopped', retrying: false };
      }
      const result = { jobId: job.id, runId: run.id, state, retrying: false };
      await abandonDispatches(tx, run);
      await tx`update job_runs set state='settled',lease_until=null,effects_until=null,finished_at=${now},reported_ending=${tx.json(jsonValue(ending))},
        report_hash=${hash},settlement_result=${tx.json(jsonValue(result))},log_line=${report.log},changed=${report.changed} where id=${run.id}`;
      await tx`update job_inbox set handled_at=${now} where run_id=${run.id} and handled_at is null`;
      if (job.plan_kind === 'agent' && !options.routine) {
        const finish =
          ending.kind === 'finish' ? { at: now.toISOString(), outcome: ending.outcome } : null;
        await tx`update jobs set model_finish=${finish ? tx.json(finish) : null} where id=${job.id}`;
      }
      await tx`update jobs set notes=${tx.json(jsonValue(report.notes))},${noError(tx)}
        where id=${job.id}`;
      if (job.test)
        await tx`update jobs set test=test||${tx.json(jsonValue({ ending: options.testEnding ?? ending }))}
          where id=${job.id}`;
      else
        await tx`update job_plans set failed_streak=0 where workspace_id=${lease.workspaceId}
          and id=${job.plan_id} and failed_streak<>0`;
      if (state === 'done' || state === 'expired' || state === 'stopped') {
        const reasons = {
          done: null,
          expired: handover ? 'model_budget' : run.final_reason,
          stopped: 'stop_rule',
        };
        const outcome = ending.kind === 'finish' && state === 'done' ? ending.outcome : null;
        await closeJob(tx, job, state, reasons[state], outcome);
        return result;
      }
      // It finished, and only a routine that waited its turn keeps it: what it had set is over.
      if (ending.kind === 'finish' && late?.routines) {
        await cancelWaits(tx, job);
        await endOpenCalls(tx, lease.workspaceId, job.id);
      }
      let next = timer;
      if (ending.kind === 'ask') {
        await closeQuestions(tx, job.id);
        await tx`insert into job_questions(workspace_id,job_id,record_id,recipient_user_id,question,options)
          values(${lease.workspaceId},${job.id},${job.focus_record_id},${options.questionRecipient ?? job.authority.questionRecipientUserId},${ending.question},${tx.json(ending.options ?? [])})`;
        // An assignment is woken by the answer or by a wake-up it set, never by a check of ours.
        if (!next && !job.timer_at && job.plan_kind !== 'agent')
          next = {
            at: earlier(shifted(now, QUESTION_CHECK_MS), job.expires_at),
            reason: 'check for an answer',
          };
      }
      await tx`update jobs set state=${state},next_run_at=${late ? now : null},
        timer_generation=timer_generation+${next ? 1 : 0},timer_at=coalesce(${next?.at ?? null}::timestamptz,timer_at),
        timer_reason=coalesce(${next?.reason ?? null},timer_reason) where id=${job.id}`;
      if (job.plan_kind === 'agent') {
        await syncTimer(tx, lease.workspaceId, job.id);
        if (late) await scheduleUnread(tx, job);
      }
      return result;
    });
  }

  async fail(
    lease: JobLease,
    code: string,
    message?: string,
    /** False when another attempt of this run would only fail the same way. */
    { again = true }: { again?: boolean } = {},
  ): Promise<JobSettlement> {
    // With nowhere to run, a wake would only spend the next attempt.
    const wakes = code !== 'execution_unavailable';
    return this.ending(
      lease,
      async (tx) => {
        const { job, run, held, now } = await this.leaseRows(tx, lease);
        this.ensureSettleable(job, run, held, now);
        if (code === 'job_authority_lost')
          return {
            jobId: job.id,
            runId: run.id,
            state: await loseAccess(tx, job),
            retrying: false,
          };
        await tx`update job_runs set log_line=${message?.slice(0, 1000) ?? null} where id=${run.id}`;
        return again
          ? this.failAttempt(tx, job, run, now, code)
          : this.endFailedRun(tx, job, run, code);
      },
      wakes,
    );
  }

  /**
   * Ends a run as failed for good: its deliveries are handled and nothing is
   * retried, because what it did may have reached people. The job stays live and
   * shows the error until a later run succeeds.
   */
  async failHandled(lease: JobLease, code: string, message: string): Promise<JobSettlement> {
    return this.ending(lease, async (tx) => {
      const { job, run, held, now } = await this.leaseRows(tx, lease);
      this.ensureSettleable(job, run, held, now);
      if (isHandover(job, run) && (await holdAtBudget(tx, job, run))) {
        const state = await holdWork(tx, job, 'model_budget');
        return { jobId: job.id, runId: run.id, state, retrying: false };
      }
      await abandonDispatches(tx, run);
      await tx`update job_runs set state='failed',lease_until=null,effects_until=null,
        failure_code=${code},log_line=${message.slice(0, 1000)},finished_at=${now} where id=${run.id}`;
      await tx`update job_inbox set handled_at=${now} where run_id=${run.id} and handled_at is null`;
      const result = { jobId: job.id, runId: run.id, retrying: false };
      if (job.failure_streak === 0) await this.countPlanFailure(tx, job);
      if (await endsWithRun(tx, job, run))
        return { ...result, state: await closeJob(tx, job, 'expired', code) };
      const late = await hasUnclaimedDelivery(tx, job);
      const state = await flagJob(tx, job, code, {
        failures: job.failure_streak + 1,
        retryAt: late ? now : null,
        newsAt: null,
      });
      if (late && job.plan_kind === 'agent') await scheduleUnread(tx, job);
      return { ...result, state };
    });
  }

  private async failAttempt(
    tx: Tx,
    job: JobView,
    run: JobRun,
    now: Date,
    code: string,
  ): Promise<JobSettlement> {
    if (
      !job.test &&
      !handoverPending(job, run) &&
      run.attempt < MAX_ATTEMPTS &&
      run.retry_until > now
    ) {
      await abandonDispatches(tx, run);
      await tx`update job_runs set state='retry_due',lease_until=null,effects_until=null,available_at=${now},failure_code=${code} where id=${run.id}`;
      return { jobId: job.id, runId: run.id, state: 'running', retrying: true };
    }
    return this.endFailedRun(tx, job, run, code);
  }

  /**
   * Five jobs of a shared plan that start to fail, with no settled run between
   * them, pause the plan (§11.2). Its jobs then stop claiming runs; runs in
   * flight finish. A job that keeps failing counts once, so it can't pause the others.
   */
  private async countPlanFailure(tx: Tx, job: JobView) {
    if (job.test) return;
    const [plan] = await tx<{ failed_streak: number; status: string }[]>`
      update job_plans set failed_streak=failed_streak+1 where workspace_id=${job.workspace_id}
        and id=${job.plan_id} and kind in ('shared','agent') returning failed_streak,status`;
    if (plan && plan.failed_streak >= PLAN_FAILURE_PAUSE && plan.status === 'active')
      await tx`update job_plans set status='paused',paused_reason='failures',updated_at=clock_timestamp()
        where id=${job.plan_id}`;
  }

  private async endFailedRun(
    tx: Tx,
    job: JobView,
    run: JobRun,
    code: string,
  ): Promise<JobSettlement> {
    if (isHandover(job, run) && (await holdAtBudget(tx, job, run))) {
      const state = await holdWork(tx, job, 'model_budget');
      return { jobId: job.id, runId: run.id, state, retrying: false };
    }
    await abandonDispatches(tx, run);
    await tx`update job_runs set state='failed',lease_until=null,effects_until=null,failure_code=${code},finished_at=clock_timestamp() where id=${run.id}`;
    if (job.failure_streak === 0) await this.countPlanFailure(tx, job);
    const result = { jobId: job.id, runId: run.id, retrying: false };
    if (await endsWithRun(tx, job, run))
      return { ...result, state: await closeJob(tx, job, 'expired', code) };
    // What this run did not have, a delivery or a newer version, need not wait the full time.
    const news =
      (await hasUnclaimedDelivery(tx, job)) || (await activeTarget(tx, job.workspace_id, job));
    await returnDeliveries(tx, run);
    const now = await jobClock(tx);
    const failures = job.failure_streak + 1;
    const { retryMs, newsMs } = failureBackoff(failures);
    const newsAt = shifted(now, newsMs);
    const retryAt = news ? newsAt : shifted(now, retryMs);
    return { ...result, state: await flagJob(tx, job, code, { failures, retryAt, newsAt }) };
  }
}
