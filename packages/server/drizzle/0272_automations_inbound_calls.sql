ALTER TABLE "job_triggers" DROP CONSTRAINT "job_trigger_mode";--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "customer_participant_link_id" uuid;--> statement-breakpoint
ALTER TABLE "job_delivery_receipts" ADD COLUMN "ignored_reason" text;--> statement-breakpoint
CREATE UNIQUE INDEX "job_triggers_inbound_line_uq" ON "job_triggers" USING btree ("workspace_id",("source_spec"->>'lineId')) WHERE "job_triggers"."source_kind"='inbound_call' and "job_triggers"."status"='enabled';--> statement-breakpoint
CREATE UNIQUE INDEX "job_triggers_inbound_plan_uq" ON "job_triggers" USING btree ("workspace_id","plan_id") WHERE "job_triggers"."source_kind"='inbound_call' and "job_triggers"."status"='enabled';--> statement-breakpoint
ALTER TABLE "job_delivery_receipts" ADD CONSTRAINT "job_receipts_ignored_reason" CHECK ("job_delivery_receipts"."ignored_reason" is null or "job_delivery_receipts"."disposition"='ignored');--> statement-breakpoint
ALTER TABLE "job_triggers" ADD CONSTRAINT "job_trigger_mode" CHECK (("job_triggers"."mode"='wake' and "job_triggers"."source_kind"='record_event' and "job_triggers"."key_mode" is null)
    or ("job_triggers"."mode"='start' and "job_triggers"."key_mode" is not null and
    (("job_triggers"."source_kind"='schedule' and "job_triggers"."key_mode"=case when "job_triggers"."source_spec" ? 'records' then 'record' else 'occurrence' end)
      or ("job_triggers"."source_kind"='record_change' and "job_triggers"."key_mode" in ('record','occurrence'))
      or ("job_triggers"."source_kind" in ('record_event','inbound_call') and "job_triggers"."key_mode"='record' and "job_triggers"."source_spec" ? 'focus'))));