/**
 * One agent worker in a process of its own (persistent-agents-evaluation §2).
 * It claims one run with the real engine and carries it out. The model and the
 * providers live in the test's process and are asked over IPC, so what they saw
 * survives this process, and the test can SIGKILL it instead of answering.
 */

import type { OutsideService } from '../../src/agents/mail.js';
import { type AgentFunction, AgentRun } from '../../src/agents/run.js';
import { createSql, RUNTIME_ROLE } from '../../src/db/client.js';
import { AppError } from '../../src/errors.js';
import { requestHash } from '../../src/idempotency.js';
import { claimJobThread } from '../../src/job-runtime/actions.js';
import type { DecidedCall, SavedDecision } from '../../src/job-runtime/decisions.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import type {
  JobAction,
  JobActionOutcome,
  JobDelivery,
  JobReport,
} from '../../src/job-runtime/types.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { jobRules } from '../../src/jobs/rules.js';

/** What the model is asked with: the deliveries, and everything decided and done about them. */
export type AgentTurn = {
  deliveries: JobDelivery[];
  decisions: SavedDecision[];
  unresolved: JobAction[];
  /** Results of earlier runs that this run established or finished. */
  recovered: JobAction[];
};
export type AgentAnswer = { message?: string; calls: DecidedCall[]; report?: JobReport };

export type WorkerStart = {
  url: string;
  workspaceId: string;
  jobId: string;
  connectionId: string;
  /** What the mail provider offers after a lost answer: a lookup, repeat by key, or neither. */
  mail: 'receipt' | 'key' | 'neither';
};
export type FollowUpInput = {
  to: string;
  patient: string;
  appointmentType: string;
  patientType: string;
  stageKey: string;
  titleKey: string;
  /** Goes on after a step fails, as careless code might. */
  careless?: boolean;
};

let asked = 0;
const waiting = new Map<number, (value: unknown) => void>();
function ask<T>(kind: string, payload: unknown = null): Promise<T> {
  const id = ++asked;
  return new Promise((resolve) => {
    waiting.set(id, resolve as (value: unknown) => void);
    process.send?.({ id, kind, payload: JSON.parse(JSON.stringify(payload)) });
  });
}

/** Books, then sends, then writes: the fifth case. */
const bookAndConfirm: AgentFunction = async (raw, ctx) => {
  const input = raw as unknown as FollowUpInput;
  const slot = await ask<string>('slot');
  const booked = await ctx.step('book', {
    operation: {
      kind: 'record_write',
      operation: 'records.upsert',
      objectTypeId: input.appointmentType,
    },
    input: { object: 'appointment', values: { [input.titleKey]: `Visit at ${slot}` } },
  });
  const send = ctx.step('confirm', {
    operation: { kind: 'tool', operation: 'gmail_send_email' },
    input: { to: input.to, body: `See you at ${slot}` },
    targets: [`email:${input.to}`],
  });
  await (input.careless ? send.catch(() => null) : send);
  const write = ctx.step('stage', {
    operation: {
      kind: 'record_write',
      operation: 'records.patch',
      objectTypeId: input.patientType,
    },
    input: { object: 'patient', id: input.patient, values: { [input.stageKey]: 'booked' } },
  });
  await (input.careless ? write.catch(() => null) : write);
  return { appointment: (booked as { id: string }).id };
};

async function work(start: WorkerStart) {
  const sql = createSql(start.url, { role: RUNTIME_ROLE, max: 3 });
  const engine = new JobEngine(sql, 'agent-crash-test', { rules: jobRules });
  const claimed = await engine.claim(start.workspaceId, start.jobId);
  if (!claimed) return { claimed: false };
  await ask('claimed', { runId: claimed.run.id, attempt: claimed.run.attempt });
  const request = (action: JobAction) => ({
    key: action.id,
    input: (action.request as { input: unknown }).input,
  });
  const services: Record<string, OutsideService> = {
    gmail_send_email: {
      prepare: async (tx, lease, action) => {
        await claimJobThread(tx, lease, action.id, {
          provider: 'gmail',
          accountId: start.connectionId,
          providerThreadId: 'thread',
        });
        return { providerDraftId: `draft-${action.id}` };
      },
      perform: (action) => ask<JobActionOutcome>('mail', request(action)),
      ...(start.mail === 'receipt' && {
        find: (action: JobAction) => ask<JobActionOutcome | null>('findMail', action.id),
      }),
      ...(start.mail === 'key' && { repeatable: true }),
    },
    clinic_book: {
      perform: (action) => ask<JobActionOutcome>('book', request(action)),
      find: (action) => ask<JobActionOutcome | null>('findBooking', action.id),
    },
  };
  const run = new AgentRun(
    {
      sql,
      engine,
      service: (action) => services[action.operation],
      recordWrite: jobRecordActions(sql),
      functions: { bookAndConfirm },
      // The scripted model ends a run with a whole report, kept as the decision's ending.
      report: async (_lease, decision) => ({ report: decision.ending as unknown as JobReport }),
      passed: (boundary, action) =>
        ask(boundary, action && { id: action.id, operation: action.operation }),
    },
    claimed,
  );
  try {
    try {
      const recovered = await run.recover();
      for (let answers = 0; ; answers++) {
        const settled = await run.end();
        if (settled) return { claimed: true, settled };
        if (answers >= 10)
          throw new AppError(422, 'agent_answer_limit', 'the agent did not end its run');
        const decisions = await run.decisions();
        const answer = await ask<AgentAnswer>('model', {
          deliveries: claimed.deliveries,
          decisions,
          unresolved: await run.unresolved(),
          recovered,
        } satisfies AgentTurn);
        if (!answer.calls.length && !answer.report)
          throw new AppError(422, 'agent_without_ending', 'the agent stopped without an ending');
        await run.save(
          {
            number: decisions.filter((decision) => decision.run_id === claimed.run.id).length + 1,
            hash: requestHash(answer),
            ...(answer.message !== undefined && { message: answer.message }),
            inboxSeq: claimed.deliveries.at(-1)?.seq ?? '0',
          },
          async () => ({
            calls: answer.calls.map((call) => ({ ...call, rules: jobRules })),
            ending: (answer.report ?? null) as never,
          }),
        );
      }
    } catch (error) {
      return { claimed: true, settled: await run.fail(error) };
    }
  } catch (error) {
    return { claimed: true, error: (error as { code?: string }).code ?? String(error) };
  } finally {
    await sql.end();
  }
}

process.on('message', (message: { start?: WorkerStart; id?: number; value?: unknown }) => {
  if (message.start)
    void work(message.start).then(
      (result) => process.send?.({ kind: 'result', payload: result }, () => process.exit(0)),
      (error) =>
        process.send?.({ kind: 'result', payload: { claimed: false, error: String(error) } }, () =>
          process.exit(1),
        ),
    );
  else if (message.id) waiting.get(message.id)?.(message.value);
});
process.send?.({ kind: 'ready' });
