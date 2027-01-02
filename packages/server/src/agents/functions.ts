import {
  AGENT_CODE_LIMITS,
  AGENT_PHONE_CALL,
  type AgentArtifact,
  type AgentDefinition,
  type AgentFunctionInputs,
  type AgentStartedBy,
  type AgentStepRequest,
  type AgentStepResult,
  agentFunctionInputsSchema,
  jobModelRequestSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import {
  claimJobThread,
  readAction,
  refuseReserved,
  refuseSteps,
  reopenAction,
  reserveJobAction,
  resolveJobAction,
  saveRefusedCall,
} from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import { endsRun, modelSpend } from '../job-runtime/decisions.js';
import { dispatchState } from '../job-runtime/dispatch.js';
import type { JobAction, JobActionOutcome, JobLease, Json } from '../job-runtime/types.js';
import { withoutPageAddresses, withoutPageKeys } from '../page-address.js';
import { firstMatches, matchPeople } from '../records/phone-matches.js';
import { getSchema } from '../schema/compiled.js';
import { ownedAddresses } from './addresses.js';
import { agentValidation, liveArtifact } from './code.js';
import { unknownStep } from './run.js';
import { startedBy } from './started-by.js';
import { type DecideContext, decideCall, toolFailure } from './tools.js';

/** Records of one number a function is given. It can query the rest. */
const CONTACT_RECORDS_MAX = 100;

/**
 * One call of an agent's function (agents-rebuild-step-2 §6): a worker picks it
 * up, the sandbox asks for its steps, and the worker saves what it came to.
 */

/** Which call a sandbox holds: its run's lease, its action and the dispatch it was granted. */
export type FunctionCall = JobLease & { actionId: string; nonce: string };

type FunctionRequest = {
  operation: { operation: string; role?: 'routine' | 'context' };
  input: Json;
  inputs?: AgentFunctionInputs;
  /** The dispatch whose code was told that a step is unknown. What it does after that is void. */
  stopped?: string;
};
type StoredAction = JobAction & { workspace_id: string; created_at: Date };
const staleCall = () =>
  new AppError(409, 'function_fenced', 'this function call is over, or another worker has it');

export const functionRequest = (action: Pick<JobAction, 'request'>) =>
  action.request as unknown as FunctionRequest;

export type PickedUp = {
  call: FunctionCall;
  versionId: string;
  code: string;
  /** Null when the code was compiled for another release of the runner. */
  artifact: AgentArtifact | null;
  definition: AgentDefinition;
  request: FunctionRequest & { inputs: AgentFunctionInputs };
  attempt: number;
  effectsUntil: Date;
};

/** The version a run is on. A call runs the code of its first run's, however late it is. */
export async function callVersion(tx: Tx, workspaceId: string, runId: string) {
  const [version] = await tx<{ id: string; definition: AgentDefinition; validation: unknown }[]>`
    select v.id,v.definition,v.validation from job_runs r join job_plan_versions v
      on v.workspace_id=r.workspace_id and v.id=r.version_id
    where r.workspace_id=${workspaceId} and r.id=${runId}`;
  if (!version) throw new Error('a function call has no version');
  return version;
}

/** What a call did before it stopped, so nobody repeats it: its writes and sends. */
async function stepsOf(tx: Tx, actionId: string) {
  const steps = await tx<
    { step: string; tool: string | null; operation: string; status: string }[]
  >`
    select step,tool,operation,status from job_actions where parent_id=${actionId}
      and effect_class<>'read' order by id`;
  return steps.map(({ step, tool, operation, status }) => ({
    step,
    tool: tool ?? operation,
    status,
  }));
}

/** The worker's side: takes a waiting call, and saves its result. */
export class FunctionQueue {
  constructor(private readonly sql: Sql) {}

  /**
   * Takes one call that waits for a worker. The stamp is its own short
   * transaction, so of two workers one gets it.
   */
  async take(workspaceId: string, actionId?: string): Promise<PickedUp | null> {
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const [row] = await tx<(StoredAction & { attempt: number; effects_until: Date })[]>`
        select a.*,r.attempt,r.effects_until from job_actions a join job_runs r
          on r.workspace_id=a.workspace_id and r.id=a.dispatch_run_id and r.fence=a.dispatch_fence
        where a.workspace_id=${workspaceId} and a.kind='function' and a.status='pending'
          and a.dispatch_state='submitted' and a.picked_up_at is null
          and (${actionId ?? null}::uuid is null or a.id=${actionId ?? null})
          and r.state='leased' and r.lease_until>clock_timestamp()
          and r.effects_until>clock_timestamp()
        order by a.dispatch_at,a.id limit 1 for update of a skip locked`;
      if (!row?.dispatch_nonce || !row.dispatch_run_id || !row.dispatch_fence) return null;
      const request = functionRequest(row);
      const inputs = request.inputs ?? (await this.inputs(tx, row));
      await tx`update job_actions set picked_up_at=clock_timestamp(),
        request=request || ${tx.json(jsonValue({ inputs }))}::jsonb where id=${row.id}`;
      const version = await callVersion(tx, workspaceId, row.first_run_id);
      const code = version.definition.code ?? '';
      return {
        call: {
          workspaceId,
          jobId: row.job_id,
          runId: row.dispatch_run_id,
          fence: String(row.dispatch_fence),
          actionId: row.id,
          nonce: row.dispatch_nonce,
        },
        versionId: version.id,
        code,
        artifact: liveArtifact(code, agentValidation(version.validation)),
        definition: version.definition,
        request: { ...request, inputs },
        attempt: row.attempt,
        effectsUntil:
          request.operation.role === 'context'
            ? new Date(
                Math.min(
                  row.effects_until.getTime(),
                  row.created_at.getTime() + AGENT_CODE_LIMITS.contextSeconds * 1000,
                ),
              )
            : // A phone call can last longer than the sandbox takes a function for. It refuses a
              // later deadline, and its clock may be a little behind.
              new Date(
                Math.min(
                  row.effects_until.getTime(),
                  Date.now() + (AGENT_CODE_LIMITS.runSeconds - 5) * 1000,
                ),
              ),
      };
    });
  }

  /** What every attempt of the call sees, fixed when it first starts. */
  private async inputs(tx: Tx, action: StoredAction): Promise<AgentFunctionInputs> {
    const [job] = await tx<
      {
        goal: string | null;
        about: string | null;
        notes: string | null;
        startedBy: AgentStartedBy | null;
        zone: string | null;
        now: Date;
      }[]
    >`select j.input->>'goal' as goal,j.focus_record_id as about,j.notes->>'text' as notes,
        ${startedBy(tx)} as "startedBy",w.settings->>'timeZone' as zone,clock_timestamp() as now
      from jobs j join workspaces w on w.id=j.workspace_id
      where j.workspace_id=${action.workspace_id} and j.id=${action.job_id}`;
    if (!job) throw new Error('a function call has no assignment');
    const addresses = await ownedAddresses(tx, action.workspace_id, action.job_id);
    const people = await matchPeople(
      tx,
      action.workspace_id,
      await getSchema(tx, action.workspace_id),
      addresses.map(({ person }) => person),
    );
    return agentFunctionInputsSchema.parse({
      now: job.now.toISOString(),
      timeZone: job.zone ?? 'UTC',
      seed: action.id,
      assignment: {
        id: action.job_id,
        goal: job.goal ?? '',
        about: job.about,
        notes: job.notes ?? '',
        startedBy: job.startedBy,
        contacts: addresses.map(({ channel, person }) => {
          const records = people.get(person) ?? [];
          return {
            channel,
            number: person,
            records: firstMatches(records, CONTACT_RECORDS_MAX),
            total: records.length,
          };
        }),
      },
    });
  }

  /**
   * Saves what the code came to. A worker that lost the lease or the dispatch
   * saves nothing. A call with a step nobody can account for stays unknown.
   */
  async finish(
    call: FunctionCall,
    output: { ok: true; result: Json } | { ok: false; code: string; message: string },
  ): Promise<JobAction> {
    return inWorkspace(this.sql, call.workspaceId, async (tx) => {
      // A late result wakes the assignment, which takes routing before the job.
      await lockJobAdmission(tx, call, { settleChild: true });
      await admitJob(tx, call);
      const action = await readAction(tx, call.workspaceId, call.jobId, call.actionId, true);
      // A renewal can regrant the call under the same run fence. Reject the
      // previous worker before touching its replacement's child steps.
      if (action.dispatch_nonce !== call.nonce) throw staleCall();
      // Settled since or not, the code went on without the result: the call is carried on instead.
      const stopped = await isStopped(tx, call, action);
      if (!output.ok && !stopped)
        await refuseSteps(tx, call.workspaceId, call.actionId, 'function_ended');
      const steps = output.ok && !stopped ? [] : await stepsOf(tx, call.actionId);
      const outcome: JobActionOutcome = stopped
        ? { status: 'unknown', errorCode: 'step_unresolved', result: { steps } }
        : output.ok
          ? // An address of a page is a key to it, so what is kept has none (step 5 §4.1).
            { status: 'done', result: withoutPageKeys(output.result) as Json }
          : {
              status: 'failed',
              errorCode: output.code,
              result: {
                message: withoutPageAddresses(output.message),
                ...(steps.length && { steps }),
              },
            };
      return resolveJobAction(tx, call.workspaceId, call.actionId, call.nonce, outcome);
    });
  }
}

