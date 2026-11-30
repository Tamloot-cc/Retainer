import { randomUUID } from 'node:crypto';
import { cancelJobTasks } from '../agent-runtime/tasks.js';
import { lockCalendarMeetings, lockExtension, type Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import { lockQueue } from './locks.js';

/** Caller holds schema and, when membership changes, member locks first. */
export async function disconnectConnection(
  tx: Tx,
  workspace: string,
  id: string,
  onFrozen?: (keys: string[]) => Promise<void>,
) {
  const [candidate] =
    await tx`select c.installation_id,i.registration_id from extension_connections c
    join extension_installations i on i.id=c.installation_id where c.id=${id}`;
  if (!candidate) return false;
  await lockExtension(tx, workspace, candidate.registration_id);
  await lockQueue(tx, workspace, candidate.installation_id);
  const [connection] = await tx`select c.*,i.generation as installation_generation,i.release_digest
    from extension_connections c join extension_installations i on i.id=c.installation_id where c.id=${id} for update of c`;
  if (!connection || connection.state === 'disconnected') return false;
  await cancelConnectionJobs(tx, id, 'connection_disconnected');
  await tx`delete from extension_schedules where connection_id=${id}`;
  await tx`delete from source_bindings where connection_id=${id}`;
  await tx`delete from source_sync_state where connection_id=${id}`;
  await tx`delete from extension_kv where connection_id=${id}`;
  await tx`update extension_connections set generation=generation+1,state='disconnected',disconnected_at=clock_timestamp(),last_error=null where id=${id}`;
  const calendars = await tx<{ id: string }[]>`update calendars set state='disconnected'
    where connection_id=${id} returning id`;
  const keys = await freezeCalendarCopies(
    tx,
    workspace,
    calendars.map(({ id }) => id),
  );
  await onFrozen?.(keys);
  await tx`select retainer_retire_member_secrets(${connection.installation_id}::uuid,${id}::uuid)`;
  if (connection.disconnect_function_id) {
    const fn = connection.disconnect_function_id,
      input = {},
      cause: string[] = [];
    await tx`insert into extension_jobs(id,workspace_id,installation_id,connection_id,connection_generation,generation,
      release_digest,function_id,input,input_hash,dedupe_key,cause,trigger_kind,run_secrets)
      values(${randomUUID()},${workspace},${connection.installation_id},${id},${connection.generation + 1},${connection.installation_generation},
        ${connection.release_digest},${fn},'{}',${requestHash({ functionId: fn, input, cause })},${`disconnect:${id}:${connection.generation + 1}`},'[]','disconnect','{}')`;
  }
  return true;
}

export async function freezeCalendarCopies(tx: Tx, workspace: string, ids: string[]) {
  if (!ids.length) return [];
  const copies = await tx<{ meeting_key: string }[]>`
    select distinct meeting_key from calendar_copies where calendar_id=any(${ids}::uuid[])
      and state='live' and meeting_key is not null`;
  const keys = copies.map((copy) => copy.meeting_key);
  await lockCalendarMeetings(tx, workspace, keys);
  await tx`update calendar_copies set state='frozen' where calendar_id=any(${ids}::uuid[]) and state='live'`;
  await tx`delete from calendar_busy where calendar_id=any(${ids}::uuid[])`;
  await tx`delete from calendar_entry_calendars where calendar_id=any(${ids}::uuid[])`;
  return keys;
}

export async function disconnectMemberConnections(
  tx: Tx,
  workspace: string,
  owner: string,
  onFrozen?: (keys: string[]) => Promise<void>,
) {
  const rows =
    await tx`select c.id from extension_connections c join extension_installations i on i.id=c.installation_id
    where c.owner_id=${owner} and c.state<>'disconnected' order by i.registration_id,i.id,c.id`;
  for (const row of rows) await disconnectConnection(tx, workspace, row.id, onFrozen);
}

/**
 * Ends a connection's open work: its attempts and its queued, running and
 * waiting jobs are cancelled with `code`, and a job waiting on an agent task
 * ends with its task. Disconnect and reconnect both start with this.
 */
export async function cancelConnectionJobs(tx: Tx, connectionId: string, code: string) {
  await tx`update extension_attempts set status='cancelled',code=${code},finished_at=clock_timestamp()
    where finished_at is null and job_id in(select id from extension_jobs where connection_id=${connectionId})`;
  const cancelled = await tx<
    { id: string }[]
  >`update extension_jobs set status='cancelled',code=${code},lease_owner=null,lease_until=null,run_until=null,updated_at=now()
    where connection_id=${connectionId} and status in ('queued','running','waiting') returning id`;
  await cancelJobTasks(
    tx,
    cancelled.map((job) => job.id),
  );
}
