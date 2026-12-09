import type { JobBulkReview } from '@retainer/shared';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Notice } from '../../ui/index.js';
import { QueryError } from '../state.js';
import { JobBatchApproval, JobBatchStarted } from './batch-approval.js';
import { jobsKey } from './list.js';

export function JobBulkReviewCard({ planId, reviewId }: { planId: string; reviewId: string }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = jobsKey(session.workspace.id);
  const reviewKey = [...key, 'bulk-review', planId, reviewId];
  const review = useQuery({
    queryKey: reviewKey,
    queryFn: ({ signal }) => api.jobBulkReview(planId, reviewId, signal),
    retry: false,
  });
  const selection = review.data?.status === 'pending' ? review.data.input : undefined;
  const writable = canMutate(session);
  const approval = useQuery({
    queryKey: [...reviewKey, 'approval'],
    queryFn:
      selection && writable
        ? ({ signal }) => api.prepareJobBulkStart(planId, selection, signal)
        : skipToken,
    retry: false,
  });
  const confirm = useMutation({
    mutationFn: (proof: string) => api.confirmJobBulkReview(planId, reviewId, proof),
    onSuccess: (receipt) => {
      client.setQueryData<JobBulkReview>(reviewKey, (current) =>
        current ? { ...current, status: 'confirmed', receipt } : undefined,
      );
      void client.invalidateQueries({ queryKey: key });
    },
  });
  if (review.error) return <QueryError error={review.error} retry={() => void review.refetch()} />;
  if (!review.data) return <Notice>Loading the job review…</Notice>;
  if (review.data.receipt)
    return <JobBatchStarted receipt={review.data.receipt} records={approval.data?.records ?? []} />;
  if (review.data.status === 'expired')
    return <Notice>This job review expired. Prepare a new review to start it.</Notice>;
  if (!writable) return <Notice>A workspace member with write access can start these jobs.</Notice>;
  if (approval.error)
    return <QueryError error={approval.error} retry={() => void approval.refetch()} />;
  const evidence = approval.data;
  if (!evidence) return <Notice>Preparing the job review…</Notice>;
  return (
    <JobBatchApproval
      evidence={evidence}
      pending={confirm.isPending || approval.isFetching || review.isFetching}
      error={confirm.error}
      onStart={() => confirm.mutate(evidence.approvalProof)}
      cancel={
        <Link
          to="/jobs/plans/$planId"
          params={{ planId }}
          search={{ bulkReview: undefined, version: undefined }}
        >
          View plan
        </Link>
      }
    />
  );
}
