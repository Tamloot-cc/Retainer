import { jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { failedRuns, reserveJobAction, saveRefusedCall } from './actions.js';
import { admitJob } from './authority.js';
import { heldByCall } from './state.js';
import {
  type AssignmentLease,
  functionGrant,
  type JobAction,
  type JobActionRequest,
  type Json,
} from './types.js';

/** One tool call of the model, with its operation, account and targets resolved by the server. */
export type DecidedCall = Omit<JobActionRequest, 'intent'> & {
  /** Refused before it could be reserved, such as an input that does not parse. It keeps its place. */
  refused?: { code: string; result?: Json };
};
export type NewDecision = {
  /** The answer's number within its run, from 1. A save is keyed by the run and this. */
  number: number;
  /** Of the model's answer as it arrived, so a retried save is told from a different answer. */
  hash: string;
  message?: string;
  calls: DecidedCall[];
  /** The ending tool's input, when the answer ends the run. */
  ending?: Json;
  /** The last delivery the model had read when it answered. */
  inboxSeq: string;
  usage?: Json;
  modelUsd?: number;
  /** The server's own decision, such as calling a routine: no answer of a model is counted. */
  own?: true;
};
export type SavedDecision = {
  id: string;
  run_id: string;
  number: number;
  message: string | null;
  ending: Json | null;
  inbox_seq: string;
  calls: JobAction[];
};

/** The run itself can't go on: not a refusal of one call. */
export const endsRun = (error: unknown) =>
  !(error instanceof AppError) ||
  error.status >= 500 ||
  ['stale_lease', 'job_authority_lost', 'intent_conflict'].includes(error.code);

type Row = Omit<SavedDecision, 'calls'> & { request_hash: string };
const columns = (tx: Tx) =>
  tx`id,run_id,number,message,ending,inbox_seq::text as inbox_seq,request_hash`;

async function callsOf(tx: Tx, lease: AssignmentLease, decisions: readonly string[]) {
  return tx<JobAction[]>`select * from assignment_actions
    where workspace_id=${lease.workspaceId} and assignment_id=${lease.jobId}
      and decision_id=any(${[...decisions]}::uuid[]) order by position`;
}

/** The answer this run already saved under a number, with its calls, or nothing. */
export async function findDecision(
  tx: Tx,
  lease: AssignmentLease,
  number: number,
  hash: string,
): Promise<SavedDecision | undefined> {
  const [saved] = await tx<Row[]>`select ${columns(tx)} from assignment_decisions
    where workspace_id=${lease.workspaceId} and run_id=${lease.runId} and number=${number}`;
  if (!saved) return;
  if (saved.request_hash !== hash)
    throw new AppError(
      409,
      'decision_conflict',
      'this run already saved a different answer under this number',
    );
  const { request_hash: _hash, ...decision } = saved;
  return { ...decision, calls: await callsOf(tx, lease, [saved.id]) };
}

/**
 * Saves a model's whole answer before any of it is carried out (agents-rebuild
 * step 1 §5.1). Each call is an ordinary reserved action, so its limits,
 * authority and charge are settled here. A call that can't be reserved keeps
 * its place as failed. Saving the same answer again returns the first save and
 * counts and charges nothing.
 */
export async function saveDecision(
  tx: Tx,
  lease: AssignmentLease,
  decision: NewDecision,
): Promise<SavedDecision> {
  const admission = await admitJob(tx, lease);
  const prior = await findDecision(tx, lease, decision.number, decision.hash);
  if (prior) return prior;
  if (admission.agent && !decision.own) {
    const [past] =
      await tx`select 1 from assignments where id=${lease.jobId} and handover is not null
      and (handover->>'runId'<>${lease.runId} or (handover->>'number')::integer<>${decision.number})`;
    if (past)
      throw new AppError(409, 'limit_reached', 'The handover answer has already been saved.');
  }
  const [run] = await tx<{ answers: number }[]>`update assignment_runs
    set model_answers=model_answers+${decision.own ? 0 : 1},model_usd=model_usd+${decision.modelUsd ?? 0}::numeric
    where workspace_id=${lease.workspaceId} and id=${lease.runId} returning model_answers as answers`;
  const [last] = await tx<{ number: number }[]>`select coalesce(max(number),0) as number
    from assignment_decisions where workspace_id=${lease.workspaceId} and run_id=${lease.runId}`;
  if (!run || decision.number !== (last?.number ?? 0) + 1)
    throw new AppError(409, 'decision_conflict', 'answers of a run are saved in their order');
  const [saved] = await tx<Row[]>`
    insert into assignment_decisions(workspace_id,assignment_id,run_id,number,message,ending,inbox_seq,
      request_hash,usage,model_usd)
    values(${lease.workspaceId},${lease.jobId},${lease.runId},${decision.number},
      ${decision.message ?? null},${decision.ending === undefined ? null : tx.json(jsonValue(decision.ending))},
      ${decision.inboxSeq}::bigint,${decision.hash},
      ${decision.usage === undefined ? null : tx.json(jsonValue(decision.usage))},
      ${decision.modelUsd ?? 0}::numeric)
    returning ${columns(tx)}`;
  if (!saved) throw new Error('job decision insert returned no row');
  for (const [position, { refused, ...asked }] of decision.calls.entries()) {
    // One call of a function at a time: a new one would repeat the steps the open one finished.
    const call =
      asked.operation.kind === 'function'
        ? { ...asked, targets: [`function:${functionGrant(asked.operation)}`] }
        : asked;
    const [next] = await tx<{ id: string }[]>`select uuidv7() as id`;
    if (!next) throw new Error('could not allocate an action ID');
    const intent = {
      scope: 'call' as const,
      actionId: next.id,
      decisionId: saved.id,
      position,
    };
    if (refused) {
      await saveRefusedCall(tx, lease, { ...call, intent }, refused.code, refused.result);
      continue;
    }
    try {
      await tx.savepoint((sp) => reserveJobAction(sp as unknown as Tx, lease, { ...call, intent }));
    } catch (error) {
      if (!(error instanceof AppError) || endsRun(error)) throw error;
      await saveRefusedCall(
        tx,
        lease,
        { ...call, intent },
        error.code,
        error.details ? (jsonValue(error.details) as Json) : null,
      );
    }
  }
  const { request_hash: _hash, ...row } = saved;
  return { ...row, calls: await callsOf(tx, lease, [saved.id]) };
}

/**
 * The answers this run continues from, oldest first: its own, whichever lease
 * saved them, and those of the runs that failed since one last settled. Their
 * deliveries came back to this run, and so does what was already decided about them.
 */
export async function openDecisions(tx: Tx, lease: AssignmentLease): Promise<SavedDecision[]> {
  await admitJob(tx, lease);
  const runs = [lease.runId, ...(await failedRuns(tx, lease)).map(({ id }) => id)];
  const decisions = await tx<Omit<SavedDecision, 'calls'>[]>`
    select d.id,d.run_id,d.number,d.message,d.ending,d.inbox_seq::text as inbox_seq
    from assignment_decisions d join assignment_runs r on r.workspace_id=d.workspace_id and r.id=d.run_id
    where d.workspace_id=${lease.workspaceId} and d.assignment_id=${lease.jobId}
      and d.run_id=any(${runs}::uuid[]) order by r.number,d.number`;
  const calls = await callsOf(
    tx,
    lease,
    decisions.map(({ id }) => id),
  );
  return decisions.map((decision) => ({
    ...decision,
    calls: calls.filter((call) => call.decision_id === decision.id),
  }));
}

/**
 * Whether runs that failed since the job last settled left answers a new run must
 * continue: answers with a call not yet carried out. An answer whose calls all
 * finished holds the job to nothing, so it takes its plan's newer version.
 */
export async function hasDecisionsToRecover(tx: Tx, workspaceId: string, jobId: string) {
  const [row] = await tx`select 1 from assignment_decisions d join assignment_runs r
    on r.workspace_id=d.workspace_id and r.id=d.run_id
    where d.workspace_id=${workspaceId} and d.assignment_id=${jobId} and r.kind='run' and r.state in ('failed','fenced')
      and exists(select 1 from assignment_actions a where a.workspace_id=d.workspace_id
        and a.decision_id=d.id and (a.status='pending'
          -- A call its function saved is the run's to place.
          or exists(select 1 from assignment_actions s where s.parent_id=a.id and s.kind='call'
            and s.status='pending' and s.dispatch_state='reserved')))
      and r.number>(select coalesce(max(number),0) from assignment_runs
        where assignment_id=${jobId} and kind='run' and state='settled') limit 1`;
  return !!row;
}

/**
 * What an agent did, in any run, whose result is not known. A function waits
 * here while one of its steps does. Steps come before the call they belong to.
 * What a phone call that is still on asked for is that call's to settle.
 */
export async function unresolvedActions(tx: Tx, lease: AssignmentLease): Promise<JobAction[]> {
  await admitJob(tx, lease);
  const actions = await unknownActions(tx, lease.workspaceId, lease.jobId);
  if (!actions.length) return actions;
  const held = await tx<{ id: string }[]>`select a.id from assignment_actions a
    where a.workspace_id=${lease.workspaceId} and a.id=any(${actions.map(({ id }) => id)}::uuid[])
      and ${heldByCall(tx, tx`a`)}`;
  return actions.filter(({ id }) => !held.some((other) => other.id === id));
}

/**
 * Whether the action `a` has a result nobody knows: `dispatchState` in SQL. A local step or a read
 * whose worker is gone is asked again, so only a write or a send outside counts.
 */
export const isUnknown = (tx: Tx) => tx`(a.decision_id is not null or a.parent_id is not null)
  and a.dispatch_state is distinct from 'reserved'
  and a.kind not in ('agent_tool','record_write','model')
  and not (a.kind='tool' and a.effect_class='read')
  and (a.status='unknown' or a.status='pending' and a.dispatch_state='submitted'
    and not exists(select 1 from assignment_runs r where r.id=a.dispatch_run_id and r.fence=a.dispatch_fence
      and r.state='leased' and r.lease_until>clock_timestamp()))`;

/** The same list without a lease, for the open items a person or the prompt is shown. */
export async function unknownActions(tx: Tx, workspaceId: string, jobId: string) {
  return [
    ...(await tx<
      JobAction[]
    >`select a.* from assignment_actions a where a.workspace_id=${workspaceId}
      and a.assignment_id=${jobId} and ${isUnknown(tx)} order by a.parent_id is null,a.id`),
  ];
}

/** What an assignment's model answers have cost so far, over all its runs. */
export async function modelSpend(tx: Tx, workspaceId: string, jobId: string) {
  const [row] = await tx<{ usd: string }[]>`select coalesce(sum(model_usd),0)::text as usd
    from assignment_runs where workspace_id=${workspaceId} and assignment_id=${jobId}`;
  return Number(row?.usd ?? 0);
}
