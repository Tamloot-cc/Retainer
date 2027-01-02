import { AGENT_CODE_LIMITS, AGENT_PHONE_CALL } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import {
  holdAction,
  markTold,
  readAction,
  refuseReserved,
  refuseTold,
  reopenAction,
  resolveJobAction,
  ruleRefusal,
  submitJobAction,
  takeBackEnding,
} from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import {
  endsRun,
  type NewDecision,
  openDecisions,
  type SavedDecision,
  saveDecision,
  unresolvedActions,
} from '../job-runtime/decisions.js';
import { dispatchState } from '../job-runtime/dispatch.js';
import type { JobEngine } from '../job-runtime/engine.js';
import { addRunCause, heldByCall, jobClock, testOf } from '../job-runtime/state.js';
import type {
  ClaimedJobRun,
  JobAction,
  JobActionOutcome,
  JobDelivery,
  JobEffect,
  JobInput,
  JobLease,
  JobReport,
  JobSettlement,
  Json,
} from '../job-runtime/types.js';
import type { HoldGrant, OutsideService } from './mail.js';
import { jobRules } from './rules.js';
import { isEndingTool } from './tools.js';

/** The answers a run may take from the model, counted over its attempts (§5.1). */
export const RUN_ANSWERS = 100;
/** The model is told once so few are left, so it ends the run in time. */
export const RUN_ANSWERS_WARNING = 3;

/** How long one request may wait before it answers `pending` and is asked again (§6.1). */
export const REQUEST_WAIT_MS = 20_000;

type Dialed = { input: { to: string; brief: string; opening: string } };

/** What was asked for is still being carried out. The caller asks the same again. */
export class Pending extends Error {
  constructor() {
    super('still being carried out');
  }
}

export const noEnding = () =>
  new AppError(409, 'run_no_ending', 'The run did not end with wait, ask or finish.');

export type RunPorts = {
  sql: Sql;
  engine: Pick<JobEngine, 'settle' | 'fail' | 'claimDeliveries'>;
  /** The outside service behind an action's operation, if it has one. */
  service(action: JobAction): OutsideService | undefined;
  /** Carries out one of the agent's own tools from a granted action, and settles it. */
  local?(lease: JobLease, action: JobAction): Promise<JobAction>;
  recordWrite?(lease: JobLease, request: JobEffect): Promise<JobAction>;
  /** Tells a worker that a function call waits for it. A lost call costs time only. */
  wakeFunction?(workspaceId: string, actionId: string): Promise<void>;
  /** Why the latest answer's ending cannot stand, beyond what every run checks. */
  refuseEnding?(lease: JobLease, decision: SavedDecision): Promise<EndingRefusal | null>;
  /** The settlement report for an ending that stands. */
  report(lease: JobLease, decision: SavedDecision): Promise<RunReport>;
  /** Test hook: called as each boundary a worker may die at is passed. */
  passed?(boundary: 'saved' | 'granted' | 'written', action?: JobAction): Promise<void>;
};
export type RunReport = {
  report: JobReport;
  questionRecipient?: string;
  /** The ending a test is kept with, which its report cannot hold in full. */
  testEnding?: JobInput;
};
export type EndingRefusal = { code: string; details?: Record<string, unknown> };

/** Whether a step of a function call has no known result. It holds the call (§6.3). */
export const unknownStep = (tx: Tx, callId: ReturnType<Tx>) => tx`exists(
  select 1 from job_actions s where s.parent_id=${callId} and s.effect_class<>'read'
    and (s.status='unknown' or (s.status='pending' and s.dispatch_state='submitted'
      and s.kind<>'agent_tool')))`;

/**
 * The server side of one run of an agent (agents-rebuild-step-1 §5): continue
 * what was decided, save each answer of the model before any of it happens,
 * carry its calls out through the action log, and settle on an ending that
 * stands. The lease, the log and the settlement are the ones Jobs use. It keeps
 * nothing between calls that Postgres does not hold.
 */
export class AgentRun {
  readonly lease: JobLease;
  /** When the request this run is held in stops waiting. */
  until = Date.now() + REQUEST_WAIT_MS;
  private readonly reconciled = new Set<string>();
  private test: boolean | undefined;

  constructor(
    private readonly ports: RunPorts,
    readonly claimed: Pick<ClaimedJobRun, 'lease'>,
  ) {
    this.lease = claimed.lease;
  }

  tx<T>(fn: (tx: Tx) => Promise<T>) {
    return inWorkspace(this.ports.sql, this.lease.workspaceId, fn);
  }

