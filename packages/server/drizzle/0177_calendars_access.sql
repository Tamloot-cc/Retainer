GRANT SELECT, INSERT, UPDATE, DELETE ON public.calendars, public.calendar_entries,
  public.calendar_meetings, public.calendar_copies, public.calendar_busy,
  public.calendar_entry_calendars, public.calendar_observations TO retainer_app;
--> statement-breakpoint
-- Preserve optional record associations while enforcing the workspace boundary.
ALTER TABLE public.calendars ADD CONSTRAINT calendars_resource_record_fk
  FOREIGN KEY (workspace_id, record_id) REFERENCES public.records (workspace_id, id)
  ON DELETE SET NULL (record_id);
--> statement-breakpoint
ALTER TABLE public.calendar_meetings ADD CONSTRAINT calendar_meetings_record_fk
  FOREIGN KEY (workspace_id, record_id) REFERENCES public.records (workspace_id, id)
  ON DELETE SET NULL (record_id);
