ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_caller_kind";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_caller";--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "job_action_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "job_run_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "job_fence" bigint;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "job_dispatch_nonce" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_job_action_fk" FOREIGN KEY ("workspace_id","job_run_id","job_action_id") REFERENCES "public"."job_actions"("workspace_id","first_run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_job_dispatch_uq" UNIQUE("workspace_id","job_run_id","job_action_id","job_fence");--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_caller_kind" CHECK ("agent_tasks"."caller_kind" in ('routine', 'extension', 'job'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_caller" CHECK ((
        "agent_tasks"."job_action_id" is null and "agent_tasks"."job_run_id" is null
        and "agent_tasks"."job_fence" is null and "agent_tasks"."job_dispatch_nonce" is null
        and (("agent_tasks"."caller_kind" = 'routine' and "agent_tasks"."routine_run_id" is not null and "agent_tasks"."position" is not null)
          or ("agent_tasks"."caller_kind" = 'extension' and "agent_tasks"."extension_job_id" is not null and "agent_tasks"."installation_id" is not null))
      ) or (
        "agent_tasks"."caller_kind" = 'job' and "agent_tasks"."mode" = 'run'
        and "agent_tasks"."job_action_id" is not null and "agent_tasks"."job_run_id" is not null
        and "agent_tasks"."job_fence" is not null and "agent_tasks"."job_fence" > 0 and "agent_tasks"."job_dispatch_nonce" is not null
        and "agent_tasks"."routine_run_id" is null and "agent_tasks"."routine_id" is null and "agent_tasks"."position" is null
        and "agent_tasks"."extension_job_id" is null and "agent_tasks"."installation_id" is null
      ));