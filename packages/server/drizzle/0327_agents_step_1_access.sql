-- Custom migration, scaffolded through drizzle-kit generate --custom.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.job_decisions TO retainer_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.job_wakeups TO retainer_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.job_watches TO retainer_app;
