import type { CustomerFinish, CustomerOutcome, CustomerTranscript } from '@retainer/shared';
import { resolveJobAction } from '../assignment-runtime/actions.js';
import { endCallLease } from '../assignment-runtime/call-lease.js';
import {
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
} from '../assignment-runtime/delivery.js';
import { lockJob } from '../assignment-runtime/state.js';
import type { JobAction, JobInput } from '../assignment-runtime/types.js';
import { recordUsage } from '../channel-runtime/usage.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { discardCallAudio } from '../recordings/service.js';
import { logCall } from './call-log.js';
import { type AgentCallRow, isAgentCall } from './call-view.js';

/**
 * How an agent's call ends (agents-rebuild-step-3 §6.5). It needs nothing but
 * the database, so any worker can end a call whose time is up.
 */

/** Why Retainer hung up says more than what Twilio or the runtime report. */
const HANGUP_OUTCOME = { machine: 'voicemail', stopped: 'canceled' } as const;

/** The call under its own lock, which comes before the assignment's everywhere. */
export async function lockCall(tx: Tx, workspaceId: string, id: string) {
  const [row] = await tx<AgentCallRow[]>`select * from customer_conversations
    where workspace_id=${workspaceId} and id=${id} and ${isAgentCall(tx)} for no key update`;
  return row;
}

type Ending = {
  outcome: CustomerOutcome;
  reason?: string;
  finish?: CustomerFinish;
};

/**
 * What is known of the dial, on its action: that Twilio took it, or that
 * nobody knows. The caller holds the call. Its own event tells the assignment.
 */
export async function settleDial(
  tx: Tx,
  call: Pick<
    AgentCallRow,
    'id' | 'workspace_id' | 'assignment_action_id' | 'provider_call_sid' | 'started_at'
  >,
) {
  if (!call.assignment_action_id) return;
  const [action] = await tx<
    Pick<JobAction, 'dispatch_nonce' | 'dispatch_state' | 'status'>[]
  >`select dispatch_nonce,dispatch_state,status from assignment_actions
    where workspace_id=${call.workspace_id} and id=${call.assignment_action_id}`;
  const rang = !!(call.provider_call_sid || call.started_at);
  if (
    !action?.dispatch_nonce ||
    action.dispatch_state !== 'submitted' ||
    !(action.status === 'pending' || (rang && action.status === 'unknown'))
  )
    return;
  await resolveJobAction(
    tx,
    call.workspace_id,
    call.assignment_action_id,
    action.dispatch_nonce,
    rang
      ? {
          status: 'done',
          result: { callId: call.id },
          ...(call.provider_call_sid && { providerMessageId: call.provider_call_sid }),
        }
      : { status: 'unknown', errorCode: 'dispatch_unconfirmed' },
    false,
  );
}

/**
 * The one way a call ends (§6.5): its row, its lease, its action, its place on
 * the timeline and its event, together. The caller holds the row. Whoever
 * comes second finds it ended.
 */
export async function closeCall(
  tx: Tx,
  row: AgentCallRow,
  ending: Ending,
): Promise<AgentCallRow | undefined> {
  if (row.status === 'ended') return;
  const ws = row.workspace_id;
  let { outcome } = ending;
  if (row.hangup_reason && !(row.hangup_reason === 'stopped' && outcome === 'answered'))
    outcome = HANGUP_OUTCOME[row.hangup_reason];
  const heard = outcome !== 'voicemail';
  if (!heard) await discardCallAudio(tx, row.id);
  const finish: CustomerFinish = {
    ...ending.finish,
    outcome,
    summary: heard ? (ending.finish?.summary ?? '') : '',
    transcript: heard ? (ending.finish?.transcript ?? []) : [],
  };
  // The voice's model may have repeated what it heard of the mailbox.
  if (!heard) delete finish.trace;
  const [ended] = await tx<AgentCallRow[]>`update customer_conversations
    set status='ended',outcome=${outcome},finish=${tx.json(jsonValue(finish))},admission_hash=null,
      ended_at=clock_timestamp()
    where workspace_id=${ws} and id=${row.id} and status<>'ended' returning *`;
  if (!ended) return;
  await recordUsage(tx, ended, ending.finish?.usage, {
    partial: outcome === 'failed',
    seconds: seconds(ended),
  });
  // Before the assignment's locks. What the agent hears does not depend on it.
  ended.event_id = await logCall(tx, ended);
  if (ended.event_id)
    await tx`update customer_conversations set event_id=${ended.event_id} where id=${row.id}`;
  if (!row.assignment_id || !row.agent_id) return ended;
  await lockPlanRouting(tx, ws, row.agent_id);
  const job = await lockJob(tx, ws, row.assignment_id);
  if (!job) return ended;
  if (row.run_id) await endCallLease(tx, job, row.run_id);
  await settleDial(tx, ended);
  await routeJobDelivery(tx, ws, {
    planId: row.agent_id,
    sourceKind: 'customer_call',
    sourceScope: 'agent',
    sourceId: row.id,
    kind: 'call',
    payload: await callEvent(tx, ended, finish, ending.reason),
    jobIds: [row.assignment_id],
  });
  return ended;
}

