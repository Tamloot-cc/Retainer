-- Jobs deliver their agent tasks through the fenced Jobs worker. Keep them
-- out of the shared routine and extension queue before applying its limit.
CREATE OR REPLACE FUNCTION public.retainer_agent_tasks_due(batch_limit integer)
RETURNS TABLE(workspace_id uuid, session_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT t.workspace_id, t.session_id FROM public.agent_tasks t
  JOIN public.workspaces w ON w.id = t.workspace_id AND w.deletion_scheduled_at IS NULL
  WHERE t.caller_kind <> 'job' AND t.expires_at > now()
    AND ((t.state = 'queued' AND t.available_at <= now())
      OR (t.state = 'running' AND t.lease_until <= now()))
  ORDER BY t.available_at
  LIMIT least(greatest(batch_limit, 1), 1000)
$$;
