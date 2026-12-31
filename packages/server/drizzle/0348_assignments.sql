-- Requires all writers, call ingress and reporting to be stopped.
-- The journal transaction also covers the before/after assertions.
SET CONSTRAINTS ALL IMMEDIATE;
CREATE TEMP TABLE retained_work ON COMMIT DROP AS
SELECT workspace_id, id FROM job_plans WHERE kind='agent';

CREATE TEMP TABLE retained_counts ON COMMIT DROP AS
SELECT w.id AS workspace_id,
  (SELECT count(*) FROM retained_work p WHERE p.workspace_id=w.id) AS agents,
  (SELECT count(*) FROM jobs j WHERE j.workspace_id=w.id AND plan_kind='agent') AS assignments,
  (SELECT count(*) FROM customer_conversations c WHERE c.workspace_id=w.id
    AND channel='voice' AND preview_by IS NULL) AS calls
FROM workspaces w;
CREATE UNIQUE INDEX ON retained_work(workspace_id,id);

DROP FUNCTION retainer_automations_due(uuid,integer);
DROP FUNCTION retainer_customer_deployment_replies();
DROP FUNCTION retainer_customer_link_workspace(text);
DROP FUNCTION retainer_purge_job_plan_traces(uuid,uuid);

ALTER TABLE customer_conversations DROP CONSTRAINT customer_conversations_outbound;
ALTER TABLE customer_conversations DROP CONSTRAINT customer_conversations_version;
DELETE FROM customer_conversations WHERE preview_by IS NOT NULL OR channel='text';
UPDATE customer_conversations SET agent_id=NULL,version_id=NULL,line_id=NULL,
  job_id=NULL,job_action_id=NULL,run_id=NULL,plan_id=NULL,plan_version_id=NULL
WHERE plan_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM retained_work p WHERE p.workspace_id=customer_conversations.workspace_id
    AND p.id=customer_conversations.plan_id
);

DELETE FROM feature_build_drafts WHERE feature='voice_agent';
DELETE FROM cli_mail WHERE sent_at IS NULL AND account_link IS NULL AND (
  (subject LIKE 'Retainer: account access to allow in %'
    AND body LIKE 'An automation (%) is waiting for permission to use your connected account.%')
  OR (subject LIKE 'Retainer: % is live in %'
    AND body LIKE '% turned on % for you.%To pause it or undo the change, open it in Retainer.')
);
DELETE FROM agent_sessions s USING agent_tasks t
WHERE t.caller_kind='job' AND s.workspace_id=t.workspace_id AND s.id=t.session_id AND s.kind='task';

UPDATE agent_sessions s SET automation_plan_ids=ARRAY(
  SELECT item FROM unnest(s.automation_plan_ids) WITH ORDINALITY AS a(item, ord)
  JOIN retained_work p ON p.workspace_id=s.workspace_id AND p.id=a.item ORDER BY ord
) WHERE cardinality(automation_plan_ids)>0;
ALTER TABLE agent_sessions RENAME COLUMN automation_plan_ids TO agent_ids;

