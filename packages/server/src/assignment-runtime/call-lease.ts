import { jsonValue, type Tx } from '../db/tx.js';
import { refuseReserved } from './actions.js';
import {
  abandonDispatches,
  MAX_ATTEMPTS,
  openRun,
  REPORT_GRACE_MS,
  restartLastDay,
} from './state.js';
import type { AssignmentLease, JobAction, JobAuthority, JobRun, JobView } from './types.js';

/**
 * A phone call's own lease beside an assignment's runs (agents-rebuild-step-3
 * §6.4): what is asked for on the line is carried out under it, by the member,
 * version and accounts the call was admitted with. While it is there the
 * assignment is on the line and no run of it starts. Whoever ends the call ends
 * the lease, however long that takes, so its times only bound its effects.
 */
export type CallLease = {
  versionId: string;
  authority: JobAuthority;
  /** Whom the call reaches, as sends name them. Nothing is sent to them meanwhile. */
  targets: readonly string[];
  /** Until when the line can ask for anything. */
  until: Date;
  /** What led to the call, for the effects it has. */
  cause?: readonly string[];
  causeDepth?: number;
};

/** Puts an assignment on the line. The caller holds the job and knows it is on no other call. */
export async function openCallLease(
  tx: Tx,
  job: JobView,
  call: CallLease,
): Promise<AssignmentLease> {
  const [run] = await tx<{ id: string; fence: string }[]>`
    insert into assignment_runs(workspace_id,assignment_id,kind,number,version_id,authority,targets,state,
      lease_until,effects_until,retry_until,available_at,claimed_at,cause,cause_depth)
    select ${job.workspace_id},${job.id},'call',coalesce(max(number),0)+1,${call.versionId},
      ${tx.json(jsonValue(call.authority))},${[...call.targets]}::text[],'leased',${call.until},
      ${call.until},${call.until},clock_timestamp(),clock_timestamp(),
      ${tx.json([...(call.cause ?? [])])},${call.causeDepth ?? 0}
    from assignment_runs where workspace_id=${job.workspace_id} and assignment_id=${job.id} and kind='call'
    returning id,fence::text as fence`;
  if (!run) throw new Error('a call lease insert returned no row');
  return { workspaceId: job.workspace_id, jobId: job.id, runId: run.id, fence: run.fence };
}

/** The line was picked up, so its times start now. */
export async function extendCallLease(tx: Tx, workspaceId: string, runId: string, until: Date) {
  await tx`update assignment_runs set lease_until=${until},effects_until=${until},retry_until=${until}
    where workspace_id=${workspaceId} and id=${runId} and kind='call' and state='leased'`;
}

/**
 * The call is over. A request that never left does not happen any more. A
 * function that still runs is left for the next run, which carries it on with
 * its saved steps. The caller holds the job, and appends the event after this.
 */
export async function endCallLease(tx: Tx, job: JobView, runId: string) {
  const [run] = await tx<
    JobRun[]
  >`select * from assignment_runs where workspace_id=${job.workspace_id}
    and assignment_id=${job.id} and id=${runId} and kind='call' and state='leased' for update`;
  if (!run) return false;
  await abandonDispatches(tx, run);
  const waiting = await tx<JobAction[]>`select * from assignment_actions
    where workspace_id=${job.workspace_id} and assignment_id=${job.id} and first_run_id=${run.id}
      and decision_id is not null and status='pending' and dispatch_state='reserved'
    order by id for update`;
  for (const action of waiting) await refuseReserved(tx, action, 'call_ended');
  await tx`update assignment_runs set state='settled',lease_until=null,effects_until=null,
    finished_at=clock_timestamp() where id=${run.id}`;
  if (!job.final_due_at) return true;
  // Its last run came and went during the call: it gets another, once, which reads what was said.
  // One that failed could not go on meanwhile, so it has its time and a try again.
  const last = await openRun(tx, job);
  if (last)
    await tx`update assignment_runs set attempt=least(attempt,${MAX_ATTEMPTS - 1}),
      retry_until=greatest(retry_until,clock_timestamp()
        +make_interval(secs=>${job.limits.runSeconds + REPORT_GRACE_MS / 1000})) where id=${last.id}`;
  else await restartLastDay(tx, job);
  return true;
}
