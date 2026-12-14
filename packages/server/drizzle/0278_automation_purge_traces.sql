-- A confirmed Jobs plan purge can remove just the traces owned by that plan.
-- The caller holds the configuration lock and the trace owners' row locks,
-- and removes those owners in the same transaction.
CREATE FUNCTION public.retainer_purge_job_plan_traces(target_workspace uuid, target_plan uuid)
RETURNS integer LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH eligible AS (
    SELECT p.id,p.workspace_id FROM public.job_plans p
    WHERE target_workspace=nullif(current_setting('app.workspace_id',true),'')::uuid
      AND p.workspace_id=target_workspace AND p.id=target_plan
      AND (p.status='archived' OR NOT EXISTS (
        SELECT 1 FROM public.job_plan_versions v WHERE v.workspace_id=p.workspace_id
          AND v.plan_id=p.id AND v.approved_at IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM public.jobs j WHERE j.workspace_id=p.workspace_id
        AND j.plan_id=p.id AND j.state IN ('running','waiting','needs_you','stuck'))
  ), plan_jobs AS (
    SELECT j.workspace_id,j.id FROM public.jobs j JOIN eligible p
      ON j.workspace_id=p.workspace_id AND j.plan_id=p.id
  ), owners AS (
    SELECT 'job' AS kind,r.id FROM public.job_runs r JOIN plan_jobs j
      ON r.workspace_id=j.workspace_id AND r.job_id=j.id
    UNION
    SELECT 'extension',a.extension_job_id FROM public.job_actions a JOIN plan_jobs j
      ON a.workspace_id=j.workspace_id AND a.job_id=j.id
    WHERE a.extension_job_id IS NOT NULL
  ), removed AS (
    DELETE FROM public.model_calls c USING owners o
    WHERE c.workspace_id=target_workspace AND c.owner_kind=o.kind AND c.owner_id=o.id
    RETURNING 1
  )
  SELECT count(*)::integer FROM removed
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_purge_job_plan_traces(uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_purge_job_plan_traces(uuid,uuid) TO retainer_app;
--> statement-breakpoint
-- Erase the stored response when its automation is deleted. The request key,
-- input digest and original actor remain immutable.
GRANT UPDATE (result) ON public.automation_request_steps TO retainer_app;
