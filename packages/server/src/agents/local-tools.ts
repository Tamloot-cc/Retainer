import {
  AGENT_PAGE_LINK,
  AGENT_READ_TOOLS,
  AGENT_WHATSAPP_INFO,
  type AgentAssignmentTool,
  type AgentDefinition,
  type AssignmentStartInput,
  type assignmentToolInputs,
  cutText,
  type JobRecordFilter,
  pageLinkInputSchema,
} from '@retainer/shared';
import type { z } from 'zod';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import { bookingFits, touchesTime } from '../calendars/booking.js';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import {
  holdAction,
  readAction,
  resolveJobAction,
  settleUnknownAction,
} from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import { endsRun } from '../job-runtime/decisions.js';
import { lockPlanRouting, routeJobDelivery } from '../job-runtime/delivery.js';
import { lockJob, testOf } from '../job-runtime/state.js';
import type { JobAction, JobActionOutcome, JobLease, Json } from '../job-runtime/types.js';
import { cancelWakeup, setWakeup } from '../job-runtime/wakeups.js';
import { cancelWatch, feedPosition, markSeen, setWatch } from '../job-runtime/watches.js';
import { recordMatchesFilter } from '../records/filter-match.js';
import { getSchema } from '../schema/compiled.js';
import { readCall, readHistory } from './context.js';
import { type Mailboxes, pretendBody } from './mail.js';
import type { AgentPages } from './page-links.js';
import { lockAbout, startFromStep } from './start.js';
import { isAssignmentTool } from './tools.js';
import { whatsappInfo } from './whatsapp.js';
import { keepSettledSend, lockUnknownSend } from './whatsapp-send.js';

/** Notes in any script fit the run's report with an ending beside them. */
const NOTES_MAX_BYTES = 40_000;

/** A tool result larger than this is cut, and says so (§6.2). */
export const TOOL_RESULT_MAX = 60_000;

/** The tools that change or read only the assignment that calls them. A test runs them as they are. */
const STAYS: ReadonlySet<string> = new Set([
  'notes_update',
  'call_brief_update',
  'wakeup_set',
  'wakeup_cancel',
  'watch_set',
  'watch_cancel',
  'history_read',
  AGENT_WHATSAPP_INFO,
]);

const matches = async (tx: Tx, workspaceId: string, recordId: string, condition: unknown) =>
  recordMatchesFilter(
    tx,
    workspaceId,
    await getSchema(tx, workspaceId),
    recordId,
    condition as JobRecordFilter,
  );

// A batch may have committed all 50 writes before its last result is returned.
// Preserve one outcome per item even for a code step with a strict return limit.
function batchResult(output: unknown): Json {
  if (JSON.stringify(output).length <= TOOL_RESULT_MAX) return output as Json;
  const { results } = output as { results: Record<string, Json>[] };
  return {
    compact: true,
    results: results.map((item): Json => {
      if (item.error && typeof item.error === 'object' && !Array.isArray(item.error)) {
        const { code, message } = item.error;
        return {
          error: { code: String(code).slice(0, 100), message: String(message).slice(0, 50) },
        };
      }
      return { id: item.id ?? null, created: item.created ?? false };
    }),
  };
}

function capped(output: unknown, whole = false): Json {
  const text = JSON.stringify(output ?? null);
  if (text.length <= TOOL_RESULT_MAX) return (output ?? null) as Json;
  // Code cannot read a cut result, so its step fails instead.
  if (whole)
    throw new AppError(
      422,
      'result_too_large',
      `The result is ${text.length} characters and a step returns at most ${TOOL_RESULT_MAX}. Ask for less.`,
    );
  return {
    truncated: true,
    note: `The result was ${text.length} characters and is cut at ${TOOL_RESULT_MAX}. Narrow the call to read the rest.`,
    text: cutText(text, TOOL_RESULT_MAX),
  };
}

/**
 * An agent books only time that is free (agents-rebuild-step-5 §4.2). Checked in the
 * write itself, so of two that take one time the second is refused and rolled back.
 */
const checkBooking: NonNullable<NonNullable<Caller['assignment']>['written']> = async (
  tx,
  { schema, caller, record, fields },
) => {
  if (touchesTime(record.object, fields) && !(await bookingFits(tx, schema, caller, record)))
    throw new AppError(
      422,
      'slot_unavailable',
      'That time is taken, or cannot be confirmed as free.',
    );
};

