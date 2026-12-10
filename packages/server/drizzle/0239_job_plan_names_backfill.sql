-- Versions written before names existed take theirs from the goal: its text on one line, cut to 60 characters.
UPDATE "job_plan_versions" SET "name" = CASE
  WHEN char_length("line") <= 60 THEN "line"
  ELSE rtrim(left("line", 59)) || '…'
END
FROM (
  SELECT "id" AS "version_id",
    coalesce(nullif(btrim(regexp_replace("goal", '\s+', ' ', 'g')), ''), 'Untitled job') AS "line"
  FROM "job_plan_versions" WHERE "name" IS NULL
) AS "source"
WHERE "id" = "source"."version_id";
