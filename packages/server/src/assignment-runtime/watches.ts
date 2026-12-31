import { jsonValue, type Tx } from '../db/tx.js';
import { lockPlanRouting, routeJobDelivery } from './delivery.js';
import { lockJob } from './state.js';
import type { AssignmentLease, Json } from './types.js';

export type AssignmentWatch = {
  id: string;
  assignment_id: string;
  agent_id: string;
  record_id: string;
  condition: Json | null;
  reason: string;
};
export type WatchedChange = {
  position: string;
  operation: string;
  fieldKeys: string[];
  at: string;
};

/** The workspace's feed position now. Everything a read returns after this was written at or before it. */
export async function feedPosition(tx: Tx, workspaceId: string) {
  const [row] = await tx<{ position: string }[]>`select position::text as position
    from change_counters where workspace_id=${workspaceId}`;
  return row?.position ?? '0';
}

/**
 * Notes, on the run, that it was shown these records as they were at a feed
 * position read before the records were. A watch set later compares with it.
 */
export async function markSeen(
  tx: Tx,
  lease: AssignmentLease,
  recordIds: readonly string[],
  position: string,
  mode: 'first' | 'latest' = 'latest',
) {
  const ids = [...new Set(recordIds)];
  if (!ids.length) return;
  const seen = Object.fromEntries(ids.map((id) => [id, position]));
  await tx`update assignment_runs set seen_changes=${mode === 'first' ? tx`${tx.json(seen)}::jsonb || seen_changes` : tx`seen_changes || ${tx.json(seen)}::jsonb`}
    where workspace_id=${lease.workspaceId} and id=${lease.runId}`;
}

async function latestChange(
  tx: Tx,
  workspaceId: string,
  recordId: string,
  skipWriter: string | null,
) {
  const [row] = await tx<
    { position: string; operation: string; field_keys: string[]; created_at: Date }[]
  >`select c.position::text as position,c.operation,c.field_keys,c.created_at from record_changes c
    where c.workspace_id=${workspaceId} and c.record_id=${recordId}
    and (${skipWriter}::uuid is null or c.writer_assignment_id is distinct from ${skipWriter}::uuid)
    order by c.position desc limit 1`;
  return row;
}

/**
 * Registers a watch, or answers at once when what it waits for already
 * happened. The caller holds a share lock on the record from before it admitted
 * the lease: a writer that changed the record has committed, and one that has
 * not yet will find this watch when it publishes. So a change is reported once,
 * here or as an event, never both and never neither.
 *
 * `matches` is the condition's answer for the record as it is now, when the
 * watch has one. Without a condition it fires on a change newer than the last
 * one this run was shown, and a record the run never saw starts from its latest.
 * Ignore own writes only for change watches. Conditions see the current record.
 */
export async function setWatch(
  tx: Tx,
  lease: AssignmentLease,
  input: {
    recordId: string;
    condition: Json | null;
    matches?: boolean;
    reason: string;
    actionId: string;
  },
): Promise<{ id: string } | { fired: true; change: WatchedChange | null }> {
  const [prior] = await tx<{ id: string }[]>`select id from assignment_watches
    where workspace_id=${lease.workspaceId} and action_id=${input.actionId}`;
  if (prior) return prior;
  const latest = await latestChange(
    tx,
    lease.workspaceId,
    input.recordId,
    input.condition === null ? lease.jobId : null,
  );
  const change = latest
    ? {
        position: latest.position,
        operation: latest.operation,
        fieldKeys: latest.field_keys,
        at: latest.created_at.toISOString(),
      }
    : null;
  // The result shows the run this change, so a watch it sets next waits for a newer one.
  const fired = async () => {
    if (change) await markSeen(tx, lease, [input.recordId], change.position);
    return { fired: true as const, change };
  };
  if (input.condition !== null) {
    if (input.matches) return fired();
  } else {
    const [run] = await tx<
      { seen: string | null }[]
    >`select seen_changes->>${input.recordId} as seen
      from assignment_runs where workspace_id=${lease.workspaceId} and id=${lease.runId}`;
    if (change && run?.seen != null && BigInt(change.position) > BigInt(run.seen)) {
      // Show only changes from other writers.
      const [since] = await tx<{ keys: string[] }[]>`
        select coalesce(jsonb_agg(distinct k.key),'[]'::jsonb) as keys from (
          select c.field_keys from record_changes c where c.workspace_id=${lease.workspaceId}
            and c.record_id=${input.recordId} and c.position>${run.seen}::bigint
          and c.writer_assignment_id is distinct from ${lease.jobId}::uuid) c, jsonb_array_elements_text(c.field_keys) k(key)`;
      change.fieldKeys = since?.keys ?? change.fieldKeys;
      return fired();
    }
  }
  const [made] = await tx<{ id: string }[]>`
    insert into assignment_watches(workspace_id,assignment_id,record_id,condition,seen_change_id,reason,action_id)
    values(${lease.workspaceId},${lease.jobId},${input.recordId},
      ${input.condition === null ? null : tx.json(jsonValue(input.condition))},
      ${latest?.position ?? '0'}::bigint,${input.reason},${input.actionId}) returning id`;
  if (!made) throw new Error('watch insert returned no row');
  return made;
}