/** The records a read showed: the one asked for, and those listed in the answer. */
function recordsRead(input: unknown, output: unknown): string[] {
  const ids = new Set<string>();
  const take = (value: unknown) => {
    if (typeof value === 'string' && isUuid(value)) ids.add(value);
  };
  if (input && typeof input === 'object') {
    const asked = input as Record<string, unknown>;
    for (const key of ['record', 'recordId', 'id']) take(asked[key]);
  }
  if (output && typeof output === 'object') {
    const answered = output as Record<string, unknown>;
    take(answered.id);
    take((answered.record as { id?: unknown } | undefined)?.id);
    for (const key of ['records', 'items', 'results'])
      if (Array.isArray(answered[key]))
        for (const item of (answered[key] as unknown[]).slice(0, 200))
          take((item as { id?: unknown } | null)?.id);
  }
  return [...ids];
}

export type LocalToolPorts = {
  sql: Sql;
  /** Retainer's own tools, as `/mcp` serves them. */
  host?: RetainerToolHost | undefined;
  /** The agent's caller for one call: its assignment is set for a write. */
  caller(lease: JobLease, assignment?: Caller['assignment']): Promise<Caller>;
  mailboxes: Mailboxes;
  pages: AgentPages;
};

type Input<T extends AgentAssignmentTool> = z.infer<(typeof assignmentToolInputs)[T]>;

const nonePending = (what: string) =>
  new AppError(
    404,
    'invalid_input',
    `There is no pending ${what} with this ID. It may have fired or been cancelled already.`,
  );

const failed = (error: AppError): JobActionOutcome => ({
  status: 'failed',
  errorCode: error.code,
  result: { message: error.message, ...(error.details as Record<string, Json> | undefined) },
});

/**
 * Carries out one of the agent's own tools from a granted action. A tool that
 * changes the assignment does it in the transaction that saves its result, so a
 * worker that dies leaves either both or neither, and the call can run again.
 */
