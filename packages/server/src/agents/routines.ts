import type { AgentEnding, AgentManifest } from '@retainer/shared';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { readAction } from '../job-runtime/actions.js';
import { admitJob } from '../job-runtime/authority.js';
import { unknownActions } from '../job-runtime/decisions.js';
import { isOnCall, testOf } from '../job-runtime/state.js';
import type {
  JobAction,
  JobDelivery,
  JobInput,
  JobLease,
  JobReport,
  JobSettlement,
  Json,
} from '../job-runtime/types.js';
import { setWakeup } from '../job-runtime/wakeups.js';
import type { AgentRun } from './run.js';
import { toolFailure } from './tools.js';
import { answersEmail, comingWakes, heldForReply } from './wakes.js';

/**
 * A routine's run (agents-rebuild-step-2 §7): the server saves the decision to
 * call one function, carries it out and ends the run as the function says. No
 * model is asked.
 */

/** What the function is called with: `RoutineEvent` in the code's types. */
type RoutineInput = {
  trigger: string;
  record?: { id: string };
  email?: { eventId: string };
  wakeup?: { reason: string };
  at: string;
};

const nameSchema = z.object({ name: z.string(), callId: z.string() });
const startSchema = z.object({
  routine: z.string(),
  trigger: z.object({ name: z.string() }),
  record: z.object({ id: z.string() }).optional(),
  email: z.object({ eventId: z.string() }).optional(),
  at: z.string(),
});
const wakeupSchema = z.object({ routine: nameSchema, reason: z.string(), at: z.string() });
const resultSchema = z.union([
  z.null(),
  z.strictObject({ outcome: z.string().max(4000) }),
  z.strictObject({ wait: z.strictObject({ at: z.string(), reason: z.string().min(1).max(4000) }) }),
]);
/** What a run's report may weigh. The notes are in it. */
const REPORT_BYTES = 65_536;

/** The delivery a routine's run was claimed for. A model's run has none. */
export const routineDelivery = (deliveries: readonly JobDelivery[]) =>
  deliveries.find(({ payload }) => 'routine' in (payload as Record<string, unknown>));

/** The call this delivery carries on, or the one it was already given. */
async function findCall(tx: Tx, lease: JobLease, delivery: JobDelivery) {
  if (delivery.kind === 'resolved') {
    const { routine } = z.object({ routine: nameSchema }).parse(delivery.payload);
    return readAction(tx, lease.workspaceId, lease.jobId, routine.callId);
  }
  const [saved] = await tx<JobAction[]>`select * from job_actions
    where workspace_id=${lease.workspaceId} and job_id=${lease.jobId} and kind='function'
      and tool_call_id=${callKey(delivery)}`;
  return saved;
}
const callKey = (delivery: JobDelivery) => `delivery:${delivery.id}`;

async function inputOf(
  tx: Tx,
  lease: JobLease,
  delivery: JobDelivery,
): Promise<{ name: string; input: RoutineInput }> {
  if (delivery.kind === 'wakeup') {
    const { routine, reason, at } = wakeupSchema.parse(delivery.payload);
    const asked = await readAction(tx, lease.workspaceId, lease.jobId, routine.callId);
    const before = (asked.request as unknown as { input: RoutineInput }).input;
    return { name: routine.name, input: { ...before, wakeup: { reason }, at } };
  }
  const { routine, trigger, record, email, at } = startSchema.parse(delivery.payload);
  return {
    name: routine,
    input: { trigger: trigger.name, ...(record && { record }), ...(email && { email }), at },
  };
}

/**
 * How far the assignment had read when the routine was called: up to the first
 * message no run has handled. A model's run may have read past the routine's own
 * delivery while that waited its turn.
 */
async function readUpTo(tx: Tx, { workspaceId, jobId }: JobLease) {
  const [row] = await tx<{ seq: string }[]>`select coalesce(
      (select min(i.seq)-1 from job_inbox i where i.workspace_id=j.workspace_id and i.job_id=j.id
        and i.kind='message' and i.handled_at is null),
      j.next_inbox_seq)::text as seq
    from jobs j where j.workspace_id=${workspaceId} and j.id=${jobId}`;
  if (!row) throw new Error('the assignment of a routine is gone');
  return row.seq;
}

