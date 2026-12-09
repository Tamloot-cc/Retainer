import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { admitJob, lockJobAdmission } from './authority.js';
import { lockJob, staleLease } from './state.js';
import type { JobAction, JobLease } from './types.js';

/** Gmail records its submission at the provider boundary, after reserving the thread. */
export async function extensionJobAction(tx: Tx, workspaceId: string, extensionJobId: string) {
  const [action] = await tx<JobAction[]>`select * from job_actions where workspace_id=${workspaceId}
    and extension_job_id=${extensionJobId} and kind='tool' and operation<>'gmail_send_email'`;
  if (!action) return undefined;
  if (!action.dispatch_run_id || !action.dispatch_fence) throw staleLease();
  const lease: JobLease = {
    workspaceId,
    jobId: action.job_id,
    runId: action.dispatch_run_id,
    fence: action.dispatch_fence,
  };
  return { action, lease };
}

export async function lockExtensionJobParent(tx: Tx, lease: JobLease) {
  await lockJobAdmission(tx, lease);
  await lockJob(tx, lease.workspaceId, lease.jobId);
}

export async function admitExtensionJob(tx: Tx, workspaceId: string, extensionJobId: string) {
  const parent = await extensionJobAction(tx, workspaceId, extensionJobId);
  if (!parent) return;
  await admitJob(tx, parent.lease, { kind: 'tool', operation: parent.action.operation });
  const [live] = await tx`select 1 from job_actions where id=${parent.action.id}
    and dispatch_state='submitted' and status='pending'`;
  if (!live) throw staleLease();
}

export function extensionJobFenced(error: unknown) {
  return (
    error instanceof AppError &&
    ['stale_lease', 'job_authority_lost', 'job_operation_forbidden'].includes(error.code)
  );
}
