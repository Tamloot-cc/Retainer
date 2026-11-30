-- The Last Contact extension was removed. Uninstall its remaining installations,
-- as the binding migration's uninstall does: stop their work and release what
-- they contributed. Its date fields stay as ordinary workspace fields that an
-- admin can delete through a schema change.
UPDATE extension_installations SET state = 'uninstalled', bindings = NULL,
  generation = generation + 1, grant_generation = grant_generation + 1,
  cleanup_deadline = NULL, last_error = NULL, updated_at = now()
WHERE registration_id = 'c1e8ba8a-69bb-4b2e-8db3-6ddc6c7b1606' AND state <> 'uninstalled';
--> statement-breakpoint
UPDATE extension_attempts SET status = 'cancelled', code = 'installation_changed', finished_at = now()
WHERE finished_at IS NULL AND job_id IN (
  SELECT j.id FROM extension_jobs j JOIN extension_installations i ON i.id = j.installation_id
  WHERE i.registration_id = 'c1e8ba8a-69bb-4b2e-8db3-6ddc6c7b1606');
--> statement-breakpoint
UPDATE extension_jobs SET status = 'cancelled', code = 'installation_changed',
  lease_owner = NULL, lease_until = NULL, run_until = NULL, updated_at = now()
WHERE status IN ('queued', 'running') AND installation_id IN (
  SELECT id FROM extension_installations WHERE registration_id = 'c1e8ba8a-69bb-4b2e-8db3-6ddc6c7b1606');
--> statement-breakpoint
DELETE FROM extension_schedules WHERE installation_id IN (
  SELECT id FROM extension_installations WHERE registration_id = 'c1e8ba8a-69bb-4b2e-8db3-6ddc6c7b1606');
--> statement-breakpoint
DELETE FROM extension_suggestions WHERE installation_id IN (
  SELECT id FROM extension_installations WHERE registration_id = 'c1e8ba8a-69bb-4b2e-8db3-6ddc6c7b1606');
--> statement-breakpoint
DELETE FROM extension_access_approvals WHERE installation_id IN (
  SELECT id FROM extension_installations WHERE registration_id = 'c1e8ba8a-69bb-4b2e-8db3-6ddc6c7b1606');
--> statement-breakpoint
DELETE FROM extension_contributions WHERE installation_id IN (
  SELECT id FROM extension_installations WHERE registration_id = 'c1e8ba8a-69bb-4b2e-8db3-6ddc6c7b1606');