export function localTools(ports: LocalToolPorts) {
  const { sql } = ports;

  /**
   * Runs a tool's effect and its result in one transaction, under the lease. `before` takes
   * the routing lock for an effect on another job, after the locks a member's edit takes first.
   * A test holds the effect of every tool but those that stay on its own assignment.
   */
  async function settle(
    lease: JobLease,
    action: JobAction,
    effect: (tx: Tx) => Promise<Json>,
    before?: (tx: Tx) => Promise<void>,
  ) {
    const nonce = action.dispatch_nonce;
    if (!nonce) throw new Error('a local tool needs a dispatch');
    const run = (outcome: (tx: Tx) => Promise<JobActionOutcome>, first = true) =>
      inWorkspace(sql, lease.workspaceId, async (tx) => {
        if (first) await before?.(tx);
        await admitJob(tx, lease);
        return resolveJobAction(tx, lease.workspaceId, action.id, nonce, await outcome(tx));
      });
    try {
      if (!STAYS.has(action.operation)) {
        const held = await inWorkspace(sql, lease.workspaceId, async (tx) => {
          if (!(await testOf(tx, lease.workspaceId, lease.jobId))) return undefined;
          await before?.(tx);
          return holdAction(tx, lease, action.id, async (inner) => ({
            result: await effect(inner),
          }));
        });
        if (held) return held;
      }
      return await run(async (tx) => ({ status: 'done', result: await effect(tx) }));
    } catch (error) {
      if (endsRun(error)) throw error;
      // The effect rolled back. Its refusal is the call's result.
      return run(async () => failed(error as AppError), false);
    }
  }

  async function assignmentTool(lease: JobLease, action: JobAction, tool: AgentAssignmentTool) {
    const ws = lease.workspaceId;
    const raw = (action.request as { input: unknown }).input;
    switch (tool) {
      case 'post_update':
        return settle(lease, action, async () => ({ updateId: action.id }));
      case 'notes_update': {
        const { notes } = raw as Input<'notes_update'>;
        return settle(lease, action, async (tx) => {
          // The notes travel in the run's report as JSON, which is limited in bytes.
          const bytes = Buffer.byteLength(JSON.stringify(notes));
          if (bytes > NOTES_MAX_BYTES)
            throw new AppError(
              422,
              'invalid_input',
              `The notes are ${bytes} bytes and the limit is ${NOTES_MAX_BYTES}. Shorten them.`,
            );
          await tx`update jobs set notes=${tx.json({ text: notes })} where workspace_id=${ws}
            and id=${lease.jobId}`;
          return { saved: true };
        });
      }
      case 'call_brief_update': {
        const { text } = raw as Input<'call_brief_update'>;
        return settle(lease, action, async (tx) => {
          await tx`update jobs set call_brief=${text} where workspace_id=${ws}
            and id=${lease.jobId}`;
          return { saved: true };
        });
      }
      case 'wakeup_set': {
        const input = raw as Input<'wakeup_set'>;
        return settle(lease, action, async (tx) => {
          const [clock] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
          const now = clock?.now ?? new Date();
          // Code reads the time its call first started at, however late it is carried on.
          const [call] = action.parent_id
            ? await tx<{ started: string | null }[]>`select request->'inputs'->>'now' as started
                from job_actions where workspace_id=${ws} and id=${action.parent_id}`
            : [];
          const started = call?.started ? new Date(call.started) : undefined;
          let at =
            'at' in input
              ? new Date(input.at)
              : new Date((started ?? now).getTime() + input.inMinutes * 60_000);
          // A time that passed meanwhile becomes the earliest one, and the result says which.
          const earliest = now.getTime() + 60_000;
          if (started && at.getTime() >= started.getTime() + 55_000 && at.getTime() < earliest)
            at = new Date(earliest);
          const made = await setWakeup(tx, lease, {
            at,
            reason: input.reason,
            actionId: action.id,
          });
          return { id: made.id, at: made.at.toISOString() };
        });
      }
      case 'wakeup_cancel': {
        const { id } = raw as Input<'wakeup_cancel'>;
        return settle(lease, action, async (tx) => {
          if (!(await cancelWakeup(tx, ws, lease.jobId, id))) throw nonePending('wake-up');
          return { cancelled: true };
        });
      }
      case 'watch_set': {
        const input = raw as Input<'watch_set'>;
        return settle(
          lease,
          action,
          async (tx) => {
            const condition = (input.condition ?? null) as Json | null;
            const result = await setWatch(tx, lease, {
              recordId: input.recordId,
              condition,
              ...(condition !== null && {
                matches: await matches(tx, ws, input.recordId, condition),
              }),
              reason: input.reason,
              actionId: action.id,
            });
            return result as Json;
          },
          // Before the lease is admitted: a writer of this record has committed, or will
          // find the watch when it publishes (see `setWatch`).
          async (tx) => {
            const [record] = await tx`select 1 from records where workspace_id=${ws}
              and id=${input.recordId} and deleted_at is null for share`;
            if (!record)
              throw new AppError(404, 'invalid_input', 'There is no record with this ID.');
          },
        );
      }
      case 'watch_cancel': {
        const { id } = raw as Input<'watch_cancel'>;
        return settle(lease, action, async (tx) => {
          if (!(await cancelWatch(tx, ws, lease.jobId, id))) throw nonePending('watch');
          return { cancelled: true };
        });
      }
      case 'history_read': {
        const input = raw as Input<'history_read'>;
        return settle(lease, action, async (tx) => {
          const job = await lockJob(tx, ws, lease.jobId);
          if (!job) throw new AppError(409, 'stale_lease', 'the assignment is gone');
          const [workspace] = await tx<{ zone: string | null }[]>`
            select settings->>'timeZone' as zone from workspaces where id=${ws}`;
          if (input.callId)
            return capped(
              await readCall(tx, ws, lease.jobId, input.callId, input.before),
              !!action.parent_id,
            );
          return capped(
            await readHistory(tx, {
              job,
              timeZone: workspace?.zone ?? 'UTC',
              mailboxes: ports.mailboxes,
              before: input.before,
              kinds: input.kinds,
              limit: input.limit,
            }),
            !!action.parent_id,
          );
        });
      }
      case 'assignment_message': {
        const input = raw as Input<'assignment_message'>;
        return settle(
          lease,
          action,
          async (tx) => {
            const [me] = await tx<{ agent: string; goal: string | null }[]>`
              select v.name as agent,j.input->>'goal' as goal from jobs j
                join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
              where j.workspace_id=${ws} and j.id=${lease.jobId}`;
            const [other] = await tx<{ id: string; plan_id: string }[]>`select id,plan_id from jobs
              where workspace_id=${ws} and id=${input.assignmentId} and plan_kind='agent'
                and id<>${lease.jobId} and test is null
                and state in ('running','waiting','needs_you')`;
            if (!me || !other)
              throw new AppError(
                404,
                'invalid_input',
                'There is no other live assignment in this workspace with this ID.',
              );
            const receipt = await routeJobDelivery(tx, ws, {
              planId: other.plan_id,
              sourceKind: 'peer',
              sourceScope: lease.jobId,
              sourceId: action.id,
              kind: 'peer',
              payload: {
                assignmentId: lease.jobId,
                agent: me.agent,
                goal: me.goal,
                text: input.text,
              },
              jobIds: [other.id],
            });
            if (receipt.disposition === 'ignored')
              throw new AppError(409, 'invalid_input', 'That assignment has ended.');
            return { delivered: true };
          },
          // Both agents' routing, in one order whoever writes to whom: it comes before the
          // lock of either assignment.
          async (tx) => {
            await lockJobAdmission(tx, lease);
            const plans = await tx<{ plan_id: string }[]>`select distinct plan_id from jobs
              where workspace_id=${ws} and id in (${lease.jobId},${input.assignmentId})
              order by plan_id`;
            for (const { plan_id } of plans) await lockPlanRouting(tx, ws, plan_id);
          },
        );
      }
      case 'action_resolve': {
        const input = raw as Input<'action_resolve'>;
        const resolve = async (tx: Tx) => {
          // The agent settles it itself, so it is told by this result and not by an event.
          const settled = await settleUnknownAction(
            tx,
            ws,
            lease.jobId,
            input.actionId,
            input.outcome === 'done'
              ? { status: 'done', evidence: { by: 'agent', evidence: input.evidence } }
              : {
                  status: 'failed',
                  errorCode: 'not_done',
                  evidence: { by: 'agent', evidence: input.evidence },
                },
            false,
          );
          await keepSettledSend(tx, ws, settled);
          return { resolved: true, actionId: settled.id, status: settled.status };
        };
        // A routine's step is told to its call, which takes the agent's routing.
        return settle(lease, action, resolve, async (tx) => {
          await lockJobAdmission(tx, lease);
          await lockUnknownSend(tx, ws, lease.jobId, input.actionId);
          await lockJobAdmission(tx, lease, { settleChild: true });
        });
      }
      default:
        // An ending is settled by the run, never carried out as a tool.
        throw new Error(`${tool} is an ending`);
    }
  }

  function startAssignment(lease: JobLease, action: JobAction) {
    const { input } = action.request as { input: AssignmentStartInput };
    return settle(
      lease,
      action,
      async (tx) => (await startFromStep(tx, lease, action.id, input)) as Json,
      async (tx) => {
        await lockJobAdmission(tx, lease);
        if (input.about) await lockAbout(tx, lease.workspaceId, input.about);
        await lockJobAdmission(tx, lease, { settleChild: true });
      },
    );
  }

  function pageLink(lease: JobLease, action: JobAction) {
    const input = pageLinkInputSchema.parse((action.request as { input: unknown }).input);
    return settle(
      lease,
      action,
      (tx) => ports.pages.issue(tx, lease, input),
      async (tx) => {
        await lockJobAdmission(tx, lease);
        await ports.pages.lock(tx, lease.workspaceId, input);
      },
    );
  }

  const whatsApp = (lease: JobLease, action: JobAction) =>
    settle(lease, action, async (tx) => {
      const [version] = await tx<{ definition: AgentDefinition }[]>`select v.definition from jobs j
        left join job_runs line on line.workspace_id=j.workspace_id and line.id=${lease.runId}
          and line.kind='call'
        join job_plan_versions v on v.workspace_id=j.workspace_id
          and v.id=coalesce(line.version_id,j.version_id)
        where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
      if (!version) throw new AppError(409, 'stale_lease', 'the assignment is gone');
      const { input } = action.request as { input: unknown };
      return capped(
        await whatsappInfo(tx, lease.workspaceId, lease.jobId, version.definition, input),
        !!action.parent_id,
      );
    });

  async function retainerTool(lease: JobLease, action: JobAction) {
    const host = ports.host;
    const nonce = action.dispatch_nonce;
    if (!host || !nonce)
      throw new AppError(409, 'job_runtime_unavailable', `${action.operation} has no runtime`);
    const input = (action.request as { input: unknown }).input;
    const read = AGENT_READ_TOOLS.some((name) => name === action.operation);
    const pretends = action.operation === 'get_event_content';
    // Any other read is the same in a test.
    const test =
      read && !pretends
        ? undefined
        : await inWorkspace(sql, lease.workspaceId, (tx) =>
            testOf(tx, lease.workspaceId, lease.jobId),
          );
    const resolve = (outcome: JobActionOutcome, seen?: { ids: string[]; position: string }) =>
      inWorkspace(sql, lease.workspaceId, async (tx) => {
        await admitJob(tx, lease);
        if (seen) await markSeen(tx, lease, seen.ids, seen.position);
        return resolveJobAction(tx, lease.workspaceId, action.id, nonce, outcome);
      });
    const refusal = (error: { code: string; message: string; details?: unknown }) =>
      ({
        status: 'failed',
        errorCode: error.code,
        result: {
          message: error.message,
          ...(error.details !== undefined && { details: error.details as Json }),
        },
      }) satisfies JobActionOutcome;

    if (test?.email && pretends) {
      const { eventId, from, subject, text } = test.email;
      if ((input as { event?: unknown } | null)?.event === eventId)
        return resolve({
          status: 'done',
          result: {
            parts: [
              {
                id: eventId,
                occurredAt: action.created_at.toISOString(),
                originalDate: null,
                text: pretendBody({ from, subject, text }),
              },
            ],
            nextAfter: null,
          },
        });
    }
    if (read) {
      // Taken before the read: a change after it is newer than what the model was shown.
      const position = await inWorkspace(sql, lease.workspaceId, (tx) =>
        feedPosition(tx, lease.workspaceId),
      );
      const result = await host.call(await ports.caller(lease), action.operation, input);
      if (!result.ok) return resolve(refusal(result.error));
      let output: Json;
      try {
        output = capped(result.output, !!action.parent_id);
      } catch (error) {
        return resolve(failed(error as AppError));
      }
      return resolve(
        { status: 'done', result: output },
        { ids: recordsRead(input, result.output), position },
      );
    }
    let held: { result: Json } | undefined;
    const result = await host.call(
      await ports.caller(lease, {
        lease,
        actionId: action.id,
        nonce,
        ...(action.operation === 'upsert_records' && {
          batch: { saved: (action.result as { results?: unknown[] } | null)?.results ?? [] },
        }),
        ...(test && {
          hold: (output) => {
            held = {
              result: action.operation === 'upsert_records' ? batchResult(output) : capped(output),
            };
            throw new AppError(409, 'held_in_test', 'A test keeps this write as a proposal.');
          },
        }),
        result: (output) => capped(output),
        recordIds: (output) => recordsRead(input, output),
        written: checkBooking,
      }),
      action.operation,
      input,
    );
    return inWorkspace(sql, lease.workspaceId, async (tx) => {
      const now = await readAction(tx, lease.workspaceId, lease.jobId, action.id);
      if (now.status === 'done') return now;
      const kept = held;
      if (kept) return holdAction(tx, lease, action.id, async () => kept);
      // A refused write is settled as a child: the agent's routing comes before the job.
      await lockJobAdmission(tx, lease, { settleChild: true });
      await admitJob(tx, lease);
      return resolveJobAction(
        tx,
        lease.workspaceId,
        action.id,
        nonce,
        result.ok
          ? {
              status: 'done',
              result:
                action.operation === 'upsert_records'
                  ? batchResult(result.output)
                  : capped(result.output),
            }
          : refusal(result.error),
      );
    });
  }

  return (lease: JobLease, action: JobAction): Promise<JobAction> =>
    isAssignmentTool(action.operation)
      ? assignmentTool(lease, action, action.operation)
      : action.operation === 'assignment_start'
        ? startAssignment(lease, action)
        : action.operation === AGENT_WHATSAPP_INFO
          ? whatsApp(lease, action)
          : action.operation === AGENT_PAGE_LINK
            ? pageLink(lease, action)
            : retainerTool(lease, action);
}
