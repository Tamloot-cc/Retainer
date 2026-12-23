import type { Sql } from '../../src/db/client.js';

/** The voice agents and plans each open setup records as live, beside the ones that are published. */
export const liveSetupParts = (sql: Sql) => sql<
  { id: string; recorded: Record<string, boolean>; published: Record<string, boolean> }[]
>`select a.id,
    jsonb_build_object('voice',coalesce(a.progress#>>'{voice,state}'='live',false),
      'plan',coalesce(a.progress#>>'{plan,state}'='live',false)) as recorded,
    jsonb_build_object('voice',p.published_version_id is not null,
      'plan',d.started_job_id is not null or (v.approved_at is not null
        and jsonb_array_length(d.proposed_triggers)<=
          (select count(*) from jsonb_object_keys(d.applied_triggers)))) as published
  from automation_requests a
  left join voice_agent_proposals p on p.workspace_id=a.workspace_id
    and p.id::text=a.voice_receipt->>'revision'
  left join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
  left join job_plan_versions v on v.workspace_id=d.workspace_id and v.id=d.version_id
  where a.journey and a.cancelled_at is null`;