/** Whether this dispatch met a step with an unknown result, also when it has one by now. */
async function isStopped(tx: Tx, call: FunctionCall, action: JobAction) {
  if (functionRequest(action).stopped === call.nonce) return true;
  const [step] = await tx<{ unknown: boolean }[]>`
    select ${unknownStep(tx, tx`${call.actionId}::uuid`)} as unknown`;
  return !!step?.unknown;
}

/** The call as it stands, if this sandbox may still go on with it. Otherwise the request is refused. */
async function liveCall(tx: Tx, call: FunctionCall) {
  await admitJob(tx, call);
  const action = await readAction(tx, call.workspaceId, call.jobId, call.actionId, true);
  if (
    action.kind !== 'function' ||
    action.status !== 'pending' ||
    action.dispatch_state !== 'submitted' ||
    action.dispatch_nonce !== call.nonce ||
    !action.picked_up_at
  )
    throw staleCall();
  return action;
}

export const checkCall = (sql: Sql, call: FunctionCall) =>
  inWorkspace(sql, call.workspaceId, async (tx) => {
    await liveCall(tx, call);
    return { ok: true as const };
  });

/** What the code reads for a step: its saved outcome. */
export function stepResult(action: JobAction): AgentStepResult {
  // Its run places the call once the function returned, so there is nothing to wait for.
  if (action.kind === 'call' && action.status !== 'failed')
    return { status: 'done', result: { saved: true } };
  if (action.status === 'pending') return { status: 'pending' };
  if (action.status === 'unknown')
    return {
      status: 'unknown',
      code: 'effect_unresolved',
      message:
        'The result of this step is unknown. It may have happened, so the function stops here and goes on once it is settled.',
    };
  if (action.status === 'failed') return { status: 'failed', ...toolFailure(action) };
  const result = (action.request as { settled?: true }).settled
    ? { settled: true }
    : action.held
      ? action.result
      : action.tool === 'email_send' || action.tool === 'email_reply' || action.kind === 'whatsapp'
        ? {
            sent: true,
            ...(action.provider_message_id && { messageId: action.provider_message_id }),
          }
        : (action.result ?? null);
  const size = JSON.stringify(result).length;
  if (size > AGENT_CODE_LIMITS.resultBytes)
    return {
      status: 'failed',
      code: 'result_too_large',
      message: `The result is ${size} characters and a step returns at most ${AGENT_CODE_LIMITS.resultBytes}. Ask for less.`,
    };
  return { status: 'done', result: z.json().parse(result) };
}

