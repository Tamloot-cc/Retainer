ALTER TABLE "job_plans" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."voice_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "job_plans_agent_uq" ON "job_plans" USING btree ("agent_id") WHERE "job_plans"."agent_id" is not null and "job_plans"."status"<>'archived';--> statement-breakpoint
CREATE INDEX "job_plans_agent_idx" ON "job_plans" USING btree ("agent_id") WHERE "job_plans"."agent_id" is not null;--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_agent_shared" CHECK ("job_plans"."agent_id" is null or "job_plans"."kind"='shared');