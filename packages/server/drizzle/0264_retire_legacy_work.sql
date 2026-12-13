-- Retire pending side effects before dropping their caller and lease checks.
UPDATE extension_attempts AS attempt SET status='cancelled', code='caller_stopped', finished_at=now()
FROM extension_jobs AS job
WHERE attempt.workspace_id = job.workspace_id AND attempt.job_id = job.id AND attempt.finished_at IS NULL
  AND job.caller_run_id IS NOT NULL AND job.status IN ('queued','running','waiting');
--> statement-breakpoint
UPDATE extension_jobs SET status='cancelled', code='caller_stopped',
  lease_owner=null, lease_until=null, run_until=null, updated_at=now()
WHERE caller_run_id IS NOT NULL AND status IN ('queued','running','waiting');
--> statement-breakpoint
-- Erase Routine tool payloads before dropping the caller used to expire them.
UPDATE extension_jobs SET input='{}'::jsonb, input_hash='', output=null WHERE caller_run_id IS NOT NULL;
--> statement-breakpoint
DELETE FROM agent_sessions WHERE kind='task' AND id IN
  (SELECT session_id FROM agent_tasks WHERE caller_kind='routine');
--> statement-breakpoint
DELETE FROM ai_usage WHERE kind='routine';
--> statement-breakpoint
DELETE FROM model_calls WHERE owner_kind='routine';
--> statement-breakpoint
DELETE FROM feature_build_drafts WHERE feature='routine';
--> statement-breakpoint
DELETE FROM feature_activity WHERE feature='routine';
--> statement-breakpoint
DROP FUNCTION public.retainer_routine_runs_due(integer),
  public.retainer_routine_retention_due(integer),
  public.retainer_routine_schedules_due(integer),
  public.retainer_routine_changes_due(integer),
  public.retainer_routine_record_busy(uuid,uuid,uuid),
  public.retainer_routine_enrollments_due(integer),
  public.retainer_prune_routine_actions();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_agent_maintenance_due(batch_limit integer)
 RETURNS TABLE(workspace_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT DISTINCT x.workspace_id FROM (
    SELECT t.workspace_id FROM public.agent_turns t
    WHERE t.status = 'running' AND t.deadline <= now() - interval '60 seconds'
    UNION ALL
    SELECT k.workspace_id FROM public.agent_stream_tokens k WHERE k.expires_at <= now()
    UNION ALL
    SELECT s.workspace_id FROM public.agent_sessions s
    WHERE s.kind = 'task' AND s.last_active_at <= now() - interval '7 days'
      AND NOT EXISTS (SELECT 1 FROM public.agent_turns t WHERE t.session_id = s.id AND t.status = 'running')
    UNION ALL
    SELECT s.workspace_id FROM public.agent_sessions s
    WHERE s.status = 'deleted'
      AND NOT EXISTS (SELECT 1 FROM public.agent_turns t WHERE t.session_id = s.id
        AND t.stopped_at IS NULL AND t.deadline + interval '60 seconds' > now())
    UNION ALL
    SELECT k.workspace_id FROM public.agent_tasks k
    WHERE k.state IN ('staged', 'queued', 'running') AND k.expires_at <= now()
    UNION ALL
    SELECT k.workspace_id FROM public.agent_tasks k
    WHERE k.state = 'running' AND k.lease_until <= now() AND k.attempts >= 3
  ) x
  LIMIT least(greatest(batch_limit, 1), 1000)
$function$;
