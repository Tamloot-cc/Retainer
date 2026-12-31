import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import type { RunBinding } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { actionOperation } from './actions.js';
import { admitJob, lockJobAdmission } from './authority.js';
import { lockJob, staleLease } from './state.js';
import type { AssignmentLease, JobAction } from './types.js';

const calendarMutations = new Set([
  'google_calendar_create_event',
  'google_calendar_update_event',
  'google_calendar_cancel_event',
]);

/** Gmail records its submission at the provider boundary, after reserving the thread. */
export async function extensionJobAction(tx: Tx, workspaceId: string, extensionJobId: string) {
  const [action] = await tx<
    JobAction[]
  >`select * from assignment_actions where workspace_id=${workspaceId}
    and extension_job_id=${extensionJobId} and kind='tool' and operation<>'gmail_send_email'`;
  if (!action) return undefined;
  if (!action.dispatch_run_id || !action.dispatch_fence) throw staleLease();
  const lease: AssignmentLease = {
    workspaceId,
    jobId: action.assignment_id,
    runId: action.dispatch_run_id,
    fence: action.dispatch_fence,
  };
  return { action, lease };
}

export async function lockExtensionJobParent(tx: Tx, lease: AssignmentLease) {
  await lockJobAdmission(tx, lease, { settleChild: true });
  await lockJob(tx, lease.workspaceId, lease.jobId);
}

export async function admitExtensionJob(tx: Tx, workspaceId: string, extensionJobId: string) {
  const parent = await extensionJobAction(tx, workspaceId, extensionJobId);
  if (!parent) return;
  await admitJob(tx, parent.lease, actionOperation(parent.action));
  const [live] = await tx`select 1 from assignment_actions where id=${parent.action.id}
    and dispatch_state='submitted' and status='pending'`;
  if (!live) throw staleLease();
}

/** A submitted Calendar child may finish forming its receipt after its parent stops. */
export async function admitCalendarCopyReceipt(tx: Tx, workspaceId: string, run: RunBinding) {
  const parent = await extensionJobAction(tx, workspaceId, run.jobId);
  if (parent) {
    await lockExtensionJobParent(tx, parent.lease);
    const action = (await extensionJobAction(tx, workspaceId, run.jobId))?.action;
    const account = action?.account_binding;
    if (
      run.registrationId === GOOGLE_CALENDAR_REGISTRATION_ID &&
      run.scopes.includes('write') &&
      action?.dispatch_state === 'submitted' &&
      calendarMutations.has(action.operation) &&
      (action.status === 'pending' || action.status === 'unknown') &&
      account?.registrationId === run.registrationId &&
      account.installationId === run.installationId &&
      account.connectionId === run.connectionId &&
      account.generation === run.connectionGeneration
    )
      return;
  }
  throw staleLease();
}

export function extensionJobFenced(error: unknown) {
  return (
    error instanceof AppError &&
    [
      'stale_lease',
      'job_authority_lost',
      'job_operation_forbidden',
      'job_capability_unavailable',
    ].includes(error.code)
  );
}
