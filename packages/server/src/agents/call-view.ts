import type {
  AssignmentCall,
  CustomerFinish,
  CustomerModel,
  CustomerOutcome,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import type { Tx } from '../db/tx.js';

/** An assignment's phone calls, as its prompt, its members and their agents read them. */

/** An agent's call, as it is stored. `caller_number` is the person's, whoever called. */
export type AgentCallRow = {
  id: string;
  workspace_id: string;
  plan_id: string | null;
  plan_version_id: string | null;
  run_id: string | null;
  job_id: string | null;
  job_action_id: string | null;
  from_number_id: string;
  caller_number: string | null;
  direction: 'inbound' | 'outbound';
  provider_call_sid: string | null;
  hangup_reason: 'machine' | 'stopped' | null;
  status: 'ringing' | 'open' | 'ended';
  admission_hash: string | null;
  token_hash: string | null;
  admission_expires_at: Date;
  deadline: Date;
  model: CustomerModel;
  turns: number;
  started_at: Date | null;
  ended_at: Date | null;
  created_at: Date;
  finish: CustomerFinish | null;
  outcome: CustomerOutcome | null;
  event_id: string | null;
};

/** Tells an agent's call from a voice agent's. Both are kept in one table until step 5. */
export const isAgentCall = (tx: Tx, of: Fragment = tx``) =>
  tx`(${of}channel='voice' and ${of}agent_id is null and ${of}preview_by is null
    and ${of}from_number_id is not null)`;

type CallRow = {
  id: string;
  direction: 'inbound' | 'outbound';
  person: string | null;
  status: string;
  outcome: CustomerOutcome | null;
  event_id: string | null;
  run_id: string | null;
  job_action_id: string | null;
  since: Date;
};

const callRows = (tx: Tx, workspaceId: string, jobId: string, which: Fragment) =>
  tx<CallRow[]>`select c.id,c.direction,c.caller_number as person,c.status,c.outcome,c.event_id,
      c.run_id,c.job_action_id,coalesce(c.started_at,c.created_at) as since
    from customer_conversations c where c.workspace_id=${workspaceId} and c.job_id=${jobId}
      and ${isAgentCall(tx, tx`c.`)} and ${which}`;

export const callView = ({
  id,
  direction,
  person,
  outcome,
  event_id,
}: CallRow): AssignmentCall => ({
  id,
  direction,
  person,
  outcome,
  eventId: event_id,
});

/** The calls behind these leases or these actions, by either ID. */
export async function callsOf(tx: Tx, workspaceId: string, jobId: string, ids: readonly string[]) {
  const rows = ids.length
    ? await callRows(
        tx,
        workspaceId,
        jobId,
        tx`(c.run_id=any(${[...ids]}::uuid[]) or c.job_action_id=any(${[...ids]}::uuid[]))`,
      )
    : [];
  return new Map(
    rows.flatMap((row) =>
      [row.run_id, row.job_action_id].flatMap((id) => (id ? [[id, callView(row)] as const] : [])),
    ),
  );
}

/** The call an assignment is on now, ringing or open. */
export async function liveCall(tx: Tx, workspaceId: string, jobId: string) {
  const [row] = await callRows(
    tx,
    workspaceId,
    jobId,
    tx`exists(select 1 from job_runs line where line.id=c.run_id and line.state='leased')`,
  );
  return (
    row && {
      ...callView(row),
      state: row.status === 'open' ? ('open' as const) : ('ringing' as const),
      since: row.since.toISOString(),
    }
  );
}

/**
 * What a run that is going on is told of a call that came in (§6.3). It is no
 * event: those wait until the call is over.
 */
export async function liveCallNote(
  tx: Tx,
  workspaceId: string,
  jobId: string,
  /** Only a call that began after this, so the model is not told at every step. */
  after: Date | null,
) {
  const call = await liveCall(tx, workspaceId, jobId);
  if (!call || (after && new Date(call.since) < after)) return [];
  return [
    `[live call] ${call.person ?? 'Someone who hides their number'} is on the phone with your voice now, since ${call.since}. New events wait until the call is over, and nothing can be sent to this person before that. Finish what you are doing, then end this run with wait and \`for: "call"\`: the call's result wakes you.`,
  ];
}
