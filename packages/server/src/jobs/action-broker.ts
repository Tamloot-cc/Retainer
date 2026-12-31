import {
  calendarQuerySchema,
  type JobActionResult,
  type JobEnding,
  type JobRuntimeContext,
  jobMembersRequestSchema,
  type jobReadRequestSchema,
  jobRuntimeContextSchema,
} from '@retainer/shared';
import { z } from 'zod';
import { jobRules } from '../agents/rules.js';
import { queryCalendarInTransaction } from '../calendars/read.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import {
  actionOperation,
  readAction,
  refuseReservedSend,
  ruleRefusal,
} from '../job-runtime/actions.js';
import { admitJob } from '../job-runtime/authority.js';
import type { JobEngine } from '../job-runtime/engine.js';
import { familyCanRead, familyScope, restrictFamilyReads } from '../job-runtime/family-fence.js';
import { planPrevious, sendAllowedAt } from '../job-runtime/plan-rules.js';
import type { JobAction, JobEffect, JobLease, Json } from '../job-runtime/types.js';
import { keyed, mapFilter } from '../records/plan-data.js';
import { queryInputSchema, queryRecords } from '../records/query.js';
import { findLiveRecord, getRecord } from '../records/read.js';
import { requireObject } from '../records/service.js';
import { contextInputSchema, contextPack } from '../retrieval/context.js';
import { timelineInputSchema, timelinePage } from '../retrieval/timeline.js';
import { type CompiledObject, type CompiledSchema, getSchema } from '../schema/compiled.js';
import { readJobEventContent } from './evidence.js';
import { jobMembers, readsMembers } from './members.js';

type ReadRequest = z.infer<typeof jobReadRequestSchema>;
export type JobActionGuard = (tx: Tx) => Promise<void>;
type Adapter = {
  enqueue(tx: Tx, lease: JobLease, request: JobEffect, guard?: JobActionGuard): Promise<JobAction>;
  retry(tx: Tx, lease: JobLease, action: JobAction): Promise<JobAction>;
};
type OutboundAdapter = Adapter & { dispatch(lease: JobLease, actionId: string): Promise<unknown> };
type Options = {
  sql: Sql;
  engine: Pick<JobEngine, 'context' | 'validateEnding' | 'fail'>;
  tool: Adapter;
  wakeTools?: () => Promise<void>;
  model?: Pick<Adapter, 'enqueue'>;
  recordWrite: (lease: JobLease, request: JobEffect, guard?: JobActionGuard) => Promise<JobAction>;
  /** Page links: made in one transaction, like a record write. */
  pageLink?: Options['recordWrite'];
  agent?: Pick<Adapter, 'enqueue'>;
  /** Phone calls: admitted in the broker's transaction, then dialed after it commits. */
  calls?: OutboundAdapter;
  whatsapp?: OutboundAdapter;
};

/** What an action returned. A capability shows only the properties its agent publishes. */
function visibleResult(action: JobAction) {
  const outputs = actionOperation(action).capability?.outputs;
  if (!outputs) return action.result;
  const all = z.record(z.string(), z.json()).safeParse(action.result).data ?? {};
  return Object.fromEntries(Object.entries(all).filter(([key]) => outputs.includes(key)));
}

function result(action: JobAction): JobActionResult {
  return {
    actionId: action.id,
    status: action.status,
    ...(action.status === 'done' ? { result: visibleResult(action) } : {}),
    ...(action.error_code ? { errorCode: action.error_code } : {}),
  };
}

const queryRequest = queryInputSchema
  .pick({
    filter: true,
    sort: true,
    limit: true,
    cursor: true,
  })
  .extend({ object: z.string().min(1) });
const getRequest = z.strictObject({ object: z.string().min(1), id: z.uuid() });
const contextRequest = getRequest.extend(contextInputSchema.partial().shape);
const timelineRequest = getRequest.extend(timelineInputSchema.partial().shape);

/** Read operations admitted by the grant to read an object's records (§9.1). */
export const readGrant = (operation: ReadRequest['operation']) =>
  operation === 'records.query' ? 'records.query' : 'records.get';

/** Whether a live, visible record of this object has this ID. */
async function isRecordOf(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  object: CompiledObject,
  id: string,
) {
  try {
    const row = await findLiveRecord(tx, workspaceId, schema, id);
    return row.object_type_id === object.id ? row.id : null;
  } catch (error) {
    if (error instanceof AppError && error.status === 404) return null;
    throw error;
  }
}