  /** Whether this run is a test, whose effects are held (agents-rebuild-step-4 §5.3). */
  private async isTest() {
    this.test ??= !!(await this.tx((tx) => testOf(tx, this.lease.workspaceId, this.lease.jobId)));
    return this.test;
  }

  /** The model answers saved in every attempt of this run. */
  private async answers() {
    const [run] = await this.tx(
      (tx) => tx<{ model_answers: number }[]>`select model_answers from job_runs
        where workspace_id=${this.lease.workspaceId} and id=${this.lease.runId}`,
    );
    return run?.model_answers ?? 0;
  }

  /** Ends a run that cannot go on. A lost lease is not this worker's to end. */
  async fail(error: unknown): Promise<JobSettlement> {
    if (!(error instanceof AppError) || error.code === 'stale_lease') throw error;
    // Out of answers, another attempt would have none either: they are counted over all of them.
    const again = error.code !== 'run_no_ending' || (await this.answers()) < RUN_ANSWERS;
    return this.ports.engine.fail(this.lease, error.code, error.message, { again });
  }

  /**
   * Before the model is asked: settles what earlier attempts and runs left
   * unresolved, as far as that can be established. Returns what got a result.
   */
  async recover(): Promise<JobAction[]> {
    const recovered: JobAction[] = [];
    for (const { id, kind } of await this.tx((tx) => unresolvedActions(tx, this.lease))) {
      if (kind === 'function') continue;
      const action = await this.carryOut(id);
      if (action.status === 'done' || action.status === 'failed') recovered.push(action);
    }
    return [...recovered, ...(await this.continueCalls())];
  }

  /**
   * Carries on the function calls that can go on: a lost worker left them, or
   * the step that stopped them has a result now. A routine's call is its own
   * run's to carry on.
   */
  async continueCalls(): Promise<JobAction[]> {
    const calls = await this.tx(async (tx) => {
      await admitJob(tx, this.lease);
      const open = await tx<(JobAction & { stopped: boolean })[]>`
        select a.*,${unknownStep(tx, tx`a.id`)} as stopped from job_actions a
        where a.workspace_id=${this.lease.workspaceId} and a.job_id=${this.lease.jobId}
          and a.kind='function' and a.decision_id is not null
          and not a.request->'operation' ? 'role'
          and (a.status='unknown' or (a.status='pending' and a.dispatch_state='submitted'))
          and not ${heldByCall(tx, tx`a`)}
        order by a.id`;
      // The model reads that these are unknown, so it is told when they end.
      const stopped = open.filter((call) => call.stopped).map(({ id }) => id);
      if (stopped.length) await markTold(tx, this.lease.workspaceId, stopped);
      return open.filter((call) => !call.stopped);
    });
    const ended: JobAction[] = [];
    for (const { id } of calls) {
      const call = await this.carryOut(id);
      if (call.status === 'done' || call.status === 'failed') ended.push(call);
    }
    return ended;
  }

  /** Whether a call waits only to be carried on: its unknown step has a result now. */
  private async canContinue() {
    const [row] = await this.tx(
      (tx) => tx`select 1 from job_actions a where a.workspace_id=${this.lease.workspaceId}
        and a.job_id=${this.lease.jobId} and a.kind='function' and a.decision_id is not null
        and not a.request->'operation' ? 'role' and a.status='unknown'
        and not ${unknownStep(tx, tx`a.id`)} and not ${heldByCall(tx, tx`a`)} limit 1`,
    );
    return !!row;
  }

  unresolved() {
    return this.tx((tx) => unresolvedActions(tx, this.lease));
  }

  /** The answers this run continues from: its own and those of runs that failed since one settled. */
  decisions() {
    return this.tx((tx) => openDecisions(tx, this.lease));
  }

  /**
   * Saves an answer of the model before any of it is carried out. `decide` may
   * read and lock in the saving transaction, and `saved` runs in it once the
   * calls are reserved.
   */
  async save(
    decision: Omit<NewDecision, 'calls'>,
    decide: (
      tx: Tx,
    ) => Promise<Pick<NewDecision, 'calls'> & Partial<Pick<NewDecision, 'ending' | 'modelUsd'>>>,
    saved?: (tx: Tx, decision: SavedDecision) => Promise<void>,
  ): Promise<SavedDecision> {
    const result = await this.tx(async (tx) => {
      // A call may lock a mail thread, which comes before the job's own lock.
      await lockJobAdmission(tx, this.lease);
      const decided = await decide(tx);
      // `saveDecision` admits the lease, and locks the job, as its first step.
      const stored = await saveDecision(tx, this.lease, { ...decision, ...decided });
      await saved?.(tx, stored);
      return stored;
    });
    await this.ports.passed?.('saved');
    return result;
  }

