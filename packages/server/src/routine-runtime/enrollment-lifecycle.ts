import { cancelRunTasks } from '../db/agent-cancellation.js';
import type { Tx } from '../db/tx.js';
import { endEnrollment, fenceEnrollmentRuns, liveEnrollment } from './enrollments.js';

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
  const runs: string[] = [];
  for (const row of rows) {
    if (!pause) await endEnrollment(tx, row.id, 'stopped', code);
    runs.push(...(await fenceEnrollmentRuns(tx, row.id, code, pause)));
  }
  await cancelRunTasks(tx, runs, pause ? 'routine_paused' : code);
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
  const runs: string[] = [];
  for (const row of rows) {
    await endEnrollment(tx, row.id, 'stopped', 'record_gone');
    runs.push(...(await fenceEnrollmentRuns(tx, row.id, 'record_gone')));
  }
  await cancelRunTasks(tx, runs, 'record_gone');
}

export async function moveEnrollments(tx: Tx, from: string, to: string) {
  await lockRecordEnrollments(tx, [from, to]);
  const rows = await tx<{ id: string; conflict: boolean }[]>`
    select e.id,e.status ${liveEnrollment(tx)} and exists (
      select 1 from routine_enrollments s where s.record_id=${to}
        and s.routine_id=e.routine_id and s.status ${liveEnrollment(tx)}
    ) as conflict
    from routine_enrollments e where e.record_id=${from} order by e.id for no key update`;
  const runs: string[] = [];
  for (const { id, conflict } of rows) {
    if (conflict) {
      await endEnrollment(tx, id, 'stopped', 'merged');
      runs.push(...(await fenceEnrollmentRuns(tx, id, 'merged')));
    }
    await tx`update routine_enrollments set record_id=${to} where id=${id}`;
    await tx`update agent_requests set record_id=${to} where enrollment_id=${id}`;
  }
  await cancelRunTasks(tx, runs, 'merged');
}
