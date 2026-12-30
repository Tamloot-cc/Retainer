import {
  AGENT_READ_TOOLS,
  type AgentAssignmentTool,
  type assignmentToolInputs,
  type JobRecordFilter,
} from '@retainer/shared';
import type { z } from 'zod';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import {
  readAction,
  resolveJobAction,
  saveWriteResult,
  settleUnknownAction,
} from '../job-runtime/actions.js';
import { admitJob } from '../job-runtime/authority.js';
import { lockPlanRouting, routeJobDelivery } from '../job-runtime/delivery.js';
import { lockJob } from '../job-runtime/state.js';
import type {
  JobAccountBinding,
  JobAction,
  JobActionOutcome,
  JobLease,
  Json,
} from '../job-runtime/types.js';
import { cancelWakeup, setWakeup } from '../job-runtime/wakeups.js';
import { cancelWatch, feedPosition, markSeen, setWatch } from '../job-runtime/watches.js';
import { recordMatchesFilter } from '../records/filter-match.js';
import { getSchema } from '../schema/compiled.js';
import { readHistory } from './context.js';
import type { MailAdapter } from './mail.js';
import { endsRun } from './run.js';
import { isAssignmentTool } from './tools.js';

/** Notes in any script fit the run's report with an ending beside them. */
const NOTES_MAX_BYTES = 40_000;

/** A tool result larger than this is cut, and says so (§6.2). */
export const TOOL_RESULT_MAX = 60_000;

const matches = async (tx: Tx, workspaceId: string, recordId: string, condition: unknown) =>
  recordMatchesFilter(
    tx,
    workspaceId,
    await getSchema(tx, workspaceId),
    recordId,
    condition as JobRecordFilter,
  );