UPDATE job_plans SET status='archived',active_version_id=NULL,pending_version_id=NULL
WHERE kind<>'agent';
UPDATE jobs SET final_run_id=NULL WHERE plan_kind<>'agent' AND final_run_id IS NOT NULL;
DELETE FROM job_delivery_receipts d USING job_plans p
WHERE p.workspace_id=d.workspace_id AND p.id=d.plan_id AND p.kind<>'agent';
DELETE FROM job_plans WHERE kind<>'agent';
UPDATE voice_agents SET active_version_id=NULL;
ALTER TABLE agent_sessions RENAME CONSTRAINT agent_sessions_automation_plan_ids_not_null TO agent_sessions_agent_ids_not_null;
--> statement-breakpoint
ALTER TABLE "event_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "event_records" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "fact_sources" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "facts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "field_assertions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "record_identifiers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "record_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "records" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY "automation_access_notices_workspace" ON "automation_access_notices";
--> statement-breakpoint
DROP POLICY "automation_access_notices_control" ON "automation_access_notices";
--> statement-breakpoint
DROP TABLE "automation_access_notices";
--> statement-breakpoint
DROP POLICY "automation_request_steps_workspace" ON "automation_request_steps";
--> statement-breakpoint
DROP TABLE "automation_request_steps";
--> statement-breakpoint
DROP POLICY "automation_requests_workspace" ON "automation_requests";
--> statement-breakpoint
DROP POLICY "automation_requests_control" ON "automation_requests";
--> statement-breakpoint
DROP TABLE "automation_requests";
--> statement-breakpoint
DROP POLICY "customer_action_calls_workspace" ON "customer_action_calls";
--> statement-breakpoint
DROP TABLE "customer_action_calls";
--> statement-breakpoint
DROP POLICY "customer_messages_workspace" ON "customer_messages";
--> statement-breakpoint
DROP TABLE "customer_messages";
--> statement-breakpoint
DROP POLICY "job_bulk_reviews_workspace" ON "job_bulk_reviews";
--> statement-breakpoint
DROP TABLE "job_bulk_reviews";
--> statement-breakpoint
DROP POLICY "job_drafts_workspace" ON "job_drafts";
--> statement-breakpoint
DROP TABLE "job_drafts";
--> statement-breakpoint
DROP POLICY "job_previews_workspace" ON "job_previews";
--> statement-breakpoint
DROP TABLE "job_previews";
--> statement-breakpoint
DROP POLICY "voice_agent_lines_workspace" ON "voice_agent_lines";
--> statement-breakpoint
ALTER TABLE customer_conversations DROP CONSTRAINT customer_conversations_line_fk;
DROP TABLE "voice_agent_lines";
--> statement-breakpoint
DROP POLICY "voice_agent_proposals_workspace" ON "voice_agent_proposals";
--> statement-breakpoint
DROP TABLE "voice_agent_proposals";
--> statement-breakpoint
DROP POLICY "voice_agent_versions_workspace" ON "voice_agent_versions";
--> statement-breakpoint
ALTER TABLE customer_conversations DROP CONSTRAINT customer_conversations_version_fk;
ALTER TABLE voice_agents DROP CONSTRAINT voice_agents_active_version_fk;
DROP TABLE "voice_agent_versions";
--> statement-breakpoint
DROP POLICY "voice_agents_workspace" ON "voice_agents";
--> statement-breakpoint
ALTER TABLE customer_conversations DROP CONSTRAINT customer_conversations_agent_fk;
ALTER TABLE job_plans DROP CONSTRAINT job_plans_agent_fk;
DROP TABLE "voice_agents";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_job_dispatch_uq";
--> statement-breakpoint
ALTER TABLE jobs DROP CONSTRAINT jobs_plan_fk;
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_workspace_id_id_kind_unique";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_caller_kind";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_caller";
--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_kind";
--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_caller";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP CONSTRAINT "customer_conversations_channel";
--> statement-breakpoint
ALTER TABLE "job_actions" DROP CONSTRAINT "job_action_kind";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP CONSTRAINT "job_version_runs";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_agent_shared";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_pending_version";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_kind";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_channels_off";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_retirement_stop";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_status";
--> statement-breakpoint
ALTER TABLE "job_triggers" DROP CONSTRAINT "job_trigger_mode";
--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_start_time";
--> statement-breakpoint
ALTER TABLE "model_calls" DROP CONSTRAINT "model_calls_owner_kind";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_job_action_fk";
--> statement-breakpoint
DROP INDEX "customer_conversations_line_idx";
--> statement-breakpoint
DROP INDEX "customer_conversations_line_sender_uq";
--> statement-breakpoint
DROP INDEX "customer_conversations_live_lines_idx";
--> statement-breakpoint
DROP INDEX "customer_conversations_sender_idx";
--> statement-breakpoint
DROP INDEX "customer_conversations_agent_created_idx";
--> statement-breakpoint
DROP INDEX "customer_conversations_usage_idx";
--> statement-breakpoint
DROP INDEX "customer_conversations_version_idx";
--> statement-breakpoint
DROP INDEX "job_plans_agent_uq";
--> statement-breakpoint
DROP INDEX "job_plans_agent_idx";
--> statement-breakpoint
DROP INDEX "job_triggers_inbound_line_uq";
--> statement-breakpoint
DROP INDEX "job_triggers_inbound_plan_uq";
--> statement-breakpoint
DROP INDEX "jobs_one_off_plan_uq";
--> statement-breakpoint
DROP INDEX "jobs_first_start_idx";
--> statement-breakpoint
DROP INDEX "job_versions_pending_idx";
--> statement-breakpoint
ALTER TABLE "agent_tasks" ALTER COLUMN "extension_job_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_tasks" ALTER COLUMN "installation_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "feature_build_drafts" ALTER COLUMN "definition" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "job_plan_versions" ALTER COLUMN "definition" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "job_triggers" ALTER COLUMN "key_mode" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "job_triggers" ALTER COLUMN "name" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "job_triggers" ALTER COLUMN "action" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_plan_fk" FOREIGN KEY ("workspace_id","plan_id") REFERENCES "public"."job_plans"("workspace_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "job_versions_pending_idx" ON "job_plan_versions" USING btree ("workspace_id","plan_id") WHERE "job_plan_versions"."validation"->>'status'='pending';
--> statement-breakpoint
ALTER TABLE "agent_sessions" DROP COLUMN "automation_voice_ids";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP COLUMN "caller_kind";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP COLUMN "job_action_id";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP COLUMN "job_run_id";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP COLUMN "job_fence";
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP COLUMN "job_dispatch_nonce";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "agent_id";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "version_id";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "line_id";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "line_closed_to_ingress";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "preview_by";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "preview_definition";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "tester_person_id";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "tester_staff";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "channel";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "called_record_id";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "settled_for_jobs";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "scope";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "brief";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "text_history";
--> statement-breakpoint
ALTER TABLE "customer_conversations" DROP COLUMN "slots";
--> statement-breakpoint
ALTER TABLE "job_actions" DROP COLUMN "provider_draft_id";
--> statement-breakpoint
ALTER TABLE "job_delivery_receipts" DROP COLUMN "approval_credential_ref";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "goal";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "completion_criteria";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "source";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "source_digest";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "sdk_version";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "input_schema";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "intent_steps";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "grant_ceiling";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "record_action";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "note";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "consented_by";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "consent_digest";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "consent_scope";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "consent_source_id";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "consent_requested_by";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "consent_declined_at";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "consented_at";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "consent_withdrawn_at";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "approved_by";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "approved_at";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "withdrawn_by";
--> statement-breakpoint
ALTER TABLE "job_plan_versions" DROP COLUMN "withdrawn_at";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "chat_id";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "kind";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "owner_user_id";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "agent_id";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "feed_position";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "feed_error";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "operator_pauses";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "channels_off";
--> statement-breakpoint
ALTER TABLE "job_plans" DROP COLUMN "stop_on_retirement";
--> statement-breakpoint
ALTER TABLE "job_runs" DROP COLUMN "timer_at_claim";
--> statement-breakpoint
ALTER TABLE "job_runs" DROP COLUMN "timer_reason_at_claim";
--> statement-breakpoint
ALTER TABLE "job_runs" DROP COLUMN "notes_at_claim";
--> statement-breakpoint
ALTER TABLE "job_runs" DROP COLUMN "focus_at_claim";
--> statement-breakpoint
ALTER TABLE "job_trigger_occurrences" DROP COLUMN "trigger_ids";
--> statement-breakpoint
ALTER TABLE "job_triggers" DROP COLUMN "mode";
--> statement-breakpoint
ALTER TABLE "job_triggers" DROP COLUMN "after_position";
--> statement-breakpoint
ALTER TABLE "jobs" DROP COLUMN "plan_kind";
--> statement-breakpoint
ALTER TABLE "jobs" DROP COLUMN "start_at";
--> statement-breakpoint
ALTER TABLE "jobs" DROP COLUMN "start_zone";
--> statement-breakpoint
ALTER TABLE "jobs" DROP COLUMN "missed_start_acknowledged_at";
--> statement-breakpoint
ALTER TABLE "source_revisions" DROP COLUMN "settled_for_jobs";
--> statement-breakpoint
UPDATE ai_usage SET kind=CASE kind WHEN 'job' THEN 'assignment' ELSE 'conversation' END
WHERE kind IN ('job','voice_agent');
UPDATE model_calls SET owner_kind='assignment' WHERE owner_kind='job';
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_kind"  CHECK ("ai_usage"."kind" in ('model', 'agent', 'conversation', 'notes', 'assignment'));
--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_caller" CHECK (("ai_usage"."kind" = 'notes')
        or ("ai_usage"."kind" = 'conversation' and "ai_usage"."customer_conversation_id" is not null)
        or ("ai_usage"."kind" = 'agent' and "ai_usage"."agent_session_id" is not null and "ai_usage"."agent_step_id" is not null)
        or ("ai_usage"."kind" = 'model' and "ai_usage"."installation_id" is not null and "ai_usage"."registration_id" is not null
          and "ai_usage"."release_digest" is not null and "ai_usage"."function_id" is not null and "ai_usage"."job_id" is not null)
        or ("ai_usage"."kind" = 'assignment' and "ai_usage"."job_id" is not null
          and num_nonnulls("ai_usage"."installation_id", "ai_usage"."registration_id", "ai_usage"."release_digest", "ai_usage"."function_id",
            "ai_usage"."agent_session_id", "ai_usage"."agent_turn_id", "ai_usage"."agent_step_id",
            "ai_usage"."user_id", "ai_usage"."customer_conversation_id", "ai_usage"."recording_id") = 0));
