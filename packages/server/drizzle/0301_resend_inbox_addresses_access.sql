-- Custom privilege migration, scaffolded through drizzle-kit generate --custom.
-- Workspace email addresses (docs/specs/extensions-resend-inbox.md 11): the runtime
-- role claims and reads its own workspace's address, and counts its own checks.
GRANT SELECT, INSERT, DELETE ON "resend_inbox_addresses" TO retainer_app;
--> statement-breakpoint
-- Unlogged like workspace_request_counts: the counts are worth nothing after a crash.
ALTER TABLE "resend_inbox_address_checks" SET UNLOGGED;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "resend_inbox_address_checks" TO retainer_app;
--> statement-breakpoint
-- Answers only whether a name is claimed, never by which workspace.
CREATE FUNCTION public.retainer_resend_inbox_name_taken(requested text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.resend_inbox_addresses WHERE name=requested)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_resend_inbox_name_taken(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_resend_inbox_name_taken(text) TO retainer_app;
