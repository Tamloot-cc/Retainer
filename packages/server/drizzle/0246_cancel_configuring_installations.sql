-- The `configuring` state is removed (docs/specs/extensions-simple-access.md §7).
-- Cancel any setup still waiting in it, as the old Cancel did: delete its
-- KV, jobs, suggestions and secrets, and leave it uninstalled with both
-- generations advanced. It has no schema contributions to release.
DELETE FROM extension_kv WHERE installation_id IN (SELECT id FROM extension_installations WHERE state = 'configuring');--> statement-breakpoint
DELETE FROM extension_jobs WHERE installation_id IN (SELECT id FROM extension_installations WHERE state = 'configuring');--> statement-breakpoint
DELETE FROM extension_suggestions WHERE installation_id IN (SELECT id FROM extension_installations WHERE state = 'configuring');--> statement-breakpoint
DELETE FROM extension_secrets WHERE installation_id IN (SELECT id FROM extension_installations WHERE state = 'configuring');--> statement-breakpoint
DELETE FROM extension_pending_secrets WHERE draft_installation_id IN (SELECT id FROM extension_installations WHERE state = 'configuring');--> statement-breakpoint
UPDATE extension_installations
  SET state = 'uninstalled', last_error = null, generation = generation + 1,
    grant_generation = grant_generation + 1, updated_at = now()
  WHERE state = 'configuring';
