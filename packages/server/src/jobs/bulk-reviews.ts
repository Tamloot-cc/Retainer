import type {
  JobBulkPrepareInput,
  JobBulkReview,
  JobBulkReviewLink,
  JobBulkStartReceipt,
} from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { notFound } from '../errors.js';

type Row = {
  id: string;
  slug: string;
  plan_id: string;
  version_id: string;
  input: JobBulkPrepareInput;
  receipt: JobBulkStartReceipt | null;
  expires_at: Date;
  expired: boolean;
};

type LinkRow = Pick<Row, 'id' | 'slug' | 'plan_id' | 'version_id'>;

function link(row: LinkRow): JobBulkReviewLink {
  return {
    reviewId: row.id,
    planId: row.plan_id,
    versionId: row.version_id,
    path: `/app/w/${encodeURIComponent(row.slug)}/jobs/plans/${row.plan_id}?bulkReview=${row.id}`,
  };
}

export async function saveBulkReview(
  tx: Tx,
  workspaceId: string,
  requesterId: string,
  planId: string,
  input: JobBulkPrepareInput,
) {
  const [row] = await tx<LinkRow[]>`
    insert into job_bulk_reviews(workspace_id,plan_id,version_id,requester_id,input)
    values(${workspaceId},${planId},${input.expectedVersionId},${requesterId},${tx.json(input)})
    returning id,plan_id,version_id,(select slug from workspaces where id=${workspaceId}) as slug`;
  if (!row) throw new Error('job bulk review insert returned no row');
  return link(row);
}

export async function loadBulkReview(
  tx: Tx,
  workspaceId: string,
  requesterId: string,
  planId: string,
  id: string,
  lock = false,
): Promise<JobBulkReview> {
  const [row] = await tx<Row[]>`
    select r.*,w.slug,r.expires_at<=clock_timestamp() as expired from job_bulk_reviews r
    join workspaces w on w.id=r.workspace_id
    where r.workspace_id=${workspaceId} and r.plan_id=${planId} and r.id=${id} and r.requester_id=${requesterId}
    ${lock ? tx`for update of r` : tx``}`;
  if (!row) throw notFound('job bulk review');
  return {
    ...link(row),
    input: row.input,
    expiresAt: row.expires_at.toISOString(),
    status: row.receipt ? 'confirmed' : row.expired ? 'expired' : 'pending',
    receipt: row.receipt,
  };
}

export async function confirmBulkReviewReceipt(
  tx: Tx,
  workspaceId: string,
  id: string,
  result: JobBulkStartReceipt,
) {
  await tx`update job_bulk_reviews set receipt=${tx.json(result)}
    where workspace_id=${workspaceId} and id=${id}`;
}

export async function closeBulkReview(tx: Tx, workspaceId: string, id: string) {
  await tx`update job_bulk_reviews set expires_at=clock_timestamp()
    where workspace_id=${workspaceId} and id=${id}`;
}
