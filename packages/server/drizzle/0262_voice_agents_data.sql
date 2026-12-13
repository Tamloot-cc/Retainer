-- Customer agents are now voice agents. The migration before this one renamed
-- their tables; this moves the functions, primary keys and stored values that
-- carry the old name. The next migration restores the links between the
-- tables and drops the old usage kind.

-- 1. A SQL function finds its tables by name when it runs, so the web link
-- lookup needs the renamed table in its body. Grants stay.
CREATE OR REPLACE FUNCTION public.retainer_customer_link_workspace(link_slug text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT l.workspace_id FROM public.voice_agent_lines l
  JOIN public.workspaces w ON w.id = l.workspace_id AND w.deletion_scheduled_at IS NULL
  WHERE l.slug = link_slug AND l.detached_at IS NULL
$$;
--> statement-breakpoint
ALTER FUNCTION public.retainer_customer_agents_due(integer) RENAME TO retainer_voice_agents_due;
--> statement-breakpoint

-- 2. Primary keys keep their first name when a table is renamed.
ALTER INDEX public.customer_agents_pkey RENAME TO voice_agents_pkey;
--> statement-breakpoint
ALTER INDEX public.customer_agent_versions_pkey RENAME TO voice_agent_versions_pkey;
--> statement-breakpoint
ALTER INDEX public.customer_agent_proposals_pkey RENAME TO voice_agent_proposals_pkey;
--> statement-breakpoint
ALTER INDEX public.customer_agent_lines_pkey RENAME TO voice_agent_lines_pkey;
--> statement-breakpoint

-- 3. Stored values. The event channel is part of an event's identity, and the
-- receipt scope is part of a job delivery's, so a retry after the upgrade
-- must find the row it wrote before.
-- Nothing else may change an event's channel, so its trigger is off for this.
ALTER TABLE "event_records" DISABLE TRIGGER "event_records_check";
--> statement-breakpoint
UPDATE "event_records" SET "channel" = 'voice_agent' WHERE "channel" = 'customer_agent';
--> statement-breakpoint
ALTER TABLE "event_records" ENABLE TRIGGER "event_records_check";
--> statement-breakpoint
UPDATE "job_delivery_receipts" SET "source_scope" = 'voice_agent'
  WHERE "source_kind" = 'customer_call' AND "source_scope" = 'customer_agent';
--> statement-breakpoint
UPDATE "ai_usage" SET "kind" = 'voice_agent' WHERE "kind" = 'customer_agent';
--> statement-breakpoint
UPDATE "feature_build_drafts" SET "feature" = 'voice_agent' WHERE "feature" = 'customer_agent';
--> statement-breakpoint
UPDATE "feature_activity" SET "feature" = 'voice_agent' WHERE "feature" = 'customer_agent';
--> statement-breakpoint
-- A schema change keeps the review it was proposed with, and Schema history
-- reads the agents it lists.
UPDATE "schema_changes" SET "workspace_bindings_review" = jsonb_set(
    "workspace_bindings_review" #- '{diff,affectedCustomerAgents}',
    '{diff,affectedVoiceAgents}',
    "workspace_bindings_review" #> '{diff,affectedCustomerAgents}')
  WHERE "workspace_bindings_review" #> '{diff,affectedCustomerAgents}' IS NOT NULL;
--> statement-breakpoint
-- A chat keeps the tools and prompt it started with, and a WhatsApp chat never
-- starts over. Retainer's tool names, guide name and build kind all contain
-- the old identifier. Extension tools keep the names they were installed with.
UPDATE "agent_sessions" SET
    "tools" = (
      SELECT coalesce(jsonb_agg(
        CASE WHEN tool->>'kind' = 'retainer'
          THEN replace(tool::text, 'customer_agent', 'voice_agent')::jsonb
          ELSE tool END ORDER BY position), '[]'::jsonb)
      FROM jsonb_array_elements("tools") WITH ORDINALITY AS pinned(tool, position)),
    "system_blocks" = replace("system_blocks"::text, 'customer_agent', 'voice_agent')::jsonb
  WHERE "tools"::text LIKE '%customer\_agent%' OR "system_blocks"::text LIKE '%customer\_agent%';
