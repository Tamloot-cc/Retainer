-- Custom data migration, scaffolded through drizzle-kit generate --custom.
-- `progress` held one state for a whole request. It now holds one for each part:
-- voice, phone and plan (src/db/automation-parts.ts). A finished setup becomes live
-- in every part and leaves the checker's queue. Anything else is open, and one that
-- waited gets a pass that finds out again what it waits for.
UPDATE "automation_requests" a SET
  "progress" = s."progress",
  "advance_at" = CASE WHEN jsonb_path_exists(s."progress", '$.* ? (@.state != "live")') 
    THEN CASE WHEN a."progress"->>'state' = 'waiting' THEN now() ELSE a."advance_at" END END
FROM (
  SELECT r."id", jsonb_strip_nulls(jsonb_build_object(
    'voice', CASE WHEN r."voice_draft_id" IS NOT NULL
      THEN jsonb_build_object('state', CASE WHEN f."voice" THEN 'live' ELSE 'open' END) END,
    -- A number that was removed since was still seen to, so nothing attaches it again.
    'phone', CASE WHEN r."parts" ? 'phone' OR r."job_setup"->>'combined' = 'true'
      THEN jsonb_build_object('state', CASE WHEN f."voice" AND (r."progress" IS NULL OR f."line") THEN 'live' ELSE 'open' END) END,
    'plan', CASE WHEN r."job_draft_id" IS NOT NULL OR r."parts" ? 'outbound' OR r."job_setup" IS NOT NULL
      THEN jsonb_build_object('state', CASE WHEN f."plan" THEN 'live' ELSE 'open' END) END
  )) AS "progress"
  FROM "automation_requests" r CROSS JOIN LATERAL (
    SELECT
      EXISTS (SELECT 1 FROM "voice_agent_proposals" p WHERE p."workspace_id" = r."workspace_id"
        AND p."id"::text = r."voice_receipt"->>'revision' AND p."published_version_id" IS NOT NULL) AS "voice",
      EXISTS (SELECT 1 FROM "voice_agent_lines" l WHERE l."workspace_id" = r."workspace_id"
        AND l."agent_id"::text = r."voice_receipt"->>'savedId' AND l."number_id" IS NOT NULL) AS "line",
      EXISTS (SELECT 1 FROM "job_drafts" d
        JOIN "job_plan_versions" v ON v."workspace_id" = d."workspace_id" AND v."id" = d."version_id"
        WHERE d."workspace_id" = r."workspace_id" AND d."id" = r."job_draft_id"
          AND (d."started_job_id" IS NOT NULL OR (v."approved_at" IS NOT NULL
            AND jsonb_array_length(d."proposed_triggers") <=
              (SELECT count(*) FROM jsonb_object_keys(d."applied_triggers"))))) AS "plan"
  ) f
) s WHERE s."id" = a."id";
