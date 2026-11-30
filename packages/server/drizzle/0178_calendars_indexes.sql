DROP INDEX "calendars_connection_idx";--> statement-breakpoint
CREATE INDEX "calendar_busy_workspace_idx" ON "calendar_busy" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "calendar_observations_workspace_idx" ON "calendar_observations" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "calendars_account_idx" ON "calendars" USING btree ("source_account_id");--> statement-breakpoint
CREATE INDEX "calendars_record_idx" ON "calendars" USING btree ("record_id");--> statement-breakpoint
CREATE INDEX "calendars_connection_idx" ON "calendars" USING btree ("connection_id");