export async function cancelWatch(tx: Tx, workspaceId: string, jobId: string, id: string) {
  const [row] = await tx`update assignment_watches set cancelled_at=clock_timestamp()
    where workspace_id=${workspaceId} and assignment_id=${jobId} and id=${id}
      and cancelled_at is null and fired_at is null returning id`;
  return !!row;
}

export function pendingWatches(tx: Tx, workspaceId: string, jobId: string) {
  return tx<Omit<AssignmentWatch, 'agent_id'>[]>`select id,assignment_id,record_id,condition,reason
    from assignment_watches where workspace_id=${workspaceId} and assignment_id=${jobId}
      and cancelled_at is null and fired_at is null order by created_at,id`;
}

type WatchMatcher = (tx: Tx, workspaceId: string, watch: AssignmentWatch) => Promise<boolean>;

/** A change a write transaction publishes to the feed, as a watch sees it. */
export type PublishedChange = {
  mergedInto: string | null;
  recordId: string;
  operation: string;
  fieldKeys: readonly string[];
};

/**
 * Fires the pending watches on records a write transaction changed, inside
 * that transaction and while it still holds the records. It sees every change
 * the feed records, a delete or a merge included. The writer's own assignment
 * is skipped: its writes never wake it. A watch's condition is evaluated
 * against the record as this transaction leaves it.
 */
export async function fireRecordWatches(
  tx: Tx,
  workspaceId: string,
  changes: readonly PublishedChange[],
  writerJobId: string | null,
  conditionMatches: WatchMatcher,
) {
  if (!changes.length) return;
  const watches = await tx<
    AssignmentWatch[]
  >`select w.id,w.assignment_id,j.agent_id,w.record_id,w.condition,w.reason
    from assignment_watches w join assignments j on j.workspace_id=w.workspace_id and j.id=w.assignment_id
    where w.workspace_id=${workspaceId} and w.record_id=any(${changes.map((c) => c.recordId)}::uuid[])
      and w.cancelled_at is null and w.fired_at is null and j.ended_at is null and j.test is null
      and (${writerJobId}::uuid is null or w.assignment_id<>${writerJobId}::uuid)
    order by j.agent_id,w.assignment_id,w.id`;
  for (const watch of watches) {
    let change = changes.find((c) => c.recordId === watch.record_id);
    if (!change) continue;
    const survivor = change.operation === 'merge' && change.mergedInto;
    if (survivor) {
      // Cancellation locks the assignment before the watch. Transfer in the same order.
      await lockPlanRouting(tx, workspaceId, watch.agent_id);
      await lockJob(tx, workspaceId, watch.assignment_id);
      const [moved] = await tx`update assignment_watches set record_id=${survivor}
        where id=${watch.id} and fired_at is null and cancelled_at is null returning id`;
      if (!moved || watch.condition === null) continue;
      watch.record_id = survivor;
      change = changes.find((c) => c.recordId === survivor) ?? {
        ...change,
        recordId: survivor,
        mergedInto: null,
        fieldKeys: [],
      };
    }
    // A condition that can no longer be checked, as when its field was retired, must not
    // fail the write. The watch fires and says so: the assignment looks for itself.
    const condition = { invalid: false };
    // A deleted, merged or retracted record cannot meet a condition any more: the assignment is told.
    const gone =
      change.operation === 'delete' ||
      change.operation === 'retract' ||
      (change.operation === 'merge' && change.mergedInto !== null);
    if (watch.condition !== null && !gone) {
      const matched = await tx
        .savepoint((sp) => conditionMatches(sp as unknown as Tx, workspaceId, watch))
        .catch(() => {
          condition.invalid = true;
          return true;
        });
      if (!matched) continue;
    }
    // The locks a stop or a cancellation takes, in their order, before the watch is claimed.
    if (!survivor) {
      await lockPlanRouting(tx, workspaceId, watch.agent_id);
      await lockJob(tx, workspaceId, watch.assignment_id);
    }
    const [claimed] = await tx`update assignment_watches set fired_at=clock_timestamp()
      where id=${watch.id} and fired_at is null and cancelled_at is null returning id`;
    if (!claimed) continue;
    await routeJobDelivery(tx, workspaceId, {
      planId: watch.agent_id,
      sourceKind: 'watch',
      sourceScope: watch.assignment_id,
      sourceId: watch.id,
      kind: 'watch',
      payload: {
        watchId: watch.id,
        recordId: watch.record_id,
        reason: watch.reason,
        change: { operation: change.operation, fieldKeys: [...change.fieldKeys] },
        ...(condition.invalid && { conditionInvalid: true }),
      },
      jobIds: [watch.assignment_id],
      // The delivery is not an effect of the writer's plan on itself: another assignment asked for it.
    });
  }
}
