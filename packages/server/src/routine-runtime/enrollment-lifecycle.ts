import { cancelRunTasks } from '../db/agent-cancellation.js';
import type { Tx } from '../db/tx.js';
import { endEnrollment, fenceEnrollmentRuns, liveEnrollment } from './enrollments.js';

/**
 * Ends each enrollment before fencing its runs, so settling sees it ended and
 * arms no timer, then cancels those runs' agent tasks once. The caller holds
 * the routine row and the enrollments' rows, locked in ID order.
 */
export async function stopEnrollments(
  tx: Tx,
  ids: readonly string[],
  status: 'stopped' | 'expired',
  code: string,
) {
  const runs: string[] = [];
  for (const id of ids) {
    await endEnrollment(tx, id, status, code);
    runs.push(...(await fenceEnrollmentRuns(tx, id, code)));
  }
  await cancelRunTasks(tx, runs, code);
}

/** The caller holds the routine row. Lock all affected enrollments before their runs. */
export async function closeRoutineEnrollments(
  tx: Tx,
  routineId: string,
  code: string,
  pause: boolean,
) {
  const rows = await tx<{ id: string }[]>`
    select id from routine_enrollments e where e.routine_id=${routineId}
      and (e.status ${liveEnrollment(tx)} or exists(
        select 1 from routine_runs r where r.enrollment_id=e.id and r.status in ('queued','running','waiting')
      ))
    order by e.id for no key update`;
  if (!pause)
    return stopEnrollments(
      tx,
      rows.map((row) => row.id),
      'stopped',
      code,
    );
  // A pause ends nothing: each stopped run gives its wake-up back.
  const runs: string[] = [];
  for (const row of rows) runs.push(...(await fenceEnrollmentRuns(tx, row.id, code, true)));
  await cancelRunTasks(tx, runs, 'routine_paused');
}

/** Record mutations already hold all affected record locks in ID order. */
async function lockRecordEnrollments(tx: Tx, ids: readonly string[]) {
  await tx`select r.id from routines r where exists (
      select 1 from routine_enrollments e where e.routine_id=r.id and e.record_id=any(${[...ids]}::uuid[])
    ) order by r.id for no key update`;
}

export async function stopDeletedEnrollments(tx: Tx, ids: readonly string[]) {
  if (ids.length === 0) return;
  await lockRecordEnrollments(tx, ids);
  const rows = await tx<{ id: string }[]>`
    select id from routine_enrollments where record_id=any(${[...ids]}::uuid[])
      and status ${liveEnrollment(tx)} order by id for no key update`;
  await stopEnrollments(
    tx,
    rows.map((row) => row.id),
    'stopped',
    'record_gone',
  );
}

export async function moveEnrollments(tx: Tx, from: string, to: string) {
  await lockRecordEnrollments(tx, [from, to]);
  const rows = await tx<{ id: string; conflict: boolean; exact: boolean }[]>`
    select e.id,(e.status ${liveEnrollment(tx)} and
      ((e.run_count=0 and e.reviewed_start_version_id is not null) or exists (
        select 1 from routine_runs r where r.enrollment_id=e.id and r.exact_record
          and r.status in ('queued','running','waiting','held')))) as exact,e.status ${liveEnrollment(tx)} and exists (
      select 1 from routine_enrollments s where s.record_id=${to}
        and s.routine_id=e.routine_id and s.status ${liveEnrollment(tx)}
    ) as conflict
    from routine_enrollments e where e.record_id=${from} order by e.id for no key update`;
  const runs: string[] = [];
  for (const { id, conflict, exact } of rows) {
    if (exact) {
      await stopEnrollments(tx, [id], 'stopped', 'reviewed_target_changed');
      continue;
    }
    if (conflict) {
      await endEnrollment(tx, id, 'stopped', 'merged');
      runs.push(...(await fenceEnrollmentRuns(tx, id, 'merged')));
    }
    await tx`update routine_enrollments set record_id=${to} where id=${id}`;
    await tx`update agent_requests set record_id=${to} where enrollment_id=${id}`;
  }
  await cancelRunTasks(tx, runs, 'merged');
}
