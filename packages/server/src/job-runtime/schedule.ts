import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import { nextInZone } from './cron.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export function jobScheduleDueAt(triggerId: string, tick: Date): Date {
  const jitterSeconds =
    Number.parseInt(requestHash([triggerId, tick.toISOString()]).slice(0, 8), 16) % 60;
  return new Date(tick.getTime() + jitterSeconds * 1000);
}

export async function rescheduleJobsInZone(tx: Tx, workspaceId: string, zone: string) {
  const rows = await tx<{ id: string; cron: string; now: Date }[]>`
    select t.id,t.source_spec->>'cron' as cron,statement_timestamp() as now from job_triggers t
    join job_plans p on p.workspace_id=t.workspace_id and p.id=t.plan_id
    left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where t.workspace_id=${workspaceId} and t.source_kind='schedule' and t.status='enabled'
      and v.consent_scope->>'zone' is null order by t.id`;
  for (const { id, cron, now } of rows) {
    const next = nextInZone(cron, now, zone);
    await tx`update job_triggers set next_tick_at=${next},due_at=${jobScheduleDueAt(id, next)}
      where workspace_id=${workspaceId} and id=${id}`;
  }
}

/**
 * Coalesce an outage to the latest elapsed cron tick. Search back from now
 * first so a frequent schedule doesn't enumerate ticks for the whole outage.
 * Around an offset change, start before it so the cron helper can see wall
 * times delayed by the transition.
 */
export function latestJobScheduleTick(cron: string, zone: string, first: Date, now: Date): Date {
  if (now <= first) return first;
  const offset = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'longOffset' });
  const offsetAt = (date: Date) =>
    offset.formatToParts(date).find((part) => part.type === 'timeZoneName')?.value;
  const nowMs = now.getTime();
  const firstMs = first.getTime();
  const offsetChanged = offsetAt(now) !== offsetAt(new Date(nowMs - DAY_MS));
  let lookback = offsetChanged ? DAY_MS : MINUTE_MS;
  let lower = Math.max(firstMs, nowMs - lookback);
  let candidate = nextInZone(cron, new Date(lower), zone);
  while (candidate > now && lower > firstMs) {
    lookback *= 2;
    lower = Math.max(firstMs, nowMs - lookback);
    candidate = nextInZone(cron, new Date(lower), zone);
  }
  let tick = first;
  while (candidate <= now) {
    tick = candidate;
    candidate = nextInZone(cron, tick, zone);
  }
  return tick;
}