async function callEvent(
  tx: Tx,
  row: AgentCallRow,
  { outcome, summary, transcript }: CustomerFinish,
  reason: string | undefined,
): Promise<JobInput> {
  const [number] = await tx<{ number: string }[]>`select number from customer_numbers
    where workspace_id=${row.workspace_id} and id=${row.from_number_id}`;
  const ours = number?.number ?? '';
  const actions = row.run_id
    ? await tx<{ actionId: string; tool: string; status: string }[]>`
        select id as "actionId",coalesce(tool,operation) as tool,status from assignment_actions
        where workspace_id=${row.workspace_id} and assignment_id=${row.assignment_id}
          and first_run_id=${row.run_id} and decision_id is not null order by id`
    : [];
  const said = bounded(transcript);
  return jsonValue({
    channel: 'phone',
    callId: row.id,
    actionId: row.assignment_action_id,
    direction: row.direction,
    from: row.direction === 'inbound' ? row.caller_number : ours,
    to: row.direction === 'inbound' ? ours : row.caller_number,
    outcome,
    reason: reason ?? null,
    startedAt: row.started_at?.toISOString() ?? null,
    endedAt: (row.ended_at ?? new Date()).toISOString(),
    summary: summary || null,
    transcript: said,
    truncated: said.length < transcript.length,
    actions: actions.map((action) => ({ ...action })),
    eventId: row.event_id,
  }) as JobInput;
}

/** Ends a call whose time is up: a ring nobody took, or a stream that was lost. */
export function expireCall(sql: Sql, ws: string, id: string) {
  return inWorkspace(sql, ws, async (tx) => {
    await lockSchemaShared(tx, ws);
    await lockJobConfiguration(tx, ws);
    const row = await lockCall(tx, ws, id);
    if (!row) return;
    const [due] = await tx`select 1 from customer_conversations where id=${id}
      and ((status='ringing' and admission_expires_at<=now())
        or (status='open' and deadline+interval '1 minute'<=now()))`;
    if (!due) return;
    if (row.status === 'open')
      await closeCall(tx, row, { outcome: 'failed', reason: 'stream_lost' });
    else if (row.direction === 'inbound') await closeCall(tx, row, { outcome: 'missed' });
    else
      await closeCall(tx, row, {
        outcome: 'failed',
        reason: row.provider_call_sid ? 'stream_lost' : 'dispatch_unconfirmed',
      });
  });
}

const seconds = (row: AgentCallRow) =>
  row.started_at && row.ended_at
    ? Math.max(0, Math.round((+row.ended_at - +row.started_at) / 1000))
    : 0;

/** What an event keeps of a transcript. The call itself keeps all of it, for `history_read`. */
const EVENT_TRANSCRIPT_CHARS = 200_000;
function bounded(transcript: CustomerTranscript) {
  let left = EVENT_TRANSCRIPT_CHARS;
  const kept: { role: string; text: string; at: string }[] = [];
  for (const { role, text, at } of transcript.toReversed()) {
    left -= text.length;
    if (left < 0) break;
    kept.unshift({ role, text, at });
  }
  return kept;
}
