import type { Tx } from '../db/tx.js';
import type { JobLease } from '../job-runtime/types.js';
import { directAttachments } from '../memory/events.js';
import type { CompiledSchema } from '../schema/compiled.js';

/**
 * An event's text, bounded so a transcript cannot fill the runner response:
 * an event delivered to this job, or any event linked to the job's focus
 * record (jobs-upgrade §9.1).
 */
export async function readJobEventContent(
  tx: Tx,
  lease: JobLease,
  schema: CompiledSchema,
  typeId: string,
  eventId: string,
) {
  const [fenced] = await tx<
    { active: boolean }[]
  >`select current_setting('app.job_fence_active', true)='1' as active`;
  const focus = tx`(select focus_record_id from jobs where workspace_id=${lease.workspaceId} and id=${lease.jobId})`;
  const [row] = await tx<{ content: string }[]>`
    select left(b.body,16000) as content from event_bodies b
    join records r on r.workspace_id=b.workspace_id and r.id=b.event_id
    where b.workspace_id=${lease.workspaceId} and b.event_id=${eventId}
      and r.object_type_id=${typeId} and r.deleted_at is null and r.private_to_user is null
      and (${fenced?.active === true} or exists (
        select 1 from job_inbox i where i.workspace_id=b.workspace_id and i.job_id=${lease.jobId}
          and (i.run_id=${lease.runId} or i.handled_at is not null)
          and ((i.kind='reply' and i.payload->>'eventId'=b.event_id::text)
            or (i.kind='call' and i.payload->>'eventId'=b.event_id::text)
            or (i.kind='event' and i.payload->>'recordId'=b.event_id::text)
            or (i.kind='start' and i.payload->>'eventId'=b.event_id::text))
      ) or b.event_id in (
        select d.event_id from ${directAttachments(tx, schema, lease.workspaceId, focus, undefined, [typeId])} d
      ))`;
  return row?.content ?? null;
}