/** Saves the server's decision to call the routine. Whichever run holds the delivery finds it. */
async function callOf(run: AgentRun, delivery: JobDelivery, manifest: AgentManifest | null) {
  const { lease } = run;
  const found = await run.tx(async (tx) => {
    await admitJob(tx, lease);
    const saved = await findCall(tx, lease, delivery);
    return saved
      ? { saved }
      : { asked: await inputOf(tx, lease, delivery), read: await readUpTo(tx, lease) };
  });
  if (found.saved) return found.saved;
  const { asked, read } = found;
  const { name, input } = asked;
  const decision = await run.save(
    { number: 1, hash: requestHash({ delivery: delivery.id }), inboxSeq: read, own: true },
    async () => ({
      calls: [
        {
          operation: { kind: 'function', operation: name, role: 'routine' },
          input: input as unknown as Json,
          call: { tool: name, id: callKey(delivery) },
          ...(!manifest?.routines.includes(name) && {
            refused: {
              code: 'routine_missing',
              result: {
                message: `The agent's code no longer exports the routine ${name}. Export it again, or change the trigger that names it.`,
              },
            },
          }),
        },
      ],
    }),
  );
  const [call] = decision.calls;
  if (!call) throw new Error('a routine decision has no call');
  return call;
}

/**
 * How the assignment ends if nothing is left to wake it. What the model waits for is one of
 * these. Once the model's latest run finished, only what came after that keeps it. That run
 * may have settled an answer saved by one that failed.
 */
async function over(
  tx: Tx,
  { workspaceId, jobId }: JobLease,
  outcome: string,
): Promise<
  | { kind: 'finish'; outcome: string }
  | { kind: 'wait'; for: Extract<AgentEnding, { kind: 'wait' }>['for'] }
> {
  // The run that reads what was said on the phone decides.
  if (await isOnCall(tx, jobId)) return { kind: 'wait', for: 'call' };
  const [model] = await tx<{ finished: boolean; at: string; outcome: string | null }[]>`
    select reported_ending->>'kind'='finish' as finished,finished_at::text as at,
      reported_ending->>'outcome' as outcome from job_runs r
    where workspace_id=${workspaceId} and job_id=${jobId} and kind='run' and state='settled'
      and not exists(select 1 from job_inbox i where i.workspace_id=r.workspace_id
        and i.run_id=r.id and i.payload ? 'routine')
    order by number desc limit 1`;
  const finish = model?.finished ? model : undefined;
  const since = finish ? tx`and created_at>${finish.at}::timestamptz` : tx``;
  const [kept] = await tx<{ watch: boolean; answer: boolean; reply: boolean }[]>`select
    exists(select 1 from job_watches where workspace_id=${workspaceId} and job_id=${jobId}
      and cancelled_at is null and fired_at is null) as watch,
    exists(select 1 from job_questions where workspace_id=${workspaceId} and job_id=${jobId}
      and closed_at is null) as answer,
    exists(select 1 from job_threads where workspace_id=${workspaceId} and job_id=${jobId}
      ${since})
    or exists(select 1 from job_actions where workspace_id=${workspaceId} and job_id=${jobId}
      and effect_class='send' and status='done' ${since}
      and (${heldForReply(tx)} or provider_thread_id is not null or provider_message_id is not null)) as reply`;
  const test = await testOf(tx, workspaceId, jobId);
  if (kept?.answer) return { kind: 'wait', for: 'answer' };
  if (kept?.reply || answersEmail(test) || test?.addresses?.length)
    return { kind: 'wait', for: 'reply' };
  if (kept?.watch) return { kind: 'wait', for: 'watch' };
  const coming = await comingWakes(tx, workspaceId, jobId);
  if (coming.some(({ kind }) => kind === 'wakeup' || !finish))
    return { kind: 'wait', for: 'wakeup' };
  // The finish ended every call but those of routines that still get their run.
  const unknown = await unknownActions(tx, workspaceId, jobId);
  if (
    finish
      ? unknown.some(
          (action) => action.kind === 'function' || action.created_at > new Date(finish.at),
        )
      : unknown.length
  )
    return { kind: 'wait', for: 'routine' };
  return { kind: 'finish', outcome: finish?.outcome ?? outcome };
}

type Ended = {
  ending: JobReport['ending'];
  log: string;
  /** What a test is kept with, for a wait. */
  testEnding?: JobInput;
};

