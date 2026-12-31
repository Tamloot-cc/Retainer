import { expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();

it('removes retired objects and references, including policy and function bodies', async () => {
  const sql = db.owner;
  const old = String.raw`(^|_)(jobs?|plan|automation|automations|voice_agent|voice_agents|focus_record|settled_for_jobs)(_|$)`;
  // The extension queue, its task token and shared usage IDs have separate lifetimes.
  const found = await sql`
   with names as (
    select 'relation' as kind,relname as name from pg_class where relnamespace='public'::regnamespace
    union all select 'constraint',conname from pg_constraint where connamespace='public'::regnamespace
    union all select 'policy',polname from pg_policy
    union all select 'function',proname from pg_proc where pronamespace='public'::regnamespace
    union all select 'column',attname from pg_attribute a join pg_class t on a.attrelid=t.oid
     where t.relnamespace='public'::regnamespace and t.relkind='r' and not a.attisdropped
       and not (a.attname='job_id' and t.relname in ('ai_usage','extension_attempts','extension_suggestions','webhook_receipts','gmail_outbox'))
   )
   select kind,name from names where name ~ ${old}
     and name !~ '^(extension_|webhook_receipts_job|agent_tasks_job|retainer_extension_job|prepared_job_id|job_token_hash|gmail_outbox_job|agent_tasks_extension_job_id|assignment_actions_extension_job_id|retainer_partial_release_job$|extension_job_id$)'
   union all select 'body',proname from pg_proc where pronamespace='public'::regnamespace
     and prosrc ~ '(^|[^a-z_])(jobs|job_[a-z_]+|voice_agents?|voice_agent_[a-z_]+|automation_[a-z_]+|customer_messages|customer_action_calls|caller_kind|settled_for_jobs|plan_id|plan_version_id)([^a-z_]|$)'
     and proname not in ('retainer_extension_jobs_due','retainer_admit_secret_run','retainer_partial_release_job')
   order by 1,2`;
  expect(found).toEqual([]);
  const secured = await sql`select relname from pg_class t where relnamespace='public'::regnamespace
  and relname in ('records','record_links','record_identifiers','field_assertions','event_records','event_links','event_bodies','facts','fact_sources','calendar_entries','calendar_entry_calendars')
  and relrowsecurity and exists(select from pg_policy where polrelid=t.oid and polpermissive)`;
  expect(secured).toHaveLength(11);
});
