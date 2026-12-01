GRANT SELECT, INSERT, UPDATE ON public.routine_actions TO retainer_app;
--> statement-breakpoint
CREATE FUNCTION public.retainer_prune_routine_actions() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH expired AS (
    SELECT id FROM public.routine_actions
    WHERE coalesce(receipt_expires_at, expires_at) <= statement_timestamp()
    ORDER BY coalesce(receipt_expires_at, expires_at)
    LIMIT 100 FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM public.routine_actions WHERE id IN (SELECT id FROM expired) RETURNING id
  )
  SELECT count(*)::integer FROM removed;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_prune_routine_actions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.retainer_prune_routine_actions() TO retainer_executor;