function capped(output: unknown): Json {
  const text = JSON.stringify(output ?? null);
  if (text.length <= TOOL_RESULT_MAX) return (output ?? null) as Json;
  return {
    truncated: true,
    note: `The result was ${text.length} characters and is cut at ${TOOL_RESULT_MAX}. Narrow the call to read the rest.`,
    text: text.slice(0, TOOL_RESULT_MAX),
  };
}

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
  /** The mailbox of the assignment, for the messages `history_read` returns. */
  mail(
    tx: Tx,
    lease: JobLease,
  ): Promise<{ adapter: MailAdapter; account: JobAccountBinding } | undefined>;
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

  /** Runs a tool's effect and its result in one transaction, under the lease. */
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
      case 'notes_update': {
        const { notes } = raw as Input<'notes_update'>;
        return settle(lease, action, async (tx) => {
          // The notes travel in the run's report, which is limited in bytes.
          const bytes = Buffer.byteLength(notes);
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
      case 'wakeup_set': {
        const input = raw as Input<'wakeup_set'>;
        return settle(lease, action, async (tx) => {
          const [clock] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
          const at =
            'at' in input
              ? new Date(input.at)
              : new Date((clock?.now ?? new Date()).getTime() + input.inMinutes * 60_000);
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
          return capped(
            await readHistory(tx, {
              job,
              timeZone: workspace?.zone ?? 'UTC',
              mail: await ports.mail(tx, lease),
              before: input.before,
              kinds: input.kinds,
              limit: input.limit,
            }),
          );
        });
      }
      case 'assignment_message': {
        const input = raw as Input<'assignment_message'>;
        return settle(
          lease,
          action,
          async (tx) => {
            const [me] = await tx<{ plan_id: string; goal: string | null }[]>`
              select plan_id,input->>'goal' as goal from jobs where workspace_id=${ws}
                and id=${lease.jobId}`;
            const [other] = await tx<{ id: string }[]>`select id from jobs
              where workspace_id=${ws} and id=${input.assignmentId} and plan_id=${me?.plan_id ?? null}
                and id<>${lease.jobId} and state in ('running','waiting','needs_you')`;
            if (!me || !other)
              throw new AppError(
                404,
                'invalid_input',
                'There is no other live assignment of this agent with this ID.',
              );
            const receipt = await routeJobDelivery(tx, ws, {
              planId: me.plan_id,
              sourceKind: 'peer',
              sourceScope: lease.jobId,
              sourceId: action.id,
              kind: 'peer',
              payload: { assignmentId: lease.jobId, goal: me.goal, text: input.text },
              jobIds: [other.id],
            });
            if (receipt.disposition === 'ignored')
              throw new AppError(409, 'invalid_input', 'That assignment has ended.');
            return { delivered: true };
          },
          // Routing comes before any job's lock.
          async (tx) => {
            const [me] = await tx<{ plan_id: string }[]>`select plan_id from jobs
              where workspace_id=${ws} and id=${lease.jobId}`;
            if (me) await lockPlanRouting(tx, ws, me.plan_id);
          },
        );
      }
      case 'action_resolve': {
        const input = raw as Input<'action_resolve'>;
        return settle(lease, action, async (tx) => {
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
          return { resolved: true, actionId: settled.id, status: settled.status };
        });
      }
      default:
        // An ending is settled by the run, never carried out as a tool.
        throw new Error(`${tool} is an ending`);
    }
  }

  async function retainerTool(lease: JobLease, action: JobAction) {
    const host = ports.host;
    const nonce = action.dispatch_nonce;
    if (!host || !nonce)
      throw new AppError(409, 'job_runtime_unavailable', `${action.operation} has no runtime`);
    const input = (action.request as { input: unknown }).input;
    const read = AGENT_READ_TOOLS.some((name) => name === action.operation);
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

    if (read) {
      // Taken before the read: a change after it is newer than what the model was shown.
      const position = await inWorkspace(sql, lease.workspaceId, (tx) =>
        feedPosition(tx, lease.workspaceId),
      );
      const result = await host.call(await ports.caller(lease), action.operation, input);
      if (!result.ok) return resolve(refusal(result.error));
      return resolve(
        { status: 'done', result: capped(result.output) },
        { ids: recordsRead(input, result.output), position },
      );
    }
    // The feed before the write: a change up to here was not this call's.
    const before = await inWorkspace(sql, lease.workspaceId, (tx) =>
      feedPosition(tx, lease.workspaceId),
    );
    const result = await host.call(
      await ports.caller(lease, { lease, actionId: action.id, nonce }),
      action.operation,
      input,
    );
    return inWorkspace(sql, lease.workspaceId, async (tx) => {
      // Its own write never wakes an assignment: a watch it sets next waits for a newer change.
      // Not when someone else changed the record since the run last saw it: that is still news.
      if (result.ok)
        for (const id of recordsRead(input, result.output))
          await tx`update job_runs set seen_changes=seen_changes || jsonb_build_object(${id}::text,
              (select max(c.position)::text from record_changes c
                where c.workspace_id=${lease.workspaceId} and c.record_id=${id}))
            where workspace_id=${lease.workspaceId} and id=${lease.runId} and seen_changes ? ${id}
              and exists (select 1 from record_changes c where c.workspace_id=${lease.workspaceId}
                and c.record_id=${id})
              and not exists (select 1 from record_changes c
                where c.workspace_id=${lease.workspaceId} and c.record_id=${id}
                  and c.position>(seen_changes->>${id})::bigint and c.position<=${before}::bigint)`;
      const now = await readAction(tx, lease.workspaceId, lease.jobId, action.id);
      // The write finished the action as it committed. Only what the model sees is left to save.
      if (now.status === 'done')
        return saveWriteResult(
          tx,
          lease,
          action.id,
          capped(result.ok ? result.output : { written: true, error: result.error }),
        );
      await admitJob(tx, lease);
      return resolveJobAction(
        tx,
        lease.workspaceId,
        action.id,
        nonce,
        result.ok ? { status: 'done', result: capped(result.output) } : refusal(result.error),
      );
    });
  }

  return (lease: JobLease, action: JobAction): Promise<JobAction> =>
    isAssignmentTool(action.operation)
      ? assignmentTool(lease, action, action.operation)
      : retainerTool(lease, action);
}
