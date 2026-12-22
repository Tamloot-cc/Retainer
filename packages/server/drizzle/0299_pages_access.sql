-- Custom privilege migration, scaffolded through drizzle-kit generate --custom.
-- Pages (docs/specs/pages.md): the runtime role works inside its workspace under
-- the policies of 0298. Nothing here is ever deleted by it except previews.
GRANT SELECT, INSERT, UPDATE ON public.pages, public.page_links, public.page_submissions TO retainer_app;
--> statement-breakpoint
-- A published version, and the records a link was issued for, never change.
GRANT SELECT, INSERT ON public.page_versions, public.page_link_records TO retainer_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.page_previews TO retainer_app;
--> statement-breakpoint
-- A visitor has no workspace yet. This resolves one unguessable capability (a link's
-- token, its submission reference or a preview's token) to a workspace ID and nothing
-- else; everything after it is read under row-level security.
CREATE FUNCTION public.retainer_page_workspace(capability text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT w.id FROM public.workspaces w
  JOIN (
    SELECT l.workspace_id FROM public.page_links l WHERE l.token = capability
    UNION ALL
    SELECT l.workspace_id FROM public.page_links l WHERE l.submit_ref = capability
    UNION ALL
    SELECT p.workspace_id FROM public.page_previews p WHERE p.token = capability
  ) found ON found.workspace_id = w.id
  WHERE w.deletion_scheduled_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_page_workspace(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_page_workspace(text) TO retainer_app;