/** How the run ends, from what the routine returned. */
async function ending(tx: Tx, lease: JobLease, call: JobAction): Promise<Ended> {
  await admitJob(tx, lease);
  const parsed = resultSchema.safeParse(call.result);
  if (!parsed.success)
    throw new AppError(
      422,
      'invalid_input',
      'A routine returns nothing, { outcome } or { wait: { at, reason } }, with an outcome of at most 4,000 characters and a reason of 1 to 4,000.',
    );
  const result = parsed.data;
  if (result && 'wait' in result) {
    const { at, reason } = result.wait;
    const [clock] = await tx<{ soonest: Date }[]>`
      select clock_timestamp()+interval '1 minute' as soonest`;
    if (!clock) throw new Error('database clock unavailable');
    // The code reads the clock of its first attempt, so a time it chose may have passed.
    const asked = new Date(at);
    await setWakeup(tx, lease, {
      at: asked < clock.soonest ? clock.soonest : asked,
      reason,
      actionId: call.id,
    });
    return {
      ending: { kind: 'wait' },
      log: reason,
      testEnding: { kind: 'wait', for: 'wakeup', at, reason },
    };
  }
  const log = result?.outcome || `The routine ${call.operation} finished.`;
  const end = await over(tx, lease, log);
  if (end.kind === 'finish') return { ending: end, log };
  return { ending: { kind: 'wait' }, log, testEnding: { ...end, reason: log } };
}

/** Carries the routine's call out, or on, and ends its run. */
export async function runRoutine(
  run: AgentRun,
  engine: {
    settle(
      lease: JobLease,
      report: JobReport,
      options?: { testEnding?: JobInput },
    ): Promise<JobSettlement>;
    failHandled(lease: JobLease, code: string, message: string): Promise<JobSettlement>;
  },
  delivery: JobDelivery,
  manifest: AgentManifest | null,
): Promise<JobSettlement> {
  const { lease } = run;
  let call = await callOf(run, delivery, manifest);
  if (call.status !== 'failed' && call.status !== 'done') {
    // What an earlier attempt lost may be found, or be safe to repeat.
    for (const step of await run.unresolved())
      if (step.parent_id === call.id) await run.carryOut(step.id);
    call = await run.carryOut(call.id);
  }
  // In one transaction, so that a report that cannot be saved leaves no wake-up behind.
  const settle = async (made: (tx: Tx) => Promise<Ended>) => {
    const { whole, testEnding } = await run.tx(async (tx) => {
      const { testEnding, ...report } = await made(tx);
      const [job] = await tx<{ notes: Record<string, Json> }[]>`select notes from jobs
        where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
      const all = { ...report, notes: job?.notes ?? {}, changed: true };
      if (Buffer.byteLength(JSON.stringify(all)) > REPORT_BYTES)
        throw new AppError(
          422,
          'invalid_input',
          'What it returned does not fit beside the assignment’s notes. Return a shorter text.',
        );
      return { whole: all, testEnding };
    });
    return engine.settle(lease, whole, testEnding ? { testEnding } : {});
  };
  if (call.status === 'done' || call.status === 'failed')
    // Several of its steps may have been settled. This run answers for all of them.
    await run.tx(async (tx) => {
      await admitJob(tx, lease);
      await tx`update job_inbox set run_id=${lease.runId} where workspace_id=${lease.workspaceId}
        and job_id=${lease.jobId} and handled_at is null and run_id is null
        and kind='resolved' and payload->'routine'->>'callId'=${call.id}`;
    });
  if (call.status === 'done') {
    const done = call;
    try {
      return await settle((tx) => ending(tx, lease, done));
    } catch (error) {
      // The phone rang since: the assignment goes on until that call is over.
      if (error instanceof AppError && error.code === 'call_in_progress')
        return settle(async () => ({
          ending: { kind: 'wait' },
          log: `The routine ${call.operation} finished during a call.`,
        }));
      if (!(error instanceof AppError) || error.status !== 422) throw error;
      return engine.failHandled(lease, 'routine_failed', `${call.operation}: ${error.message}`);
    }
  }
  if (call.status === 'failed')
    return engine.failHandled(
      lease,
      call.error_code === 'routine_missing' ? 'routine_missing' : 'routine_failed',
      `${call.operation}: ${toolFailure(call).message}`,
    );
  // Settling the step carries the call on, in a run of its own.
  const waiting = `The routine ${call.operation} waits: the result of one of its steps is unknown.`;
  return settle(async () => ({ ending: { kind: 'wait' }, log: waiting }));
}