  /** Carries out every saved call that has not been, in order. Endings are left to `end`. */
  async finishDecided(): Promise<SavedDecision[]> {
    const decisions = await this.decisions();
    let changed = false;
    for (const { calls } of decisions)
      for (const call of calls)
        if (call.status === 'pending' && !isEndingTool(call.tool)) {
          await this.carryOut(call.id);
          changed = true;
        }
    return changed ? this.decisions() : decisions;
  }

  /** Every event this run holds, after claiming those that arrived since. */
  events(after = '0'): Promise<JobDelivery[]> {
    return this.ports.engine.claimDeliveries(this.lease, after);
  }

  /**
   * Settles the run if its latest answer ended it and the ending stands: the
   * answer had read every event, and every other call in it succeeded (§5.1
   * step 7). An ending that does not stand is refused, and the model is asked again.
   */
  async end(finished?: SavedDecision[]): Promise<JobSettlement | undefined> {
    const decisions = finished ?? (await this.finishDecided());
    const answer = decisions.at(-1);
    // A refused send still needs an answer on the repaired version.
    if (
      decisions.some((d) => d.calls.some((c) => c.error_code === 'invalid_stop_rule')) &&
      answer?.run_id !== this.lease.runId
    )
      return;
    const dial = await this.savedDial(answer);
    if (!answer || (answer.ending === null && !dial)) return;
    // A function that calls somebody ends its run as `phone_call` does.
    const last = dial
      ? { ...answer, ending: { kind: AGENT_PHONE_CALL, ...(dial.request as Dialed).input } }
      : answer;
    const call = dial ?? last.calls.find(({ tool }) => isEndingTool(tool));
    // Refused when it was first looked at. The model has been, or will be, asked again.
    if (call?.status === 'failed') return;
    if (call?.kind === 'call' && call.dispatch_state !== 'reserved') {
      // Asked again while Twilio is answering: only its answer says whether a phone rings.
      const dialed =
        dispatchState(call, this.lease) === 'in_flight' ? await this.awaited(call) : call;
      if (dialed.status !== 'failed') return this.called(last);
      return dial && this.tellDial(dial);
    }
    const read = (await this.events()).at(-1)?.seq ?? '0';
    const refusal: EndingRefusal | null =
      BigInt(last.inbox_seq) < BigInt(read)
        ? { code: 'unread_events' }
        : last.calls.some((other) => other !== call && other.status !== 'done')
          ? { code: 'ending_with_failed_call' }
          : (await this.canContinue())
            ? { code: 'call_continues' }
            : last.calls.some(
                  (other) =>
                    other.tool === 'watch_set' &&
                    (other.result as { fired?: unknown } | null)?.fired === true,
                )
              ? // No watch is left, and the model has not read what already changed.
                { code: 'watch_already_fired' }
              : ((await this.ports.refuseEnding?.(this.lease, last)) ?? null);
    if (refusal) {
      if (call?.status === 'pending')
        await this.tx(async (tx) => {
          await admitJob(tx, this.lease);
          await refuseReserved(tx, call, refusal.code, refusal.details as Json | undefined);
        });
      return dial && this.tellDial(dial);
    }
    // Placing the call is what this ending does.
    if (call?.kind === 'call') {
      if ((await this.carryOut(call.id)).status !== 'failed') return this.called(last);
      return dial && this.tellDial(dial);
    }
    if (call?.status === 'pending')
      await this.tx(async (tx) => {
        const granted = await submitJobAction(tx, this.lease, call.id);
        if (granted.dispatchGranted && granted.dispatch_nonce)
          await resolveJobAction(tx, this.lease.workspaceId, call.id, granted.dispatch_nonce, {
            status: 'done',
            result: { ended: true },
          });
      });
    const { report, ...options } = await this.ports.report(this.lease, last);
    try {
      return await this.ports.engine.settle(this.lease, report, options);
    } catch (error) {
      // The phone rang after the ending was looked at. The model is told, and waits for the call.
      if (!call || !(error instanceof AppError) || error.code !== 'call_in_progress') throw error;
      await this.tx((tx) => takeBackEnding(tx, this.lease, call.id, error.code));
      return;
    }
  }

