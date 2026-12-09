import type { JobBulkStartReceipt, PreparedJobBatch } from '@retainer/shared';
import { useQueries } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { JobApproval } from './approval.js';
import { jobsKey } from './list.js';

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
        ...(evidence.source ? { source: evidence.source } : {}),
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
  const { session } = useWorkspace();
  const labels = new Map(records.map(({ id, label }) => [id, label]));
  const missing = receipt.items.filter(({ recordId }) => !labels.has(recordId));
  const jobs = useQueries({
    queries: missing.map(({ jobId }) => ({
      queryKey: [...jobsKey(session.workspace.id), jobId],
      queryFn: ({ signal }) => api.job(jobId, signal),
    })),
  });
  for (const [index, result] of jobs.entries()) {
    const recordId = missing[index]?.recordId;
    if (recordId && result.data?.focus) labels.set(recordId, result.data.focus.label);
  }
  return (
    <>
      <Notice>
        {receipt.items.length === 1 ? 'Job started' : `${receipt.items.length} jobs started`}
      </Notice>
      <ul className="space-y-1 text-sm">
        {receipt.items.map(({ jobId, recordId }, index) => (
          <li key={jobId}>
            <Link className="underline" to="/jobs/$jobId" params={{ jobId }}>
              {labels.get(recordId) ??
                (receipt.items.length === 1 ? 'Open job' : `Open job ${index + 1}`)}
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
