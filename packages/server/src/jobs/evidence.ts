import type { Tx } from '../db/tx.js';
import type { JobLease } from '../job-runtime/types.js';

/** The admitted event itself, bounded so a transcript cannot fill the runner response. */
export async function readJobEventContent(
  tx: Tx,
  lease: JobLease,
  typeId: string,
  eventId: string,
) {
  const [row] = await tx<{ content: string }[]>`
    select left(b.body,16000) as content from event_bodies b
    join records r on r.workspace_id=b.workspace_id and r.id=b.event_id
    where b.workspace_id=${lease.workspaceId} and b.event_id=${eventId}
      and r.object_type_id=${typeId} and r.deleted_at is null and r.private_to_user is null
      and exists (
        select 1 from job_inbox i where i.workspace_id=b.workspace_id and i.job_id=${lease.jobId}
          and (i.run_id=${lease.runId} or i.handled_at is not null)
          and ((i.kind='reply' and i.payload->>'eventId'=b.event_id::text)
            or (i.kind='event' and i.payload->>'recordId'=b.event_id::text))
      )`;
  return row?.content ?? null;
}