/** How many times the code may ask for a step, under any name. */
const tooManySteps = (): AgentStepResult => ({
  status: 'failed',
  code: 'limit_reached',
  message: `A call has at most ${AGENT_CODE_LIMITS.steps} steps. Do less in one call.`,
});

export type StepPorts = {
  sql: Sql;
  /** What the call may use, as it is now. */
  context(tx: Tx, definition: AgentDefinition): Promise<DecideContext>;
  /** Brings a reserved step as far as it can go in one request. */
  carryOut(actionId: string): Promise<JobAction>;
  /** A step as its code reads it, with what is never kept in the log. */
  shown(action: JobAction): Promise<JobAction>;
};

/**
 * Why a function may not call somebody (step 5 §4.3). Its run ends with the call, so
 * nothing else may be waiting on that run, and it must be a run that can end this way.
 */
async function noDialing(tx: Tx, call: FunctionCall, role: FunctionRequest['operation']['role']) {
  if (role === 'context') return 'The context function only reads. Call in a tool.';
  if (role)
    return 'A routine cannot call. Start an assignment for it with assignment_start, and let that one call.';
  const [state] = await tx<{ on_call: boolean; others: number; dialed: boolean }[]>`
    select r.kind='call' as on_call,
      (select count(*)::int-1 from job_actions o where o.decision_id=a.decision_id) as others,
      exists(select 1 from job_actions s where s.parent_id=a.id and s.kind='call'
        and s.status<>'failed') as dialed
    from job_actions a join job_runs r on r.workspace_id=a.workspace_id and r.id=a.first_run_id
    where a.workspace_id=${call.workspaceId} and a.id=${call.actionId}`;
  if (!state) throw staleCall();
  if (state.on_call) return 'A phone call is going on. Call once it is over.';
  if (state.others)
    return 'This function calls somebody, which ends the run, so it must be alone in its answer. Do the rest first, then call it by itself.';
  if (state.dialed) return 'This function has already saved a call. It can make one.';
  return null;
}