type HistoryRow = Pick<JobAction, 'id' | 'intent_key' | 'operation' | 'status' | 'error_code'>;

async function history(tx: Tx, lease: JobLease, cursor: string | undefined) {
  const rows = await tx<HistoryRow[]>`
    select id,intent_key,operation,status,error_code from job_actions
    where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
      and (${cursor ?? null}::uuid is null or id<${cursor ?? null})
    order by id desc limit 51`;
  const items = rows.slice(0, 50).map((action) => ({
    actionId: action.id,
    intentKey: action.intent_key,
    operation: action.operation,
    status: action.status,
    ...(action.error_code ? { errorCode: action.error_code } : {}),
  }));
  return {
    items,
    nextCursor: rows.length > items.length ? (items.at(-1)?.actionId ?? null) : null,
  };
}

/** The same workspace lease and ledger back sandbox calls and job-bound agent tools. */
export class JobActionBroker {
  constructor(private readonly options: Options) {}

  private async withAuthority<T>(lease: JobLease, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof z.ZodError)
        throw new AppError(
          422,
          'invalid_job_request',
          'the action input does not match the job SDK',
        );
      if (error instanceof AppError && error.code === 'job_authority_lost') {
        try {
          await this.options.engine.fail(lease, error.code);
        } catch (settlement) {
          if (!(settlement instanceof AppError) || settlement.code !== 'stale_lease')
            throw settlement;
        }
      }
      throw error;
    }
  }

  async context(lease: JobLease, deliveryAfter?: string): Promise<JobRuntimeContext> {
    const {
      context: { job, run, version, deliveries, timeZone, nextDeliveryCursor },
      actions,
      previous,
      allowedAt,
    } = await this.withAuthority(lease, async () => {
      const context = await this.options.engine.context(lease, deliveryAfter);
      return inWorkspace(this.options.sql, lease.workspaceId, async (tx) => {
        const { authority } = await admitJob(tx, lease);
        const { job, run, version } = context;
        const scope = authority.fence ? await familyScope(tx, lease) : null;
        const deliveries = scope
          ? context.deliveries.filter(({ payload, kind }) => {
              if (typeof payload !== 'object' || !payload || Array.isArray(payload)) return true;
              const ids = [payload.eventId, payload.recordId, payload.focusRecordId].filter(
                (id): id is string => typeof id === 'string',
              );
              return (
                ids.every((id) => familyCanRead(scope, id)) &&
                (!['reply', 'call'].includes(kind) || ids.length > 0)
              );
            })
          : context.deliveries;
        const focus = run.focus_at_claim;
        return {
          context: { ...context, deliveries },
          actions: await history(tx, lease, undefined),
          previous: await planPrevious(tx, lease.workspaceId, job.plan_id, focus, job.id),
          allowedAt: await sendAllowedAt(
            tx,
            lease.workspaceId,
            job.plan_id,
            focus,
            version.rules,
            context.now,
          ),
        };
      });
    });
    return jobRuntimeContextSchema.parse({
      job: {
        id: job.id,
        goal: version.goal,
        completionCriteria: version.completion_criteria,
        input: job.input,
        focusRecordId: run.focus_at_claim,
        notes: run.notes_at_claim,
        timer:
          run.timer_at_claim && run.timer_reason_at_claim
            ? { at: run.timer_at_claim.toISOString(), reason: run.timer_reason_at_claim }
            : null,
        previous,
        sendAllowedAt: allowedAt?.toISOString() ?? null,
      },
      run: {
        id: run.id,
        now: run.claimed_at.toISOString(),
        timeZone,
        finalReason: run.final_reason,
      },
      deliveries: deliveries.map(({ id, kind, payload, received_at }) => ({
        id,
        kind,
        payload,
        receivedAt: received_at.toISOString(),
      })),
      ...(nextDeliveryCursor === undefined ? {} : { nextDeliveryCursor }),
      history: actions,
    });
  }

  async read(
    lease: JobLease,
    { operation, args }: ReadRequest,
    guard?: JobActionGuard,
  ): Promise<Json> {
    return this.withAuthority(lease, () =>
      inWorkspace(this.options.sql, lease.workspaceId, async (tx) => {
        if (operation === 'history') {
          const { cursor } = z.strictObject({ cursor: z.uuid().optional() }).parse(args);
          await admitJob(tx, lease);
          await guard?.(tx);
          return history(tx, lease, cursor);
        }
        const schema = await getSchema(tx, lease.workspaceId);
        if (operation === 'calendar.get') {
          const query = calendarQuerySchema.parse(args);
          const { authority, actor } = await admitJob(tx, lease, {
            kind: 'calendar_read',
            operation: 'calendar.get',
          });
          await guard?.(tx);
          const fenced = authority.fence && (await familyScope(tx, lease));
          // The job reads as the member it acts for, whose own calendar is the default.
          // A member reads every calendar of the workspace, so the job may name any of them.
          return z.json().parse(
            await queryCalendarInTransaction(
              tx,
              schema,
              {
                workspaceId: lease.workspaceId,
                actor,
                scopes: ['read'],
                userId: authority.principalUserId,
              },
              fenced ? { ...query, busyOnly: true } : query,
            ),
          );
        }
        if (operation === 'members') {
          const { ids } = jobMembersRequestSchema.parse(args);
          const { authority, scopes } = await admitJob(tx, lease);
          await guard?.(tx);
          if (!scopes.includes('read') || !readsMembers(schema, authority.records))
            throw new AppError(
              403,
              'job_operation_forbidden',
              'the approved job grant has no object with a member field',
            );
          return z.json().parse(await jobMembers(tx, ids));
        }
        const object = requireObject(schema, z.string().min(1).parse(args.object));
        const { authority } = await admitJob(tx, lease, {
          kind: 'record_read',
          operation: readGrant(operation),
          objectTypeId: object.id,
        });
        await guard?.(tx);
        const scope = authority.fence ? await familyScope(tx, lease) : null;
        if (scope) await restrictFamilyReads(tx, scope);
        if (operation === 'events.content') {
          const { id } = getRequest.parse(args);
          return object.isEvent ? readJobEventContent(tx, lease, schema, object.id, id) : null;
        }
        if (operation === 'records.context') {
          const { id, tokenBudget } = contextRequest.parse(args);
          const record = await isRecordOf(tx, lease.workspaceId, schema, object, id);
          if (!record) return null;
          return z
            .json()
            .parse(
              await contextPack(
                tx,
                lease.workspaceId,
                schema,
                record,
                contextInputSchema.parse({ tokenBudget }),
              ),
            );
        }
        if (operation === 'records.timeline') {
          const { id, object: _object, ...input } = timelineRequest.parse(args);
          const record = await isRecordOf(tx, lease.workspaceId, schema, object, id);
          if (!record) return null;
          return z
            .json()
            .parse(
              await timelinePage(
                tx,
                lease.workspaceId,
                schema,
                record,
                timelineInputSchema.parse(input),
              ),
            );
        }
        if (operation === 'records.get') {
          const { id } = getRequest.parse(args);
          try {
            const record = await getRecord(tx, lease.workspaceId, schema, id);
            return record.object === object.name ? z.json().parse(keyed(schema, record)) : null;
          } catch (error) {
            if (error instanceof AppError && error.status === 404) return null;
            throw error;
          }
        }
        const { object: _object, ...input } = queryRequest.parse(args);
        const page = await queryRecords(tx, lease.workspaceId, schema, object, {
          ...input,
          limit: Math.min(input.limit, 100),
          ...(input.filter ? { filter: mapFilter(object, input.filter, 'name') } : {}),
          ...(input.sort
            ? {
                sort: input.sort.map((entry) => ({
                  ...entry,
                  field: nameForKey(object, entry.field),
                })),
              }
            : {}),
        });
        return z.json().parse({
          records: page.records.map((record) => keyed(schema, record)),
          count: page.records.length,
          nextCursor: page.nextCursor,
        });
      }),
    );
  }

  async invoke(
    lease: JobLease,
    request: JobEffect,
    guard?: JobActionGuard,
  ): Promise<JobActionResult> {
    const write =
      request.kind === 'record_write'
        ? this.options.recordWrite
        : request.kind === 'page_link'
          ? this.options.pageLink
          : undefined;
    if (write)
      return this.withAuthority(lease, async () => result(await write(lease, request, guard)));
    const outbound = this.outbound(request.kind);
    const adapter =
      request.kind === 'agent_call'
        ? this.options.agent
        : request.kind === 'model'
          ? this.options.model
          : request.kind === 'tool'
            ? this.options.tool
            : outbound;
    if (!adapter)
      throw new AppError(409, 'job_runtime_unavailable', 'this job operation has no runtime');
    const outcome = await this.withAuthority(lease, () =>
      inWorkspace(this.options.sql, lease.workspaceId, async (tx) => {
        if (guard && request.kind !== 'tool' && !outbound) {
          await admitJob(tx, lease);
          await guard(tx);
        }
        return result(await adapter.enqueue(tx, lease, request, guard));
      }),
    );
    if (request.kind === 'tool' && outcome.status === 'pending') await this.options.wakeTools?.();
    if (outbound && outcome.status === 'pending')
      return this.dispatch(outbound, lease, outcome.actionId);
    return outcome;
  }

  private outbound(kind: string) {
    return kind === 'call'
      ? this.options.calls
      : kind === 'whatsapp'
        ? this.options.whatsapp
        : undefined;
  }

  private async dispatch(adapter: OutboundAdapter, lease: JobLease, actionId: string) {
    await this.withAuthority(lease, () => adapter.dispatch(lease, actionId));
    return this.poll(lease, actionId);
  }

  async poll(lease: JobLease, actionId: string, guard?: JobActionGuard) {
    return this.withAuthority(lease, () =>
      inWorkspace(this.options.sql, lease.workspaceId, async (tx) => {
        await admitJob(tx, lease);
        await guard?.(tx);
        const action = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
        if (
          action.kind !== 'tool' ||
          action.status !== 'pending' ||
          action.dispatch_state !== 'reserved' ||
          action.dispatch_fence !== lease.fence ||
          !action.extension_job_id
        )
          return result(action);
        const [terminal] = await tx<{ code: string | null }[]>`
        select code from extension_jobs where workspace_id=${lease.workspaceId}
          and id=${action.extension_job_id} and status in ('failed','cancelled')`;
        if (!terminal) return result(action);
        const [failed] = await tx<JobAction[]>`update job_actions set status='failed',
        error_code=${terminal.code ?? 'tool_failed'},finished_at=clock_timestamp()
        where id=${action.id} and dispatch_state='reserved' and status='pending' returning *`;
        return result(failed ?? action);
      }),
    );
  }

  async dispatchRetry(lease: JobLease, actionId: string) {
    let outbound: OutboundAdapter | undefined;
    const outcome = await this.withAuthority(lease, () =>
      inWorkspace(this.options.sql, lease.workspaceId, async (tx) => {
        await admitJob(tx, lease);
        const [claimed] = await tx`select 1 from job_inbox
        where job_id=${lease.jobId} and run_id=${lease.runId}
          and kind='action_retry' and payload->>'actionId'=${actionId}`;
        if (!claimed)
          throw new AppError(403, 'job_retry_not_claimed', 'this batch did not claim that retry');
        const action = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
        if (!action.retry_of || !['tool', 'call', 'whatsapp'].includes(action.kind))
          throw notFound('job action retry');
        // An authorized resend still honors the stop rule; its prompted run is exempt from the gap.
        const refusal =
          action.effect_class === 'send' &&
          action.status === 'pending' &&
          action.dispatch_state === 'reserved'
            ? await ruleRefusal(tx, lease, action, jobRules)
            : null;
        if (refusal) {
          return result(await refuseReservedSend(tx, action, refusal));
        }
        outbound = this.outbound(action.kind);
        const adapter = action.kind === 'tool' ? this.options.tool : outbound;
        if (!adapter)
          throw new AppError(409, 'job_runtime_unavailable', 'this job operation has no runtime');
        return result(await adapter.retry(tx, lease, action));
      }),
    );
    if (outcome.status !== 'pending') return outcome;
    if (outbound) return this.dispatch(outbound, lease, outcome.actionId);
    await this.options.wakeTools?.();
    return outcome;
  }

  validateEnding(lease: JobLease, ending: JobEnding) {
    return this.withAuthority(lease, () => this.options.engine.validateEnding(lease, ending));
  }
}

function nameForKey(object: CompiledObject, name: string) {
  return object.activeFields.find((field) => field.key === name)?.name ?? name;
}
