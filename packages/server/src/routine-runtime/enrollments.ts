import {
  type Actor,
  type EnrollmentInput,
  type EnrollmentLimits,
  type EnrollmentLogLine,
  type EnrollmentSnapshot,
  type EnrollmentStatus,
  type EnrollmentTrigger,
  isLiveEnrollment,
  type WakeReason,
} from '@retainer/shared';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { stableJson } from '../stable-json.js';

export const DAY = 86_400_000;
const ENROLLMENT_JSON_BYTES = 16_384;

/** An enrollment's input and its saved state are each at most 16 KiB. */
export function checkEnrollmentJson(value: unknown, what: 'input' | 'state') {
  if (Buffer.byteLength(stableJson(value)) > ENROLLMENT_JSON_BYTES)
    throw new AppError(413, 'quota_exceeded', `enrollment ${what} exceeds 16 KiB`);
}

export type EnrollmentWake = EnrollmentTrigger & {
  cause?: string[];
  depth?: number;
  timerReason?: string;
};

export type EnrollmentRow = {
  id: string;
  routine_id: string;
  record_id: string;
  status: EnrollmentStatus;
  input: EnrollmentInput;
  state: EnrollmentSnapshot['state'];
  limits: EnrollmentLimits;
  tool_counts: Record<string, { count: number; lastAt: string }>;
  wake_at: Date | null;
  wake: EnrollmentWake | null;
  expires_at: Date;
  run_count: number;
  misses: number;
  started_by: Actor;
  starter_user_id: string | null;
  reviewed_start_version_id: string | null;
  created_at: Date;
  outcome: string | null;
  code: string | null;
};

// SQL literals, not parameters, so the partial indexes on these sets apply.
// They match `liveEnrollmentStatuses` and `wakeableEnrollmentStatuses`.
export const liveEnrollment = (tx: Tx) => tx`in ('active','asking','stuck')`;
export const wakeableEnrollment = (tx: Tx) => tx`in ('active','asking')`;

const priority: Record<WakeReason, number> = { start: 0, answer: 1, event: 2, timer: 3 };

/** A caller takes the routine lock before touching an enrollment or its run. */
export async function lockEnrollmentRun(tx: Tx, runId: string) {
  const [run] = await tx<{ routine_id: string; enrollment_id: string }[]>`
    select routine_id,enrollment_id from routine_runs where id=${runId} and enrollment_id is not null`;
  if (!run) return;
  await tx`select id from routines where id=${run.routine_id} for no key update`;
  return lockEnrollment(tx, run.enrollment_id);
}

export async function lockEnrollment(tx: Tx, id: string) {
  const [row] = await tx<
    EnrollmentRow[]
  >`select * from routine_enrollments where id=${id} for no key update`;
  return row;
}

/** The earliest time and highest-priority reason merge independently. */
export async function setEnrollmentWake(
  tx: Tx,
  row: EnrollmentRow,
  at: Date,
  wake: EnrollmentWake,
) {
  const next = row.wake && priority[row.wake.reason] < priority[wake.reason] ? row.wake : wake;
  const nextAt = row.wake_at && row.wake_at < at ? row.wake_at : at;
  await tx`update routine_enrollments set wake_at=${nextAt},wake=${tx.json(jsonValue(next))} where id=${row.id}`;
  return nextAt;
}

export function enrollmentTimer(row: EnrollmentRow, after: number, proposed?: string) {
  const now = Date.now();
  return new Date(
    Math.min(
      row.expires_at.getTime(),
      Math.max(now + 900_000, proposed ? Date.parse(proposed) : now + after),
    ),
  );
}

export async function closeEnrollmentQuestion(tx: Tx, id: string) {
  await tx`update agent_requests set closed_at=clock_timestamp() where enrollment_id=${id} and closed_at is null`;
}

export async function endEnrollment(
  tx: Tx,
  id: string,
  status: 'finished' | 'stopped' | 'expired' | 'stuck',
  code: string | null,
  outcome: string | null = null,
) {
  await tx`update routine_enrollments set status=${status},wake=null,wake_at=null,code=${code},outcome=${outcome}
    where id=${id} and status ${liveEnrollment(tx)}`;
  await closeEnrollmentQuestion(tx, id);
}

