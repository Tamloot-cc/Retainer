-- Custom privilege migration, scaffolded through drizzle-kit generate --custom.
-- The runtime role may change only the Simple sidebar setting in its workspace.
CREATE FUNCTION public.retainer_set_workspace_simple_sidebar(selection jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.workspaces SET settings=settings||jsonb_build_object('simpleSidebar',selection),updated_at=clock_timestamp()
  WHERE id=nullif(current_setting('app.workspace_id',true),'')::uuid
    AND jsonb_typeof(selection)='object'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_set_workspace_simple_sidebar(jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_set_workspace_simple_sidebar(jsonb) TO retainer_app;
