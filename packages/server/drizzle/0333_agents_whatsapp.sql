ALTER TABLE "job_triggers" DROP CONSTRAINT "job_trigger_mode";--> statement-breakpoint
ALTER TABLE "whatsapp_number_chats" ADD COLUMN "log_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_number_messages" ADD COLUMN "awaits_log" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "whatsapp_number_chats_log_idx" ON "whatsapp_number_chats" USING btree ("log_at") WHERE "whatsapp_number_chats"."log_at" is not null;--> statement-breakpoint
ALTER TABLE "job_triggers" ADD CONSTRAINT "job_trigger_mode" CHECK (("job_triggers"."action" is not null and "job_triggers"."mode"='start' and "job_triggers"."key_mode" in ('record','occurrence')
      and "job_triggers"."source_kind" in ('record_change','schedule','email','whatsapp','phone')
      and ("job_triggers"."source_kind" not in ('email','whatsapp','phone') or "job_triggers"."key_mode"='occurrence'))
    or "job_triggers"."action" is null and (("job_triggers"."mode"='wake' and "job_triggers"."source_kind"='record_event' and "job_triggers"."key_mode" is null)
    or ("job_triggers"."mode"='start' and "job_triggers"."key_mode" is not null and
    (("job_triggers"."source_kind"='schedule' and "job_triggers"."key_mode"=case when "job_triggers"."source_spec" ? 'records' then 'record' else 'occurrence' end)
      or ("job_triggers"."source_kind"='record_change' and "job_triggers"."key_mode" in ('record','occurrence'))
      or ("job_triggers"."source_kind" in ('record_event','inbound_call') and "job_triggers"."key_mode"='record' and "job_triggers"."source_spec" ? 'focus')))));