  /**
   * The call a function of this answer saved for the run to place. One saved by a function
   * that ended later than its answer is not placed: the model decides again.
   */
  private async savedDial(answer: SavedDecision | undefined): Promise<JobAction | undefined> {
    const { workspaceId, jobId } = this.lease;
    const dials = await this.tx(
      (tx) => tx<(JobAction & { answered: string | null; told: boolean })[]>`
        select s.*,f.decision_id as answered,exists(select 1 from job_inbox i
            where i.workspace_id=s.workspace_id and i.job_id=s.job_id and i.kind='resolved'
              and i.payload->>'actionId'=s.id::text) as told
          from job_actions s join job_actions f on f.workspace_id=s.workspace_id and f.id=s.parent_id
        where s.workspace_id=${workspaceId} and s.job_id=${jobId} and s.kind='call'
          and f.status='done' and (s.status='pending' and s.dispatch_state='reserved'
            -- Refused before its function returned, the function knows and says so itself.
            or f.decision_id=${answer?.id ?? null}
              and (s.status<>'failed' or s.finished_at>f.finished_at)) order by s.id`,
    );
    let mine: JobAction | undefined;
    for (const { answered, told, ...dial } of dials)
      if (answered === answer?.id && dial.status !== 'failed') mine = dial;
      else if (!told) await this.tellDial(dial);
    return mine;
  }

  /** Its function returned before the call was refused, so the model hears it as an event. */
  private async tellDial(dial: JobAction): Promise<undefined> {
    await this.tx(async (tx) => {
      await lockJobAdmission(tx, this.lease, { settleChild: true });
      await admitJob(tx, this.lease);
      await refuseTold(tx, this.lease, dial.id, 'unread_events');
    });
  }

  /**
   * The run dialed, so it ends and the assignment waits for the call, whatever is known of
   * it. What was said on it is the next run's to read, unless this run has it already: one
   * that took over from a worker that died after dialing goes on to the model.
   */
  private async called(last: SavedDecision): Promise<JobSettlement | undefined> {
    const [told] = await this.tx(
      (tx) => tx`select 1 from job_inbox where workspace_id=${this.lease.workspaceId}
        and job_id=${this.lease.jobId} and run_id=${this.lease.runId}
        and seq>${last.inbox_seq}::bigint limit 1`,
    );
    if (told) return;
    const { report, ...options } = await this.ports.report(this.lease, last);
    return this.ports.engine.settle(this.lease, report, options);
  }

  /**
   * Brings an action as far as it can go now: done, failed, or known to be
   * unknown. What has a time of its own is not waited for beyond it.
   */
  async carryOut(actionId: string, by = Number.POSITIVE_INFINITY): Promise<JobAction> {
    const until = this.until;
    this.until = Math.min(until, by);
    try {
      return await this.carry(actionId);
    } finally {
      this.until = until;
    }
  }

  private async carry(actionId: string): Promise<JobAction> {
    let action = await this.tx((tx) =>
      readAction(tx, this.lease.workspaceId, this.lease.jobId, actionId),
    );
    if (dispatchState(action, this.lease) === 'finished') return action;
    if (action.kind === 'agent_tool') return this.local(action);
    if (action.kind === 'model') return this.model(action);
    if (action.kind === 'function') return this.callFunction(action);
    // A retried request while this same lease is still sending: wait for the result.
    if (dispatchState(action, this.lease) === 'in_flight') action = await this.awaited(action);
    if (action.status === 'done' || action.status === 'failed') return action;
    // A lost read is asked again: nothing happened outside.
    if (action.kind === 'tool' && dispatchState(action, this.lease) === 'retry_local') {
      action = await this.tx((tx) => reopenAction(tx, this.lease, action.id));
      // Another request asked again first: its answer is the answer.
      if (action.dispatch_state === 'submitted') return this.carry(action.id);
    }
    if (dispatchState(action, this.lease) === 'unknown') {
      const recovered = await this.reconcile(action);
      if (dispatchState(recovered, this.lease) === 'in_flight') return this.carry(action.id);
      if (recovered.dispatch_state === 'submitted') return recovered;
      action = recovered;
    }
    if (action.kind === 'record_write') return this.write(action);
    const sent = await this.dispatch(action);
    // Its worker died within this attempt. A read is asked again, and is never unknown to anyone.
    return sent.status === 'unknown' && dispatchState(sent, this.lease) === 'retry_local'
      ? this.carry(sent.id)
      : sent;
  }

