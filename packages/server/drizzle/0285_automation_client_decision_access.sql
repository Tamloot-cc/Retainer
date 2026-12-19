-- Custom privilege migration, scaffolded through drizzle-kit generate --custom.
-- Runtime can read and lock a delegation, while only the control role may create or remove it.
GRANT SELECT ON public.automation_client_approvals TO retainer_app;
--> statement-breakpoint
GRANT UPDATE (client_id) ON public.automation_client_approvals TO retainer_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.automation_client_approvals TO retainer_control;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (queued_at) ON public.automation_access_notices TO retainer_app;
--> statement-breakpoint
GRANT SELECT ON public.automation_access_notices TO retainer_control;
