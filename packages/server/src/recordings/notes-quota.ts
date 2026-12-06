import type { Tx } from '../db/tx.js';

export type NotesQuota = { perDay: number; perMonth: number };

type Period = { day: number; month: number; next_day: Date; next_month: Date; today: string };

/** Reserves a workspace model call, or returns when its exhausted quota resets. */
export async function reserveNotesCall(tx: Tx, workspaceId: string, quota: NotesQuota) {
  await tx`select pg_advisory_xact_lock(21092::int4,hashtext(${workspaceId}))`;
  const [period] = await tx<Period[]>`with utc as (select clock_timestamp() at time zone 'UTC' as t)
    select t::date::text as today, ((t::date+1)::timestamp at time zone 'UTC') as next_day,
      ((date_trunc('month',t)+interval '1 month') at time zone 'UTC') as next_month,
      coalesce((select count from recording_notes_days where day=t::date),0)::int as day,
      (select coalesce(sum(count),0)::int from recording_notes_days where day>=date_trunc('month',t)::date) as month
    from utc`;
  if (!period) throw new Error('notes quota clock unavailable');
  if (period.month >= quota.perMonth) return period.next_month;
  if (period.day >= quota.perDay) return period.next_day;
  await tx`insert into recording_notes_days(workspace_id,day,count)
    values(${workspaceId},${period.today}::date,1)
    on conflict(workspace_id,day) do update set count=recording_notes_days.count+1`;
  return null;
}