  /** Holds the request a little longer, or ends it with `Pending`. */
  private async pause(ms = 500) {
    if (Date.now() + ms > this.until) throw new Pending();
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Waits for whatever is carrying an action out for this lease. */
  private async awaited(action: JobAction, ms?: number) {
    for (;;) {
      await this.pause(ms);
      const now = await this.tx(async (tx) => {
        await admitJob(tx, this.lease);
        return readAction(tx, this.lease.workspaceId, this.lease.jobId, action.id);
      });
      if (dispatchState(now, this.lease) !== 'in_flight') return now;
      // A call can outlive a worker inside the same run, whose model
      // role is still renewing. Check the dispatch again under the action lock.
      if (
        now.kind === 'function' &&
        now.picked_up_at &&
        Date.now() - now.picked_up_at.getTime() >= AGENT_CODE_LIMITS.runSeconds * 1000
      )
        return this.callFunction(now);
    }
  }

  /**
   * One of the agent's own tools. Its effect and its result commit together, so
   * one that another lease left granted did not happen and is carried out again.
   */
  private async local(action: JobAction) {
    const local = this.ports.local;
    if (!local)
      throw new AppError(409, 'job_runtime_unavailable', `${action.operation} has no runtime`);
    for (;;) {
      const granted = await this.tx(async (tx) => {
        // Under the job's lock: a retried request finds what the first one saved.
        await admitJob(tx, this.lease);
        const now = await readAction(tx, this.lease.workspaceId, this.lease.jobId, action.id, true);
        const state = dispatchState(now, this.lease);
        if (state === 'finished') return now;
        if (state === 'ready') return submitJobAction(tx, this.lease, action.id);
        if (state === 'in_flight') return undefined;
        await reopenAction(tx, this.lease, action.id);
        return submitJobAction(tx, this.lease, action.id);
      });
      if (granted) return granted.dispatchGranted ? local(this.lease, granted) : granted;
      await this.pause();
    }
  }

  private async write(action: JobAction) {
    const { decision_id: decisionId, position, operation } = action;
    if (!decisionId || position === null) throw new Error('a reserved write must be a call');
    if (!this.ports.recordWrite)
      throw new AppError(409, 'job_runtime_unavailable', `${operation} has no runtime`);
    try {
      // The record, its history and the action's result commit together.
      const written = await this.ports.recordWrite(this.lease, {
        intent: { scope: 'call', actionId: action.id, decisionId, position },
        kind: 'record_write',
        operation,
        input: (action.request as { input: Json }).input,
      });
      await this.ports.passed?.('written', written);
      return written;
    } catch (error) {
      if (endsRun(error)) throw error;
      return this.tx((tx) => refuseReserved(tx, action, (error as AppError).code));
    }
  }

  private service(action: JobAction) {
    const service = this.ports.service(action);
    if (!service)
      throw new AppError(409, 'job_runtime_unavailable', `${action.operation} has no runtime`);
    return service;
  }

  /** Sends through the action log as Jobs do: grant, request, result. */
  private async dispatch(action: JobAction) {
    const service = this.service(action);
    // Kept as a proposal instead, once the grant itself was seen to stand.
    const hold: HoldGrant | undefined =
      action.effect_class !== 'read' && (await this.isTest())
        ? (tx, grant) =>
            holdAction(tx, this.lease, action.id, async (inner) => {
              const granted = await grant(inner);
              return granted.status === 'pending'
                ? { result: { settled: true } }
                : { refused: granted };
            })
        : undefined;
    const granted = await this.tx(async (tx) => {
      // Before the job's lock, which a mail thread's lock comes before.
      const prepared = service.dispatch
        ? undefined
        : await service.prepare?.(tx, this.lease, action);
      if (action.effect_class === 'send') {
        await admitJob(tx, this.lease);
        // It may have been reserved by an earlier run. The gap was checked, and charged, then.
        // The stop rule and the channel are checked again now (§5.1 step 5).
        const refusal = await ruleRefusal(tx, this.lease, action, jobRules, { checkGap: false });
        if (refusal) return refuseReserved(tx, action, refusal);
      }
      if (service.dispatch) return { ...action, dispatchGranted: true };
      const grant = (inner: Tx) =>
        submitJobAction(inner, this.lease, action.id, {
          providerIdempotencyKey: action.id,
          ...prepared,
        });
      return hold ? hold(tx, grant) : grant(tx);
    });
    if (!granted.dispatchGranted) return granted;
    if (service.dispatch) {
      const sent = await service
        .dispatch(this.lease, action, this.until, hold)
        .catch(async (error) => {
          if (endsRun(error)) throw error;
          // Refused before it left, as a message too long for the provider: the model is told.
          const refused = await this.tx(async (tx) => {
            // Under the job's lock, on the action as it is now: a retry of this request that
            // overlaps it refuses once, and the charge comes back once.
            await admitJob(tx, this.lease);
            const now = await readAction(
              tx,
              this.lease.workspaceId,
              this.lease.jobId,
              action.id,
              true,
            );
            if (now.status !== 'pending' || now.dispatch_state !== 'reserved') return now;
            const { code, message } = error as AppError;
            return refuseReserved(tx, now, code, { message });
          });
          if (refused.status !== 'failed') throw error;
          return refused;
        });
      if (sent.status === 'pending') throw new Pending();
      return sent;
    }
    if (!service.perform) throw new Error('an outside service must perform or dispatch');
    await this.ports.passed?.('granted', granted);
    return this.record(granted, await service.perform(granted));
  }

  private record(action: JobAction, outcome: JobActionOutcome, tell = true) {
    const nonce = action.dispatch_nonce;
    if (!nonce) throw new Error('an outcome needs a dispatch');
    return this.tx((tx) =>
      resolveJobAction(tx, this.lease.workspaceId, action.id, nonce, outcome, tell),
    );
  }

  /** Whether the model of this run is shown the action with the answers it continues from. */
  private async shown(action: JobAction) {
    const id = action.parent_id ?? action.id;
    return (await this.decisions()).some(({ calls }) => calls.some((call) => call.id === id));
  }

  /** A request another lease sent: look for it, or repeat it where that is safe. */
  private async reconcile(action: JobAction) {
    if (this.reconciled.has(action.id)) return action;
    this.reconciled.add(action.id);
    // Its service is gone, as when the agent's mailbox was taken away: it stays unknown.
    const service = this.ports.service(action);
    if (!service) return action;
    const found = await service.find?.(action);
    // Its result is in this run's prompt, so no event tells the assignment again.
    if (found) return this.record(action, found, !(await this.shown(action)));
    if (service.repeatable) return this.tx((tx) => reopenAction(tx, this.lease, action.id));
    return action;
  }

  /**
   * Queues a function call for a worker and waits for its result. A call another
   * lease left is granted again: its finished steps return their saved results.
   */
  private async callFunction(action: JobAction): Promise<JobAction> {
    const queued = await this.tx(async (tx) => {
      await admitJob(tx, this.lease);
      const now = await readAction(tx, this.lease.workspaceId, this.lease.jobId, action.id, true);
      const state = dispatchState(now, this.lease);
      if (state === 'finished') return now;
      if (state === 'in_flight') {
        if (
          !now.picked_up_at ||
          (await jobClock(tx)).getTime() - now.picked_up_at.getTime() <
            AGENT_CODE_LIMITS.runSeconds * 1000
        )
          return now;
      }
      if (now.dispatch_state === 'submitted') {
        const [step] = await tx<{ unknown: boolean }[]>`
          select ${unknownStep(tx, tx`${action.id}::uuid`)} as unknown`;
        // It goes on once that step has a result.
        if (step?.unknown) return now;
        // What it does from here on is still caused by what started it (§8.4).
        await addRunCause(tx, this.lease, [now.first_run_id, now.dispatch_run_id]);
        await reopenAction(tx, this.lease, action.id, now.dispatch_nonce);
      }
      return submitJobAction(tx, this.lease, action.id);
    });
    if (queued.dispatchGranted) await this.ports.wakeFunction?.(this.lease.workspaceId, action.id);
    return dispatchState(queued, this.lease) === 'in_flight' ? this.awaited(queued, 250) : queued;
  }

  /**
   * A model step: a worker makes the request beside the sandbox. One that was
   * lost is asked again, so its result is never unknown.
   */
  private async model(action: JobAction) {
    const queued = await this.tx(async (tx) => {
      await admitJob(tx, this.lease);
      const now = await readAction(tx, this.lease.workspaceId, this.lease.jobId, action.id, true);
      const state = dispatchState(now, this.lease);
      if (state === 'finished' || state === 'in_flight') return now;
      // Reserved for this lease, which is what its worker looks for.
      return reopenAction(tx, this.lease, action.id);
    });
    let now = queued;
    while (now.status === 'pending') {
      await this.pause(250);
      now = await this.tx(async (tx) => {
        await admitJob(tx, this.lease);
        return readAction(tx, this.lease.workspaceId, this.lease.jobId, action.id);
      });
    }
    return now;
  }
}