/**
 * One step of a running function. Its first outcome is its outcome: a refusal
 * is saved as a success is, so the code takes the same path in every attempt.
 */
export async function serveStep(
  ports: StepPorts,
  call: FunctionCall,
  request: AgentStepRequest,
): Promise<AgentStepResult> {
  const { workspaceId: ws, jobId } = call;
  const asked = requestHash({ tool: request.tool, input: request.input });
  const saved = await inWorkspace(
    ports.sql,
    ws,
    async (tx): Promise<JobAction | AgentStepResult> => {
      const existing = async () => {
        const [row] = await tx<JobAction[]>`select * from job_actions where workspace_id=${ws}
        and job_id=${jobId} and parent_id=${call.actionId} and step=${request.step}`;
        return row;
      };
      await lockJobAdmission(tx, call);
      const [parent] = await tx<Pick<JobAction, 'first_run_id' | 'request'>[]>`
      select first_run_id,request from job_actions where workspace_id=${ws} and id=${call.actionId}`;
      if (!parent) throw staleCall();
      const { role } = functionRequest(parent).operation;
      const reading = role === 'context';
      let decided: Awaited<ReturnType<typeof decideCall>> | undefined;
      if (request.tool !== 'model' && !(await existing())) {
        const version = await callVersion(tx, ws, parent.first_run_id);
        const ctx = await ports.context(tx, version.definition);
        // May lock a mail thread, which an email's import holds as it takes the routing lock.
        decided = await decideCall(
          tx,
          { ...ctx, code: true },
          { tool: request.tool, input: request.input },
        );
      }
      // A conflict ends the call, which may wake the assignment: routing, then the job.
      await lockJobAdmission(tx, call, { settleChild: true });
      const live = await liveCall(tx, call);
      const prior = await existing();
      // The code is the one the call began with. The budget is the one that holds now.
      const overBudget = async () => {
        const { definition } = await callVersion(tx, ws, call.runId);
        return (await modelSpend(tx, ws, jobId)) >= definition.limits.modelUsd;
      };
      const spent = 'The assignment has used its model budget.';
      if (prior?.request_hash === asked) {
        const state = dispatchState(prior, call);
        const waiting =
          state === 'ready' &&
          prior.dispatch_run_id === call.runId &&
          String(prior.dispatch_fence) === String(call.fence);
        // One that an earlier attempt left without an answer is asked of the model only now.
        if (
          prior.kind === 'model' &&
          !waiting &&
          !['finished', 'in_flight'].includes(state) &&
          (await overBudget())
        )
          return refuseReserved(tx, await reopenAction(tx, call, prior.id), 'limit_reached', {
            message: spent,
          });
        return prior;
      }
      if (await isStopped(tx, call, live))
        return {
          status: 'failed',
          code: 'function_stopped',
          message: 'An earlier step has an unknown result, so nothing after it runs.',
        };
      if (prior) {
        const message = `The step ${JSON.stringify(request.step)} was asked for twice with different requests. Give every step its own name: in a loop, put the item in it.`;
        await refuseSteps(tx, ws, call.actionId, 'function_ended');
        await resolveJobAction(tx, ws, call.actionId, call.nonce, {
          status: 'failed',
          errorCode: 'intent_conflict',
          result: { message, steps: await stepsOf(tx, call.actionId) },
        });
        return { status: 'failed', code: 'intent_conflict', message };
      }
      const [state] = await tx<{ count: number }[]>`
      select count(*)::int as count from job_actions where parent_id=${call.actionId}`;
      if ((state?.count ?? 0) >= AGENT_CODE_LIMITS.steps) return tooManySteps();

      const intent = { scope: 'step' as const, parentId: call.actionId, step: request.step };
      const input = request.input as Json;
      const refuse = (code: string, message: string) =>
        saveRefusedCall(
          tx,
          call,
          {
            intent,
            asked,
            operation: { kind: 'agent_tool', operation: request.tool, effect: 'read' },
            input,
            call: { tool: request.tool },
          },
          code,
          { message },
        );
      const only =
        'The context function only reads. Write, send or ask a model in a tool or a routine.';
      if (request.tool === 'model') {
        if (reading) return refuse('invalid_input', only);
        const parsed = jobModelRequestSchema.safeParse(request.input);
        if (!parsed.success) return refuse('invalid_input', z.prettifyError(parsed.error));
        if (await overBudget()) return refuse('limit_reached', spent);
        return reserveJobAction(tx, call, {
          intent,
          asked,
          operation: { kind: 'model', operation: 'model.generate' },
          input,
          call: { tool: 'model' },
        });
      }
      // The step appeared while this one was decided, and is gone again: it cannot happen.
      if (!decided) throw new Error('a new step was not decided');
      const { refused, ...own } = decided.call;
      if (refused)
        return saveRefusedCall(tx, call, { ...own, intent, asked }, refused.code, refused.result);
      const effect =
        own.operation.kind === 'agent_tool'
          ? own.operation.effect
          : own.targets?.length || own.account
            ? 'write'
            : 'read';
      if (request.tool === AGENT_PHONE_CALL) {
        const why = await noDialing(tx, call, role);
        if (why) return refuse('invalid_input', why);
      }
      if (reading && effect !== 'read') return refuse('invalid_input', only);
      try {
        return (await tx.savepoint(async (sp) => {
          const inner = sp as unknown as Tx;
          const action = await reserveJobAction(inner, call, { ...own, intent, asked });
          // A reply's thread becomes the assignment's as its step is reserved.
          if (decided.thread && action.status === 'pending' && action.dispatch_state === 'reserved')
            await claimJobThread(
              inner,
              call,
              action.id,
              decided.thread.identity,
              decided.thread.messageIds,
            );
          return action;
        })) as JobAction;
      } catch (error) {
        if (!(error instanceof AppError) || endsRun(error)) throw error;
        return saveRefusedCall(tx, call, { ...own, intent, asked }, error.code, {
          message: error.message,
          ...(error.details as Record<string, Json> | undefined),
        });
      }
    },
  );
  if (!('intent_key' in saved)) return saved;
  if (saved.status === 'done' || saved.status === 'failed' || saved.kind === 'call')
    return stepResult(await ports.shown(saved));
  const carried = await ports.carryOut(saved.id);
  if (carried.status !== 'unknown') return stepResult(await ports.shown(carried));
  // Its result may arrive any moment. Once the code hears that it is unknown, this attempt is
  // over: whatever it does next would rest on a result that can still turn out differently.
  return inWorkspace(ports.sql, ws, async (tx) => {
    await liveCall(tx, call);
    const now = await readAction(tx, ws, jobId, saved.id);
    if (now.status === 'unknown')
      await tx`update job_actions set request=request || ${tx.json({ stopped: call.nonce })}::jsonb
        where id=${call.actionId}`;
    return stepResult(now);
  });
}

/** Ends the context function when its time is up, whoever was running it (§6.4). */
export async function timeOutContext(tx: Tx, lease: JobLease, actionId: string) {
  await admitJob(tx, lease);
  const action = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
  if (action.status === 'done' || action.status === 'failed') return action;
  if (action.dispatch_state === 'reserved' || !action.dispatch_nonce)
    return refuseReserved(tx, action, 'timed_out');
  return resolveJobAction(
    tx,
    lease.workspaceId,
    actionId,
    action.dispatch_nonce,
    { status: 'failed', errorCode: 'timed_out' },
    false,
  );
}
