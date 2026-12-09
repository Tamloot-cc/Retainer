-- Jobs uses the runtime role and discovers only due workspace identifiers.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.job_plans, public.job_plan_versions,
  public.job_triggers, public.job_trigger_occurrences, public.jobs, public.job_runs,
  public.job_delivery_receipts, public.job_inbox, public.job_actions, public.job_threads,
  public.job_questions TO retainer_app;
--> statement-breakpoint
CREATE FUNCTION public.retainer_jobs_due(after_workspace uuid, batch_limit integer)
RETURNS TABLE(workspace_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT due.workspace_id FROM (
    SELECT j.workspace_id FROM public.jobs j WHERE j.state IN ('running','waiting','needs_you','stuck')
      AND (j.expires_at<=now() OR (j.state<>'stuck' AND least(j.next_run_at,j.timer_at)<=now()))
    UNION
    SELECT r.workspace_id FROM public.job_runs r JOIN public.jobs j ON j.workspace_id=r.workspace_id AND j.id=r.job_id
      WHERE j.state<>'stuck' AND ((r.state='leased' AND r.lease_until<=now()) OR (r.state='retry_due' AND r.available_at<=now()))
    UNION
    SELECT o.workspace_id FROM public.job_trigger_occurrences o WHERE o.routed_at IS NULL
    UNION
    SELECT t.workspace_id FROM public.job_triggers t WHERE t.status='enabled' AND t.due_at<=now()
    UNION
    SELECT v.workspace_id FROM public.job_plan_versions v JOIN public.job_plans p ON p.workspace_id=v.workspace_id AND p.id=v.plan_id
      WHERE v.validation->>'status'='pending' AND v.withdrawn_at IS NULL AND p.status<>'archived'
    UNION
    SELECT p.workspace_id FROM public.job_plans p JOIN public.change_counters c ON c.workspace_id=p.workspace_id
      WHERE p.status='active' AND p.feed_error IS NULL AND p.feed_position<c.position AND EXISTS (
        SELECT 1 FROM public.job_triggers t WHERE t.workspace_id=p.workspace_id AND t.plan_id=p.id
        AND t.status='enabled' AND t.source_kind='record_event')
  ) due JOIN public.workspaces w ON w.id=due.workspace_id AND w.deletion_scheduled_at IS NULL
  ORDER BY coalesce(due.workspace_id<=after_workspace,false),due.workspace_id
  LIMIT least(greatest(batch_limit,1),1000)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_jobs_due(uuid,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_jobs_due(uuid,integer) TO retainer_executor;
--> statement-breakpoint
-- Jobs deliver their agent visits through the job executor. Keep them out of
-- the shared limit so pending Jobs cannot crowd out routine or extension tasks.
CREATE OR REPLACE FUNCTION public.retainer_agent_tasks_due(batch_limit integer)
RETURNS TABLE(workspace_id uuid, session_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT t.workspace_id, t.session_id FROM public.agent_tasks t
  JOIN public.workspaces w ON w.id=t.workspace_id AND w.deletion_scheduled_at IS NULL
  WHERE t.caller_kind IN ('routine','extension') AND t.expires_at>now()
    AND ((t.state='queued' AND t.available_at<=now())
      OR (t.state='running' AND t.lease_until<=now()))
  ORDER BY t.available_at,t.session_id
  LIMIT least(greatest(batch_limit,1),1000)
$$;
