GRANT SELECT, INSERT, UPDATE, DELETE ON public.feature_build_drafts TO retainer_app;
--> statement-breakpoint
CREATE FUNCTION public.retainer_prune_feature_build_drafts() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  root record;
  cleaned integer := 0;
BEGIN
  FOR root IN
    SELECT d.id, d.workspace_id
    FROM public.feature_build_drafts d
    WHERE d.chat_id IS NULL AND d.id = d.series_id
      AND (EXISTS (
        SELECT 1 FROM public.feature_build_drafts v
        WHERE v.workspace_id = d.workspace_id AND v.series_id = d.id
          AND v.definition IS NOT NULL AND v.expires_at <= clock_timestamp()
      ) OR (d.receipt->>'keptAt')::timestamptz + interval '30 days' <= clock_timestamp()
      OR (d.receipt IS NULL AND d.expires_at + interval '30 days' <= clock_timestamp()
        AND NOT EXISTS (
          SELECT 1 FROM public.feature_build_drafts v
          WHERE v.workspace_id = d.workspace_id AND v.series_id = d.id
            AND v.expires_at + interval '30 days' > clock_timestamp()
        )))
    ORDER BY d.expires_at LIMIT 100 FOR UPDATE OF d SKIP LOCKED
  LOOP
    UPDATE public.feature_build_drafts SET definition = NULL
    WHERE workspace_id = root.workspace_id AND series_id = root.id AND expires_at <= clock_timestamp()
      AND definition IS NOT NULL;
    DELETE FROM public.feature_build_drafts d WHERE d.id = root.id
      AND ((d.receipt->>'keptAt')::timestamptz + interval '30 days' <= clock_timestamp()
        OR (d.receipt IS NULL AND NOT EXISTS (
          SELECT 1 FROM public.feature_build_drafts v
          WHERE v.workspace_id = root.workspace_id AND v.series_id = root.id
            AND v.expires_at + interval '30 days' > clock_timestamp()
        )));
    cleaned := cleaned + 1;
  END LOOP;
  RETURN cleaned;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_prune_feature_build_drafts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.retainer_prune_feature_build_drafts() TO retainer_executor;
