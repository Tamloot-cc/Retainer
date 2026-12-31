-- Custom data migration, scaffolded through drizzle-kit generate --custom.
-- Take the latest model ending first. An earlier finish no longer counts after a wait.
update jobs j set model_finish=jsonb_build_object('at', latest.finished_at, 'outcome', latest.outcome)
from jobs a cross join lateral (
  select r.finished_at, r.reported_ending->>'kind' as ending, r.reported_ending->>'outcome' as outcome
  from job_runs r
    where r.workspace_id=a.workspace_id and r.job_id=a.id and kind='run' and state='settled'
      and not exists(select 1 from job_inbox i where i.workspace_id=r.workspace_id
        and i.run_id=r.id and i.payload ? 'routine')
    order by number desc limit 1
) latest
where j.workspace_id=a.workspace_id and j.id=a.id and a.plan_kind='agent'
  and a.ended_at is null and a.model_finish is null and latest.ending='finish';
