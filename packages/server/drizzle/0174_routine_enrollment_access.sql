GRANT SELECT, INSERT, UPDATE, DELETE ON public.routine_enrollments, public.routine_enrollment_log, public.agent_requests TO retainer_app;
--> statement-breakpoint
CREATE FUNCTION public.retainer_routine_enrollments_due(batch_limit integer)
RETURNS TABLE(workspace_id uuid, routine_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT e.workspace_id, e.routine_id
  FROM public.routine_enrollments e
  JOIN public.routines r ON r.id=e.routine_id
  JOIN public.workspaces w ON w.id=e.workspace_id AND w.deletion_scheduled_at IS NULL
  WHERE (e.status IN ('active','asking','stuck') AND e.expires_at <= statement_timestamp())
    OR (r.status='active' AND e.status IN ('active','asking') AND e.wake_at <= statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM public.routine_runs x WHERE x.enrollment_id=e.id AND x.status IN ('queued','running','waiting'))
      AND ((e.wake->>'reason'='start' AND e.run_count=0) OR
        (SELECT count(*) FROM public.routine_runs x WHERE x.routine_id=r.id AND x.mode='run'
          AND x.trigger_kind<>'manual' AND NOT x.enrollment_start
          AND x.created_at>statement_timestamp()-interval '1 hour')<200))
  GROUP BY e.workspace_id, e.routine_id
  ORDER BY min(CASE WHEN e.expires_at <= statement_timestamp() THEN e.expires_at ELSE e.wake_at END), e.routine_id
  LIMIT least(greatest(batch_limit,1),1000)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_routine_enrollments_due(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_routine_enrollments_due(integer) TO retainer_executor;