export async function enrollmentSnapshot(tx: Tx, row: EnrollmentRow): Promise<EnrollmentSnapshot> {
  const [question] = await tx<{ text: string; asked_at: Date }[]>`
    select question as text,created_at as asked_at from agent_requests
    where enrollment_id=${row.id} and closed_at is null`;
  const log = await tx<(Omit<EnrollmentLogLine, 'at'> & { at: Date })[]>`
    select at,reason,note,ended from routine_enrollment_log where enrollment_id=${row.id}
    order by at desc,run_id desc limit 10`;
  return {
    id: row.id,
    startedAt: row.created_at.toISOString(),
    input: row.input,
    state: row.state,
    log: log.reverse().map((line) => ({ ...line, at: line.at.toISOString() })),
    question: question ? { text: question.text, askedAt: question.asked_at.toISOString() } : null,
  };
}

export async function logEnrollmentRun(
  tx: Tx,
  runId: string,
  enrollmentId: string,
  ended: EnrollmentLogLine['ended'],
  next: Date | null,
) {
  await tx`insert into routine_enrollment_log(workspace_id,enrollment_id,run_id,at,reason,note,ended,wake_at)
    select workspace_id,${enrollmentId},id,started_at,enrollment_wake->>'reason',enrollment_note,${ended},${next}
    from routine_runs where id=${runId} on conflict (run_id) do nothing`;
}

/** After every terminal run update, while the routine and enrollment are locked. */
export async function settleEnrollmentRun(tx: Tx, runId: string, restore = false) {
  const [run] = await tx<
    {
      enrollment_id: string;
      enrollment_wake: EnrollmentWake | null;
      enrollment_wake_at: Date | null;
      enrollment_ended: string | null;
    }[]
  >`
    update routine_runs set enrollment_settled=true,input=nullif(input-'enrollment','{}'::jsonb)
    where id=${runId} and enrollment_id is not null and not enrollment_settled
      and status not in ('queued','running','waiting','held')
    returning enrollment_id,enrollment_wake,enrollment_wake_at,enrollment_ended`;
  if (!run) return;
  const wake = run.enrollment_wake;
  if (!wake) return;
  const row = await lockEnrollment(tx, run.enrollment_id);
  if (!row) return;
  if (!isLiveEnrollment(row.status)) {
    if (!run.enrollment_ended) await logEnrollmentRun(tx, runId, row.id, 'none', null);
    return;
  }
  const expired = row.expires_at.getTime() <= Date.now();
  if (!expired && !run.enrollment_ended && restore && run.enrollment_wake_at) {
    // The paused attempt never settled the turn. Restore its slot so the
    // same wake-up can run after resume, even at the run limit.
    await tx`update routine_enrollments set run_count=run_count-1 where id=${row.id}`;
    await setEnrollmentWake(tx, row, run.enrollment_wake_at, wake);
    return;
  }
  if (expired || row.run_count >= row.limits.runs) {
    await endEnrollment(tx, row.id, 'expired', expired ? 'time_limit' : 'run_limit');
    if (!run.enrollment_ended) await logEnrollmentRun(tx, runId, row.id, 'none', null);
    return;
  }
  if (run.enrollment_ended) return;
  const misses = row.misses + 1;
  await tx`update routine_enrollments set misses=${misses} where id=${row.id}`;
  let next: Date | null = null;
  if (misses >= 2) await endEnrollment(tx, row.id, 'stuck', 'missing_ending');
  else
    next = await setEnrollmentWake(tx, row, enrollmentTimer(row, DAY), {
      kind: 'enrollment',
      reason: 'timer',
    });
  await logEnrollmentRun(tx, runId, row.id, 'none', next);
}

/** Fences in-flight work after the enrollment row has been locked or ended. */
export async function fenceEnrollmentRuns(tx: Tx, id: string, code: string, restore = false) {
  const rows = await tx<{ id: string }[]>`
    update routine_runs set status=case when started_at is null then 'discarded' else 'stopped' end,
      code=${code},finished_at=clock_timestamp(),lease_owner=null,lease_until=null,fence=fence+1,
      input=nullif(input-'triggerRecord','{}'::jsonb)
    where enrollment_id=${id} and status in ('queued','running','waiting') returning id`;
  for (const run of rows) await settleEnrollmentRun(tx, run.id, restore);
  return rows.map((run) => run.id);
}
