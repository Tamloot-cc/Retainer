import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { notFound } from '../errors.js';

type RoutineRetirementBlockers = {
  activeRoutines: number;
  enabledSchedules: number;
  parkedRoutines: number;
  extensionLinkedRoutines: number;
  proposedVersions: number;
  pendingRuns: number;
  liveEnrollments: number;
  openQuestions: number;
  pendingRoutineTasks: number;
  pendingExtensionChildren: number;
  pendingActionReviews: number;
  pendingBuildReviews: number;
};

/** Readiness for one workspace at a single DB snapshot. Recheck after legacy admission is closed. */
export function routineRetirementReadiness(sql: Sql, workspaceId: string) {
  return inWorkspace(sql, workspaceId, async (tx) => {
    const [blockers] = await tx<RoutineRetirementBlockers[]>`
      select
        (select count(*)::int from routines r where r.workspace_id=w.id and r.status='active') as "activeRoutines",
        (select count(*)::int from routines r
          left join routine_versions v on v.id=r.active_version_id and v.workspace_id=w.id
          left join routine_sources s on s.id=v.source_id and s.workspace_id=w.id
          where r.workspace_id=w.id and r.status='active'
            and (r.next_fire_at is not null or s.manifest #>> '{when,kind}'='schedule')) as "enabledSchedules",
        (select count(*)::int from routines r where r.workspace_id=w.id
          and r.active_version_id is not null and r.status in ('paused','needs_attention')) as "parkedRoutines",
        (select count(distinct r.id)::int from routines r
          join routine_versions v on v.routine_id=r.id and v.workspace_id=r.workspace_id
          where r.workspace_id=w.id and r.status<>'archived' and v.tool_contracts<>'{}'::jsonb
            and (v.id=r.active_version_id or v.state='proposed')) as "extensionLinkedRoutines",
        (select count(*)::int from routine_versions v
          join routines r on r.id=v.routine_id and r.workspace_id=v.workspace_id
          where v.workspace_id=w.id and r.status<>'archived' and v.state='proposed') as "proposedVersions",
        (select count(*)::int from routine_runs r where r.workspace_id=w.id
          and r.status in ('held','queued','running','waiting')) as "pendingRuns",
        (select count(*)::int from routine_enrollments e where e.workspace_id=w.id
          and e.status in ('active','asking','stuck')) as "liveEnrollments",
        (select count(*)::int from agent_requests q where q.workspace_id=w.id
          and q.enrollment_id is not null and q.closed_at is null) as "openQuestions",
        (select count(*)::int from agent_tasks t where t.workspace_id=w.id
          and t.caller_kind='routine' and t.state in ('staged','queued','running')) as "pendingRoutineTasks",
        (select count(*)::int from extension_jobs j where j.workspace_id=w.id
          and j.caller_run_id is not null and j.status in ('queued','running','waiting')) as "pendingExtensionChildren",
        (select count(*)::int from routine_actions a where a.workspace_id=w.id
          and a.receipt is null and a.expires_at>statement_timestamp()) as "pendingActionReviews",
        (select count(distinct d.series_id)::int from feature_build_drafts d
          join feature_build_drafts s on s.id=d.series_id and s.workspace_id=d.workspace_id
          left join agent_sessions chat on chat.id=d.chat_id and chat.workspace_id=d.workspace_id
          where d.workspace_id=w.id and d.feature='routine' and d.expires_at>statement_timestamp()
            and d.definition is not null and s.receipt is null
            and (d.chat_id is null or chat.status='open')) as "pendingBuildReviews"
      from workspaces w where w.id=${workspaceId}`;
    if (!blockers) throw notFound('workspace');
    return { ready: Object.values(blockers).every((count) => count === 0), blockers };
  });
}
