-- Custom privilege migration, scaffolded through drizzle-kit generate --custom.
-- Member fields (docs/specs/member-field.md 4): the runtime role reads who can be
-- assigned in its own workspace, and keeps the names of people who left it.
GRANT SELECT, INSERT, UPDATE ON "workspace_former_members" TO retainer_app;
--> statement-breakpoint
ALTER TABLE "workspace_former_members" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "workspace_isolation" ON "workspace_former_members"
  USING ("workspace_id" = "public"."retainer_current_workspace_id"())
  WITH CHECK ("workspace_id" = "public"."retainer_current_workspace_id"());
--> statement-breakpoint
-- Takes no argument, so it cannot be asked about another workspace. An organization
-- owner or admin is an admin in every workspace, whatever their own role there.
CREATE FUNCTION public.retainer_workspace_members()
RETURNS TABLE(user_id uuid, name text, email text, image text, role text, disabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT u.id, u.name, u.email, u.image,
    CASE WHEN om.role IN ('owner','admin') THEN 'admin' ELSE wm.role END,
    u.disabled_at IS NOT NULL
  FROM public.workspaces w
  JOIN public.organization_members om ON om.organization_id=w.organization_id
  JOIN public.users u ON u.id=om.user_id
  LEFT JOIN public.workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=om.user_id
  WHERE w.id=nullif(current_setting('app.workspace_id',true),'')::uuid
    AND (om.role IN ('owner','admin') OR wm.role IS NOT NULL)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_workspace_members() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_workspace_members() TO retainer_app;
