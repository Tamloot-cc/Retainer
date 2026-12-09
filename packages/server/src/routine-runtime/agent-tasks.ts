import { cancelRunTasks } from '../db/agent-cancellation.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, type Tx } from '../db/tx.js';
import { lockEnrollmentRun, settleEnrollmentRun } from './enrollments.js';

/** Routine pause and task completion take the enrollment, then the run, then the agent session. */
export async function lockRoutineTaskParent(tx: Tx, runId: string) {
  await lockEnrollmentRun(tx, runId);
  await tx`select id from routine_runs where id = ${runId} for update`;
}

/** A legacy routine replays from the start only when this task still owns its parked effect. */
export async function settleRoutineTaskAnswer(
  tx: Tx,
  runId: string,
  position: number,
  sessionId: string,
  result: { status: 'completed'; answer: unknown } | { status: 'failed'; code: string },
) {
  const output =
    result.status === 'completed'
      ? jsonValue(result.answer ?? null)
      : { error: `the agent task ended as ${result.code}` };
  const code = result.status === 'failed' ? result.code : null;
  const stored = await tx`
    update routine_run_results x set state = ${result.status === 'completed' ? 'done' : 'failed'},
      result = ${tx.json(output)}, code = ${code}, updated_at = clock_timestamp()
    from routine_runs r
    where x.run_id = ${runId} and x.position = ${position}
      and x.agent_task_id = ${sessionId} and x.state = 'started'
      and r.id = x.run_id and r.status = 'waiting'
    returning x.run_id`;
  if (stored.length > 0)
    await tx`update routine_runs set status = 'queued', code = null, attempt = 1,
      lease_owner = null, lease_until = null, available_at = clock_timestamp(), updated_at = clock_timestamp()
      where id = ${runId} and status = 'waiting'`;
}

/** Expire legacy parents separately from extension and Jobs task lifecycles. */
export async function expireRoutineTaskWaits(sql: Sql, workspace: string) {
  await inWorkspace(sql, workspace, async (tx) => {
    const runs = await tx<{ id: string }[]>`
      update routine_runs set status = 'expired', code = 'run_expired', fence = fence + 1,
        finished_at = clock_timestamp(), lease_owner = null, lease_until = null,
        input = nullif(input - 'triggerRecord', '{}'::jsonb)
      where status = 'waiting' and expires_at <= clock_timestamp() and enrollment_id is null
      returning id`;
    await cancelRunTasks(
      tx,
      runs.map((run) => run.id),
      'run_expired',
    );
  });
  const enrollments = await inWorkspace(
    sql,
    workspace,
    (tx) => tx<{ id: string }[]>`
    select id from routine_runs where status='waiting' and expires_at<=clock_timestamp()
      and enrollment_id is not null order by expires_at limit 100`,
  );
  for (const { id } of enrollments) {
    await inWorkspace(sql, workspace, async (tx) => {
      await lockEnrollmentRun(tx, id);
      const [expired] =
        await tx`update routine_runs set status='expired',code='run_expired',fence=fence+1,
        finished_at=clock_timestamp(),lease_owner=null,lease_until=null,input=nullif(input-'triggerRecord','{}'::jsonb)
        where id=${id} and status='waiting' and expires_at<=clock_timestamp() returning id`;
      if (!expired) return;
      await settleEnrollmentRun(tx, id);
      await cancelRunTasks(tx, [id], 'run_expired');
    });
  }
}