--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_outbound" CHECK ("customer_conversations"."direction" in ('inbound','outbound') and ("customer_conversations"."job_action_id" is null or
        ("customer_conversations"."direction"='outbound' and num_nonnulls("customer_conversations"."from_number_id", "customer_conversations"."job_id", "customer_conversations"."caller_number", "customer_conversations"."plan_id")=4)));
--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_action_kind" CHECK ("job_actions"."kind" in ('model','tool','call','whatsapp','page_link','function','agent_tool'));
--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_status" CHECK ("job_plans"."status" in ('draft','active','paused','archived')
        and ("job_plans"."status" not in ('active','paused') or "job_plans"."active_version_id" is not null)
        );
--> statement-breakpoint
ALTER TABLE "job_triggers" ADD CONSTRAINT "agent_trigger_source" CHECK ("job_triggers"."key_mode" in ('record','occurrence')
        and "job_triggers"."source_kind" in ('record_change','schedule','email','whatsapp','phone')
        and ("job_triggers"."source_kind" not in ('email','whatsapp','phone') or "job_triggers"."key_mode"='occurrence'));
--> statement-breakpoint
ALTER TABLE "model_calls" ADD CONSTRAINT "model_calls_owner_kind" CHECK ("model_calls"."owner_kind" in ('extension', 'notes')
        or ("model_calls"."owner_kind" = 'assignment' and num_nonnulls("model_calls"."release_digest", "model_calls"."function_id") = 0));
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "calendar_entries";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "calendar_entry_calendars";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "event_bodies";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "event_links";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "event_records";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "fact_sources";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "facts";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "field_assertions";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "record_identifiers";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "record_links";
--> statement-breakpoint
DROP POLICY "job_family_fence" ON "records";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_customer_message_workspace(dialed_number text, message_sid text)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  WITH previous AS (
    SELECT m.workspace_id FROM public.whatsapp_number_messages m
    WHERE m.direction = 'in' AND m.provider_message_id = message_sid
  ),
  destination AS (
    SELECT workspace_id FROM previous
    UNION ALL
    SELECT n.workspace_id FROM public.customer_numbers n
    WHERE n.number = dialed_number AND n.provider = 'twilio' AND n.whatsapp
      AND n.unassigned_at IS NULL AND NOT EXISTS (SELECT 1 FROM previous)
  )
  SELECT d.workspace_id FROM destination d
  JOIN public.workspaces w ON w.id = d.workspace_id AND w.deletion_scheduled_at IS NULL
  LIMIT 1
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_agent_tasks_due(batch_limit integer)
 RETURNS TABLE(workspace_id uuid, session_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT t.workspace_id, t.session_id FROM public.agent_tasks t
  JOIN public.workspaces w ON w.id = t.workspace_id AND w.deletion_scheduled_at IS NULL
  WHERE t.expires_at > now()
    AND ((t.state = 'queued' AND t.available_at <= now())
      OR (t.state = 'running' AND t.lease_until <= now()))
  ORDER BY t.available_at
  LIMIT least(greatest(batch_limit, 1), 1000)
$function$;
--> statement-breakpoint
ALTER FUNCTION retainer_voice_agents_due(integer) RENAME TO retainer_agent_calls_due;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_agent_calls_due(batch_limit integer)
 RETURNS TABLE(workspace_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT d.workspace_id FROM (
    SELECT c.workspace_id, c.created_at
    FROM public.customer_conversations c
    WHERE (c.status='ringing' AND c.admission_expires_at<=now())
      OR (c.status='open' AND c.deadline+interval '1 minute'<=now())
  ) d
  JOIN public.workspaces w ON w.id=d.workspace_id AND w.deletion_scheduled_at IS NULL
  GROUP BY d.workspace_id
  ORDER BY min(d.created_at), d.workspace_id
  LIMIT least(greatest(batch_limit,1),1000)
$function$;
--> statement-breakpoint
ALTER FUNCTION retainer_jobs_due(uuid,integer) RENAME TO retainer_assignments_due;
--> statement-breakpoint
-- A reporting view or an unexpected dependency must abort the upgrade.
ALTER TABLE "job_actions" RENAME TO "assignment_actions";
ALTER TABLE "job_decisions" RENAME TO "assignment_decisions";
ALTER TABLE "job_delivery_receipts" RENAME TO "assignment_delivery_receipts";
ALTER TABLE "job_inbox" RENAME TO "assignment_inbox";
ALTER TABLE "job_model_days" RENAME TO "assignment_model_days";
ALTER TABLE "job_plan_versions" RENAME TO "agent_versions";
ALTER TABLE "job_plans" RENAME TO "agents";
ALTER TABLE "job_questions" RENAME TO "assignment_questions";
ALTER TABLE "job_runs" RENAME TO "assignment_runs";
ALTER TABLE "job_sweeps" RENAME TO "agent_trigger_sweeps";
ALTER TABLE "job_threads" RENAME TO "assignment_threads";
ALTER TABLE "job_trigger_occurrences" RENAME TO "agent_trigger_occurrences";
ALTER TABLE "job_triggers" RENAME TO "agent_triggers";
ALTER TABLE "job_wakeups" RENAME TO "assignment_wakeups";
ALTER TABLE "job_watches" RENAME TO "assignment_watches";
ALTER TABLE "jobs" RENAME TO "assignments";
ALTER TABLE "customer_conversations" RENAME COLUMN "job_action_id" TO "assignment_action_id";
ALTER TABLE "customer_conversations" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "customer_conversations" RENAME COLUMN "plan_id" TO "agent_id";
ALTER TABLE "customer_conversations" RENAME COLUMN "plan_version_id" TO "agent_version_id";
ALTER TABLE "assignment_actions" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "assignment_decisions" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "assignment_delivery_receipts" RENAME COLUMN "plan_id" TO "agent_id";
ALTER TABLE "assignment_delivery_receipts" RENAME COLUMN "result_job_id" TO "result_assignment_id";
ALTER TABLE "assignment_inbox" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "assignment_inbox" RENAME COLUMN "plan_id" TO "agent_id";
ALTER TABLE "agent_versions" RENAME COLUMN "plan_id" TO "agent_id";
ALTER TABLE "assignment_questions" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "assignment_runs" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "agent_trigger_sweeps" RENAME COLUMN "plan_id" TO "agent_id";
ALTER TABLE "assignment_threads" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "agent_trigger_occurrences" RENAME COLUMN "focus_record_id" TO "about_id";
ALTER TABLE "agent_trigger_occurrences" RENAME COLUMN "plan_id" TO "agent_id";
ALTER TABLE "agent_triggers" RENAME COLUMN "plan_id" TO "agent_id";
ALTER TABLE "assignment_wakeups" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "assignment_watches" RENAME COLUMN "job_id" TO "assignment_id";
ALTER TABLE "assignments" RENAME COLUMN "focus_record_id" TO "about_id";
ALTER TABLE "assignments" RENAME COLUMN "plan_id" TO "agent_id";
ALTER TABLE "record_changes" RENAME COLUMN "writer_job_id" TO "writer_assignment_id";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_action_dispatch" TO "assignment_action_dispatch";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_action_held" TO "assignment_action_held";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_action_kind" TO "assignment_action_kind";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_action_origin" TO "assignment_action_origin";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_action_status" TO "assignment_action_status";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_decision_fk" TO "assignment_actions_decision_fk";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_extension_job_id_unique" TO "assignment_actions_extension_job_id_unique";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_parent_fk" TO "assignment_actions_parent_fk";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_pkey" TO "assignment_actions_pkey";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_retry_fk" TO "assignment_actions_retry_fk";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_run_fk" TO "assignment_actions_run_fk";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_workspace_id_job_id_id_unique" TO "assignment_actions_workspace_id_assignment_id_id_unique";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_workspace_id_job_id_intent_key_unique" TO "assignment_actions_workspace_id_assignment_id_intent_key_unique";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_workspace_id_job_id_retry_of_unique" TO "assignment_actions_workspace_id_assignment_id_retry_of_unique";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_workspace_id_workspaces_id_fk" TO "assignment_actions_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_actions" RENAME CONSTRAINT "job_actions_workspace_run_action_uq" TO "assignment_actions_workspace_run_action_uq";
ALTER TABLE "assignment_decisions" RENAME CONSTRAINT "job_decision_number" TO "assignment_decision_number";
ALTER TABLE "assignment_decisions" RENAME CONSTRAINT "job_decisions_pkey" TO "assignment_decisions_pkey";
ALTER TABLE "assignment_decisions" RENAME CONSTRAINT "job_decisions_run_fk" TO "assignment_decisions_run_fk";
ALTER TABLE "assignment_decisions" RENAME CONSTRAINT "job_decisions_workspace_id_job_id_id_unique" TO "assignment_decisions_workspace_id_assignment_id_id_unique";
ALTER TABLE "assignment_decisions" RENAME CONSTRAINT "job_decisions_workspace_id_run_id_number_unique" TO "assignment_decisions_workspace_id_run_id_number_unique";
ALTER TABLE "assignment_decisions" RENAME CONSTRAINT "job_decisions_workspace_id_workspaces_id_fk" TO "assignment_decisions_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_delivery_receipts_pkey" TO "assignment_delivery_receipts_pkey";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_delivery_receipts_workspace_id_plan_id_id_unique" TO "assignment_delivery_receipts_workspace_id_agent_id_id_unique";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_delivery_receipts_workspace_id_plan_id_source_kind_source_s" TO "assignment_delivery_receipts_workspace_id_agent_id_source_kind_source_s";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_delivery_receipts_workspace_id_workspaces_id_fk" TO "assignment_delivery_receipts_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_receipt_disposition" TO "assignment_receipt_disposition";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_receipts_action_fk" TO "assignment_receipts_action_fk";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_receipts_ignored_reason" TO "assignment_receipts_ignored_reason";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_receipts_job_fk" TO "assignment_receipts_assignment_fk";
ALTER TABLE "assignment_delivery_receipts" RENAME CONSTRAINT "job_receipts_plan_fk" TO "assignment_receipts_agent_fk";
ALTER TABLE "assignment_inbox" RENAME CONSTRAINT "job_inbox_handled" TO "assignment_inbox_handled";
ALTER TABLE "assignment_inbox" RENAME CONSTRAINT "job_inbox_job_fk" TO "assignment_inbox_assignment_fk";
ALTER TABLE "assignment_inbox" RENAME CONSTRAINT "job_inbox_pkey" TO "assignment_inbox_pkey";
ALTER TABLE "assignment_inbox" RENAME CONSTRAINT "job_inbox_receipt_fk" TO "assignment_inbox_receipt_fk";
ALTER TABLE "assignment_inbox" RENAME CONSTRAINT "job_inbox_run_fk" TO "assignment_inbox_run_fk";
ALTER TABLE "assignment_inbox" RENAME CONSTRAINT "job_inbox_workspace_id_job_id_receipt_id_unique" TO "assignment_inbox_workspace_id_assignment_id_receipt_id_unique";
ALTER TABLE "assignment_inbox" RENAME CONSTRAINT "job_inbox_workspace_id_job_id_seq_unique" TO "assignment_inbox_workspace_id_assignment_id_seq_unique";
ALTER TABLE "assignment_inbox" RENAME CONSTRAINT "job_inbox_workspace_id_workspaces_id_fk" TO "assignment_inbox_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_model_days" RENAME CONSTRAINT "job_model_days_count" TO "assignment_model_days_count";
ALTER TABLE "assignment_model_days" RENAME CONSTRAINT "job_model_days_workspace_id_day_pk" TO "assignment_model_days_workspace_id_day_pk";
ALTER TABLE "assignment_model_days" RENAME CONSTRAINT "job_model_days_workspace_id_workspaces_id_fk" TO "assignment_model_days_workspace_id_workspaces_id_fk";
ALTER TABLE "agent_versions" RENAME CONSTRAINT "job_plan_versions_pkey" TO "agent_versions_pkey";
ALTER TABLE "agent_versions" RENAME CONSTRAINT "job_plan_versions_workspace_id_plan_id_id_unique" TO "agent_versions_workspace_id_agent_id_id_unique";
ALTER TABLE "agent_versions" RENAME CONSTRAINT "job_plan_versions_workspace_id_plan_id_number_unique" TO "agent_versions_workspace_id_agent_id_number_unique";
ALTER TABLE "agent_versions" RENAME CONSTRAINT "job_plan_versions_workspace_id_workspaces_id_fk" TO "agent_versions_workspace_id_workspaces_id_fk";
ALTER TABLE "agent_versions" RENAME CONSTRAINT "job_version_name" TO "agent_version_name";
ALTER TABLE "agent_versions" RENAME CONSTRAINT "job_version_number" TO "agent_version_number";
ALTER TABLE "agent_versions" RENAME CONSTRAINT "job_versions_plan_fk" TO "agent_versions_agent_fk";
ALTER TABLE "agents" RENAME CONSTRAINT "job_plans_active_version_fk" TO "agents_active_version_fk";
ALTER TABLE "agents" RENAME CONSTRAINT "job_plans_failed_streak" TO "agents_failed_streak";
ALTER TABLE "agents" RENAME CONSTRAINT "job_plans_paused_reason" TO "agents_paused_reason";
ALTER TABLE "agents" RENAME CONSTRAINT "job_plans_pending_version_fk" TO "agents_pending_version_fk";
ALTER TABLE "agents" RENAME CONSTRAINT "job_plans_pkey" TO "agents_pkey";
ALTER TABLE "agents" RENAME CONSTRAINT "job_plans_status" TO "agents_status";
ALTER TABLE "agents" RENAME CONSTRAINT "job_plans_workspace_id_id_unique" TO "agents_workspace_id_id_unique";
ALTER TABLE "agents" RENAME CONSTRAINT "job_plans_workspace_id_workspaces_id_fk" TO "agents_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_questions" RENAME CONSTRAINT "job_questions_job_fk" TO "assignment_questions_assignment_fk";
ALTER TABLE "assignment_questions" RENAME CONSTRAINT "job_questions_pkey" TO "assignment_questions_pkey";
ALTER TABLE "assignment_questions" RENAME CONSTRAINT "job_questions_record_fk" TO "assignment_questions_record_fk";
ALTER TABLE "assignment_questions" RENAME CONSTRAINT "job_questions_workspace_id_workspaces_id_fk" TO "assignment_questions_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_run_kind" TO "assignment_run_kind";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_run_lease" TO "assignment_run_lease";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_run_model" TO "assignment_run_model";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_run_reason" TO "assignment_run_reason";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_run_state" TO "assignment_run_state";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_runs_job_fk" TO "assignment_runs_assignment_fk";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_runs_pkey" TO "assignment_runs_pkey";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_runs_workspace_id_job_id_id_unique" TO "assignment_runs_workspace_id_assignment_id_id_unique";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_runs_workspace_id_job_id_kind_number_unique" TO "assignment_runs_workspace_id_assignment_id_kind_number_unique";
ALTER TABLE "assignment_runs" RENAME CONSTRAINT "job_runs_workspace_id_workspaces_id_fk" TO "assignment_runs_workspace_id_workspaces_id_fk";
ALTER TABLE "agent_trigger_sweeps" RENAME CONSTRAINT "job_sweeps_counts" TO "agent_trigger_sweeps_counts";
ALTER TABLE "agent_trigger_sweeps" RENAME CONSTRAINT "job_sweeps_pkey" TO "agent_trigger_sweeps_pkey";
ALTER TABLE "agent_trigger_sweeps" RENAME CONSTRAINT "job_sweeps_trigger_fk" TO "agent_trigger_sweeps_trigger_fk";
ALTER TABLE "agent_trigger_sweeps" RENAME CONSTRAINT "job_sweeps_workspace_id_plan_id_trigger_id_tick_at_unique" TO "agent_trigger_sweeps_workspace_id_agent_id_trigger_id_tick_at_unique";
ALTER TABLE "agent_trigger_sweeps" RENAME CONSTRAINT "job_sweeps_workspace_id_workspaces_id_fk" TO "agent_trigger_sweeps_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_threads" RENAME CONSTRAINT "job_thread_origin" TO "assignment_thread_origin";
ALTER TABLE "assignment_threads" RENAME CONSTRAINT "job_threads_action_fk" TO "assignment_threads_action_fk";
ALTER TABLE "assignment_threads" RENAME CONSTRAINT "job_threads_job_fk" TO "assignment_threads_assignment_fk";
ALTER TABLE "assignment_threads" RENAME CONSTRAINT "job_threads_workspace_id_provider_account_id_provider_thread_id" TO "assignment_threads_workspace_id_provider_account_id_provider_thread_id";
ALTER TABLE "assignment_threads" RENAME CONSTRAINT "job_threads_workspace_id_workspaces_id_fk" TO "assignment_threads_workspace_id_workspaces_id_fk";
ALTER TABLE "agent_trigger_occurrences" RENAME CONSTRAINT "job_occurrence_subject" TO "assignment_occurrence_subject";
ALTER TABLE "agent_trigger_occurrences" RENAME CONSTRAINT "job_occurrences_trigger_fk" TO "agent_occurrences_trigger_fk";
ALTER TABLE "agent_trigger_occurrences" RENAME CONSTRAINT "job_occurrences_version_fk" TO "agent_occurrences_version_fk";
ALTER TABLE "agent_trigger_occurrences" RENAME CONSTRAINT "job_trigger_occurrences_pkey" TO "agent_trigger_occurrences_pkey";
ALTER TABLE "agent_trigger_occurrences" RENAME CONSTRAINT "job_trigger_occurrences_workspace_id_workspaces_id_fk" TO "agent_trigger_occurrences_workspace_id_workspaces_id_fk";
ALTER TABLE "agent_triggers" RENAME CONSTRAINT "job_trigger_named" TO "agent_trigger_named";
ALTER TABLE "agent_triggers" RENAME CONSTRAINT "job_trigger_status" TO "agent_trigger_status";
ALTER TABLE "agent_triggers" RENAME CONSTRAINT "job_triggers_pkey" TO "agent_triggers_pkey";
ALTER TABLE "agent_triggers" RENAME CONSTRAINT "job_triggers_plan_fk" TO "agent_triggers_agent_fk";
ALTER TABLE "agent_triggers" RENAME CONSTRAINT "job_triggers_workspace_id_plan_id_id_unique" TO "agent_triggers_workspace_id_agent_id_id_unique";
ALTER TABLE "agent_triggers" RENAME CONSTRAINT "job_triggers_workspace_id_workspaces_id_fk" TO "agent_triggers_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_wakeups" RENAME CONSTRAINT "job_wakeup_end" TO "assignment_wakeup_end";
ALTER TABLE "assignment_wakeups" RENAME CONSTRAINT "job_wakeup_reason" TO "assignment_wakeup_reason";
ALTER TABLE "assignment_wakeups" RENAME CONSTRAINT "job_wakeups_job_fk" TO "assignment_wakeups_assignment_fk";
ALTER TABLE "assignment_wakeups" RENAME CONSTRAINT "job_wakeups_pkey" TO "assignment_wakeups_pkey";
ALTER TABLE "assignment_wakeups" RENAME CONSTRAINT "job_wakeups_workspace_id_action_id_unique" TO "assignment_wakeups_workspace_id_action_id_unique";
ALTER TABLE "assignment_wakeups" RENAME CONSTRAINT "job_wakeups_workspace_id_job_id_id_unique" TO "assignment_wakeups_workspace_id_assignment_id_id_unique";
ALTER TABLE "assignment_wakeups" RENAME CONSTRAINT "job_wakeups_workspace_id_workspaces_id_fk" TO "assignment_wakeups_workspace_id_workspaces_id_fk";
ALTER TABLE "assignment_watches" RENAME CONSTRAINT "job_watch_end" TO "assignment_watch_end";
ALTER TABLE "assignment_watches" RENAME CONSTRAINT "job_watch_reason" TO "assignment_watch_reason";
ALTER TABLE "assignment_watches" RENAME CONSTRAINT "job_watches_job_fk" TO "assignment_watches_assignment_fk";
ALTER TABLE "assignment_watches" RENAME CONSTRAINT "job_watches_pkey" TO "assignment_watches_pkey";
ALTER TABLE "assignment_watches" RENAME CONSTRAINT "job_watches_record_fk" TO "assignment_watches_record_fk";
ALTER TABLE "assignment_watches" RENAME CONSTRAINT "job_watches_workspace_id_action_id_unique" TO "assignment_watches_workspace_id_action_id_unique";
ALTER TABLE "assignment_watches" RENAME CONSTRAINT "job_watches_workspace_id_job_id_id_unique" TO "assignment_watches_workspace_id_assignment_id_id_unique";
ALTER TABLE "assignment_watches" RENAME CONSTRAINT "job_watches_workspace_id_workspaces_id_fk" TO "assignment_watches_workspace_id_workspaces_id_fk";
ALTER TABLE "assignments" RENAME CONSTRAINT "job_counters" TO "assignment_counters";
ALTER TABLE "assignments" RENAME CONSTRAINT "job_failing" TO "assignment_failing";
ALTER TABLE "assignments" RENAME CONSTRAINT "job_key_mode" TO "assignment_key_mode";
ALTER TABLE "assignments" RENAME CONSTRAINT "job_state" TO "assignment_state";
ALTER TABLE "assignments" RENAME CONSTRAINT "job_terminal" TO "assignment_terminal";
ALTER TABLE "assignments" RENAME CONSTRAINT "job_timer_pair" TO "assignment_timer_pair";
ALTER TABLE "assignments" RENAME CONSTRAINT "jobs_final_run_fk" TO "assignments_final_run_fk";
ALTER TABLE "assignments" RENAME CONSTRAINT "jobs_focus_fk" TO "assignments_about_fk";
ALTER TABLE "assignments" RENAME CONSTRAINT "jobs_pkey" TO "assignments_pkey";
ALTER TABLE "assignments" RENAME CONSTRAINT "jobs_plan_fk" TO "assignments_agent_fk";
ALTER TABLE "assignments" RENAME CONSTRAINT "jobs_version_fk" TO "assignments_version_fk";
ALTER TABLE "assignments" RENAME CONSTRAINT "jobs_workspace_id_id_unique" TO "assignments_workspace_id_id_unique";
ALTER TABLE "assignments" RENAME CONSTRAINT "jobs_workspace_id_plan_id_id_unique" TO "assignments_workspace_id_agent_id_id_unique";
ALTER TABLE "assignments" RENAME CONSTRAINT "jobs_workspace_id_workspaces_id_fk" TO "assignments_workspace_id_workspaces_id_fk";
ALTER INDEX "customer_conversations_job_action_uq" RENAME TO "customer_conversations_assignment_action_uq";
ALTER INDEX "customer_conversations_job_idx" RENAME TO "customer_conversations_assignment_idx";
ALTER INDEX "job_actions_decision_idx" RENAME TO "assignment_actions_decision_idx";
ALTER INDEX "job_actions_first_run_idx" RENAME TO "assignment_actions_first_run_idx";
ALTER INDEX "job_actions_parent_idx" RENAME TO "assignment_actions_parent_idx";
ALTER INDEX "job_actions_provider_message_idx" RENAME TO "assignment_actions_provider_message_idx";
ALTER INDEX "job_actions_unsettled_idx" RENAME TO "assignment_actions_unsettled_idx";
ALTER INDEX "job_actions_updates_idx" RENAME TO "assignment_actions_updates_idx";
ALTER INDEX "job_actions_waiting_function_idx" RENAME TO "assignment_actions_waiting_function_idx";
ALTER INDEX "job_decisions_run_idx" RENAME TO "assignment_decisions_run_idx";
ALTER INDEX "job_receipts_result_action_idx" RENAME TO "assignment_receipts_result_action_idx";
ALTER INDEX "job_receipts_result_job_idx" RENAME TO "assignment_receipts_result_assignment_idx";
ALTER INDEX "job_inbox_job_idx" RENAME TO "assignment_inbox_assignment_idx";
ALTER INDEX "job_inbox_pending_idx" RENAME TO "assignment_inbox_pending_idx";
ALTER INDEX "job_inbox_receipt_idx" RENAME TO "assignment_inbox_receipt_idx";
ALTER INDEX "job_inbox_run_idx" RENAME TO "assignment_inbox_run_idx";
ALTER INDEX "job_versions_pending_idx" RENAME TO "agent_versions_pending_idx";
ALTER INDEX "job_plans_active_version_idx" RENAME TO "agents_active_version_idx";
ALTER INDEX "job_plans_pending_version_idx" RENAME TO "agents_pending_version_idx";
ALTER INDEX "job_questions_job_idx" RENAME TO "assignment_questions_assignment_idx";
ALTER INDEX "job_questions_open_uq" RENAME TO "assignment_questions_open_uq";
ALTER INDEX "job_questions_recipient_idx" RENAME TO "assignment_questions_recipient_idx";
ALTER INDEX "job_questions_record_idx" RENAME TO "assignment_questions_record_idx";
ALTER INDEX "job_runs_lease_idx" RENAME TO "assignment_runs_lease_idx";
ALTER INDEX "job_runs_live_call_uq" RENAME TO "assignment_runs_live_call_uq";
ALTER INDEX "job_runs_open_uq" RENAME TO "assignment_runs_open_uq";
ALTER INDEX "job_sweeps_open_idx" RENAME TO "agent_trigger_sweeps_open_idx";
ALTER INDEX "job_sweeps_plan_idx" RENAME TO "agent_trigger_sweeps_agent_idx";
ALTER INDEX "job_threads_first_action_idx" RENAME TO "assignment_threads_first_action_idx";
ALTER INDEX "job_threads_job_idx" RENAME TO "assignment_threads_assignment_idx";
ALTER INDEX "job_occurrences_due_idx" RENAME TO "agent_occurrences_due_idx";
ALTER INDEX "job_occurrences_trigger_idx" RENAME TO "agent_occurrences_trigger_idx";
ALTER INDEX "job_occurrences_version_idx" RENAME TO "agent_occurrences_version_idx";
ALTER INDEX "job_triggers_due_idx" RENAME TO "agent_triggers_due_idx";
ALTER INDEX "job_triggers_email_uq" RENAME TO "agent_triggers_email_uq";
ALTER INDEX "job_triggers_name_uq" RENAME TO "agent_triggers_name_uq";
ALTER INDEX "job_wakeups_pending_idx" RENAME TO "assignment_wakeups_pending_idx";
ALTER INDEX "job_watches_job_idx" RENAME TO "assignment_watches_assignment_idx";
ALTER INDEX "job_watches_record_idx" RENAME TO "assignment_watches_record_idx";
ALTER INDEX "jobs_expiry_idx" RENAME TO "assignments_expiry_idx";
ALTER INDEX "jobs_final_run_idx" RENAME TO "assignments_final_run_idx";
ALTER INDEX "jobs_focus_idx" RENAME TO "assignments_about_idx";
ALTER INDEX "jobs_live_focus_uq" RENAME TO "assignments_live_about_uq";
ALTER INDEX "jobs_plan_idx" RENAME TO "assignments_agent_idx";
ALTER INDEX "jobs_ready_idx" RENAME TO "assignments_ready_idx";
ALTER INDEX "jobs_timer_idx" RENAME TO "assignments_timer_idx";
ALTER INDEX "jobs_version_idx" RENAME TO "assignments_version_idx";
ALTER POLICY "job_actions_workspace" ON "assignment_actions" RENAME TO "assignment_actions_workspace";
ALTER POLICY "job_decisions_workspace" ON "assignment_decisions" RENAME TO "assignment_decisions_workspace";
ALTER POLICY "job_receipts_workspace" ON "assignment_delivery_receipts" RENAME TO "assignment_receipts_workspace";
ALTER POLICY "job_inbox_workspace" ON "assignment_inbox" RENAME TO "assignment_inbox_workspace";
ALTER POLICY "job_model_days_workspace" ON "assignment_model_days" RENAME TO "assignment_model_days_workspace";
ALTER POLICY "job_versions_workspace" ON "agent_versions" RENAME TO "agent_versions_workspace";
ALTER POLICY "job_plans_workspace" ON "agents" RENAME TO "agents_workspace";
ALTER POLICY "job_questions_workspace" ON "assignment_questions" RENAME TO "assignment_questions_workspace";
ALTER POLICY "job_runs_workspace" ON "assignment_runs" RENAME TO "assignment_runs_workspace";
ALTER POLICY "job_sweeps_workspace" ON "agent_trigger_sweeps" RENAME TO "agent_trigger_sweeps_workspace";
ALTER POLICY "job_threads_workspace" ON "assignment_threads" RENAME TO "assignment_threads_workspace";
ALTER POLICY "job_occurrences_workspace" ON "agent_trigger_occurrences" RENAME TO "agent_occurrences_workspace";
ALTER POLICY "job_triggers_workspace" ON "agent_triggers" RENAME TO "agent_triggers_workspace";
ALTER POLICY "job_wakeups_workspace" ON "assignment_wakeups" RENAME TO "assignment_wakeups_workspace";
ALTER POLICY "job_watches_workspace" ON "assignment_watches" RENAME TO "assignment_watches_workspace";
ALTER POLICY "jobs_workspace" ON "assignments" RENAME TO "assignments_workspace";
--> statement-breakpoint
-- PostgreSQL 18 materializes NOT NULL names separately. PostgreSQL may
-- truncate a composite key, so derive the column name from the live catalog.
DO $names$
DECLARE entry record;
BEGIN
  FOR entry IN
    SELECT c.conrelid::regclass AS relation, c.conname, t.relname, a.attname
    FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=c.conkey[1]
    WHERE c.contype='n' AND t.relnamespace='public'::regnamespace
      AND (c.conname ~ '^(job_|jobs_)' OR c.conname ~ '_(writer_job_id|plan_id|job_action_id|focus_record_id)_not_null$')
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I',entry.relation,entry.conname,
      entry.relname || '_' || entry.attname || '_not_null');
  END LOOP;
END
$names$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_assignments_due(after_workspace uuid, batch_limit integer)
 RETURNS TABLE(workspace_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT due.workspace_id FROM (
    SELECT j.workspace_id FROM public.assignments j
      JOIN public.agents p ON p.workspace_id=j.workspace_id AND p.id=j.agent_id
      LEFT JOIN public.assignment_runs final_run ON final_run.workspace_id=j.workspace_id AND final_run.id=j.final_run_id
      WHERE j.state IN ('running','waiting','needs_you')
      AND NOT EXISTS (SELECT 1 FROM public.assignment_runs line WHERE line.workspace_id=j.workspace_id AND line.assignment_id=j.id AND line.kind='call' AND line.state='leased')
      AND ((j.final_due_at IS NULL AND j.expires_at<=now())
        OR (j.final_due_at IS NOT NULL AND coalesce(final_run.retry_until,
          j.final_due_at+make_interval(secs => (j.limits->>'runSeconds')::integer + 15))<=now())
        OR (j.test IS NOT NULL AND j.next_run_at<=now())
        OR (j.test IS NULL AND p.status<>'paused' AND least(j.next_run_at,j.timer_at)<=now()))
    UNION
    SELECT r.workspace_id FROM public.assignment_runs r
      JOIN public.assignments j ON j.workspace_id=r.workspace_id AND j.id=r.assignment_id
      JOIN public.agents p ON p.workspace_id=j.workspace_id AND p.id=j.agent_id
      WHERE r.kind='run' AND NOT EXISTS (SELECT 1 FROM public.assignment_runs line WHERE line.workspace_id=j.workspace_id AND line.assignment_id=j.id AND line.kind='call' AND line.state='leased')
        AND (j.test IS NOT NULL OR (p.status<>'paused'))
        AND ((r.state='leased' AND r.lease_until<=now()) OR (r.state='retry_due' AND r.available_at<=now()))
    UNION
    SELECT o.workspace_id FROM public.agent_trigger_occurrences o
      JOIN public.agents p ON p.workspace_id=o.workspace_id AND p.id=o.agent_id
      WHERE p.status<>'paused' AND o.routed_at IS NULL
    UNION
    SELECT t.workspace_id FROM public.agent_triggers t
      JOIN public.agents p ON p.workspace_id=t.workspace_id AND p.id=t.agent_id
      WHERE p.status='active' AND t.status='enabled' AND t.due_at<=now()
    UNION
    SELECT s.workspace_id FROM public.agent_trigger_sweeps s
      JOIN public.agents p ON p.workspace_id=s.workspace_id AND p.id=s.agent_id
      WHERE p.status='active' AND s.finished_at IS NULL
    UNION
    SELECT v.workspace_id FROM public.agent_versions v JOIN public.agents p ON p.workspace_id=v.workspace_id AND p.id=v.agent_id
      WHERE v.validation->>'status'='pending' AND p.status<>'archived'
        AND p.pending_version_id=v.id
    UNION
    SELECT a.workspace_id FROM public.assignment_actions a
      JOIN public.assignment_runs r ON r.workspace_id=a.workspace_id AND r.id=a.dispatch_run_id AND r.fence=a.dispatch_fence
      WHERE a.kind='function' AND a.status='pending' AND a.dispatch_state='submitted' AND a.picked_up_at IS NULL
        AND r.state='leased' AND r.lease_until>now()
    UNION
    SELECT c.workspace_id FROM public.whatsapp_number_chats c WHERE c.log_at<=now()
  ) due JOIN public.workspaces w ON w.id=due.workspace_id AND w.deletion_scheduled_at IS NULL
  ORDER BY coalesce(due.workspace_id<=after_workspace,false),due.workspace_id
  LIMIT least(greatest(batch_limit,1),1000)
$function$;
--> statement-breakpoint
DO $check$
BEGIN
  IF EXISTS (SELECT FROM retained_counts c
    WHERE c.agents<>(SELECT count(*) FROM agents WHERE workspace_id=c.workspace_id)
       OR c.assignments<>(SELECT count(*) FROM assignments WHERE workspace_id=c.workspace_id)
       OR c.calls<>(SELECT count(*) FROM customer_conversations WHERE workspace_id=c.workspace_id))
  THEN RAISE EXCEPTION 'retained work count mismatch'; END IF;
END
$check$;
