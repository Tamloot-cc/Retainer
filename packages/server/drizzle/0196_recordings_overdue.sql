-- How long the oldest due recording job has been waiting, in whole seconds,
-- or 0 when none is (recording spec §13). The worker logs a warning past 15
-- minutes for a hosted alarm to count. It returns one number, nothing about
-- any recording or workspace. A job a worker still holds is not waiting; one
-- whose lease ran out is, from when it was first due.
CREATE FUNCTION public.retainer_recordings_overdue() RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(floor(extract(epoch FROM now()-min(r.due_at)))::integer, 0)
    FROM public.recordings r
    JOIN public.workspaces w ON w.id=r.workspace_id AND w.deletion_scheduled_at IS NULL
    WHERE (r.status IN ('open','sealed','joined') OR (r.status='done' AND r.transcript='pending'))
      AND r.due_at<=now()
      AND (r.lease_until IS NULL OR r.lease_until<=now())
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_recordings_overdue() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_recordings_overdue() TO retainer_executor;
