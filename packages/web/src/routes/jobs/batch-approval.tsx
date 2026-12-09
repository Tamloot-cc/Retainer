import type { JobBulkStartReceipt, PreparedJobBatch } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Button, Notice } from '../../ui/index.js';
import { JobApproval } from './approval.js';

export function JobBatchApproval({
  evidence,
  pending,
  error,
  onStart,
  cancel,
}: {
  evidence: PreparedJobBatch;
  pending: boolean;
  error: Error | null;
  onStart: () => void;
  cancel?: ReactNode;
}) {
  const count = evidence.records.length;
  return (
    <JobApproval
      details={{
        title: count === 1 ? 'Start this job' : `Start ${count} jobs`,
        goal: evidence.goal,
        completion: evidence.completionCriteria,
        ...(evidence.instructions ? { instructions: evidence.instructions } : {}),
        member: evidence.member.name,
        ...(evidence.accounts.length
          ? { account: evidence.accounts.map(({ label }) => label).join(', ') }
          : {}),
        permissions: evidence.permissions,
        limits: {
          runs: evidence.limits.maxRuns,
          days: evidence.limits.maxDays,
          sends: evidence.limits.maxSends,
        },
      }}
      records={evidence.records}
      input={evidence.input}
      {...(error ? { error: error.message } : {})}
      actions={
        <>
          {cancel}
          <Button type="button" disabled={pending} onClick={onStart}>
            {pending ? 'Starting…' : count === 1 ? 'Start job' : `Start ${count} jobs`}
          </Button>
        </>
      }
    />
  );
}

export function JobBatchStarted({
  receipt,
  records = [],
}: {
  receipt: JobBulkStartReceipt;
  records?: PreparedJobBatch['records'];
}) {
  return (
    <>
      <Notice>
        {receipt.items.length === 1 ? 'Job started' : `${receipt.items.length} jobs started`}
      </Notice>
      <ul className="space-y-1 text-sm">
        {receipt.items.map(({ jobId, recordId }) => (
          <li key={jobId}>
            <Link className="underline" to="/jobs/$jobId" params={{ jobId }}>
              {records.find(({ id }) => id === recordId)?.label ?? 'Open job'}
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
