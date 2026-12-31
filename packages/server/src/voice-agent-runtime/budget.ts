import type { CustomerChannel } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';

/** What an operator allows voice and text runtimes to spend. */
export type RuntimeLimits = {
  limits?:
    | {
        deploymentCallMinutes?: number | undefined;
        simultaneousCalls?: number | undefined;
        callMinutes?: number | undefined;
        replies?: number | undefined;
      }
    | undefined;
};

/** Minutes of the day's budget outbound calls leave to people calling in. */
const INBOUND_MINUTES = 30;

/** Whether the deployment's phone budget has room for a call. The caller holds its lock. */
export async function phoneBudgetLeft(tx: Tx, seconds: number, options: RuntimeLimits) {
  const [used] = await tx<{ seconds: string }[]>`
    select retainer_customer_phone_seconds()::text as seconds`;
  const limit = (options.limits?.deploymentCallMinutes ?? 1200) * 60;
  return Number(used?.seconds ?? 0) + seconds <= limit;
}

export async function cutoffs(
  tx: Tx,
  workspace: string,
  channel: CustomerChannel,
  seconds: number,
  options: RuntimeLimits,
  direction: 'inbound' | 'outbound' = 'inbound',
) {
  await tx`select pg_advisory_xact_lock(17235, hashtext(${workspace}))`;
  const [usage] = await tx<{ active: number; seconds: number; replies: number }[]>`
    select count(*) filter (where (status = 'open' and deadline > now())
        or (status = 'ringing' and least(deadline, admission_expires_at) > now()))::int as active,
      coalesce(sum(greatest(0, extract(epoch from (
        case when ended_at is not null then ended_at
          when status = 'ringing' and admission_expires_at <= now() then created_at
          else deadline end - greatest(created_at, date_trunc('day', now(), 'UTC')))))),0)::int as seconds,
      coalesce(sum(turns) filter (where line_id is null and created_at >= date_trunc('day', now(), 'UTC')),0)::int
        + (select count(*) from customer_messages m where m.workspace_id = ${workspace}
            and m.dispatched_at >= date_trunc('day', now(), 'UTC'))::int as replies
    from customer_conversations where workspace_id = ${workspace} and channel = ${channel}
      and created_at >= date_trunc('day', now(), 'UTC') - interval '1 day'
      and greatest(created_at, deadline, ended_at) >= date_trunc('day', now(), 'UTC')`;
  let places = options.limits?.simultaneousCalls ?? 3;
  let minutes = options.limits?.callMinutes ?? 120;
  if (direction === 'outbound') {
    // One place and part of the day stay free for people calling in.
    places = Math.max(1, places - 1);
    minutes -= Math.min(INBOUND_MINUTES, minutes / 4);
  }
  if (
    channel === 'voice' &&
    ((usage?.active ?? 0) >= places || (usage?.seconds ?? 0) + seconds > minutes * 60)
  )
    throw new AppError(429, 'customer_call_limit', 'The workspace call limit has been reached');
  if (channel === 'text' && (usage?.replies ?? 0) >= (options.limits?.replies ?? 500))
    throw new AppError(429, 'customer_reply_limit', 'The workspace reply limit has been reached');
}
