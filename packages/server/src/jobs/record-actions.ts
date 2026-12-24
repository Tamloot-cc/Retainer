import { type JobEffectRequest, jobIntentKey } from '@retainer/shared';
import { z } from 'zod';
import { bookingFits } from '../calendars/booking.js';
import type { Caller } from '../caller.js';
import { isAssignment } from '../db/agent-work.js';
import type { Sql } from '../db/client.js';
import { AppError } from '../errors.js';
import { reserveJobAction, resolveJobAction, submitJobAction } from '../job-runtime/actions.js';
import {
  beyondFamily,
  checkFamilyWrite,
  fenceRefusal,
  lockFamilyWriteScope,
  restrictFamily,
} from '../job-runtime/family-fence.js';
import type { JobAction, JobActionRequest, JobLease } from '../job-runtime/types.js';
import { lockSource } from '../memory/events.js';
import { planRemember, rememberFact, rememberInputSchema } from '../memory/facts.js';
import { requireObject, withWrite } from '../records/service.js';
import { prepareValues } from '../records/values.js';
import { insertRecord, lockRecord, writeFields } from '../records/write.js';
import type { CompiledObject } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import type { JobActionGuard } from './action-broker.js';

const recordAction = z.strictObject({
  object: z.string().min(1),
  id: z.uuid().optional(),
  values: z.record(z.string(), z.json()),
  source: z.uuid().optional(),
});

const rememberAction = rememberInputSchema
  .pick({ text: true, source: true })
  .extend({ object: z.string().min(1), id: z.uuid() });

class RecordedAction extends Error {
  constructor(readonly action: JobAction) {
    super('job already recorded this action');
  }
}

/** Whether a write can change when a record takes someone's time, or whose. */
function touchesTime(
  object: CompiledObject,
  writes: ReadonlyMap<FieldState, unknown>,
  creates: boolean,
) {
  const calendar = object.state.calendar;
  if (!calendar?.blocks) return false;
  if (creates) return true;
  const ids = new Set<string | undefined>([
    calendar.start,
    calendar.end,
    calendar.duration?.field,
    calendar.hide?.field,
    calendar.entry,
    'field' in calendar.blocks ? calendar.blocks.field : undefined,
  ]);
  return [...writes.keys()].some((field) => ids.has(field.universalId));
}

/** Shared record writer for sandbox and agent effects. */
export function jobRecordActions(sql: Sql) {
  return async (
    lease: JobLease,
    request: JobEffectRequest,
    guard?: JobActionGuard,
  ): Promise<JobAction> => {
    const operation = request.operation;
    if (operation === 'records.remember') return remember(sql, lease, request, guard);
    if (operation !== 'records.patch' && operation !== 'records.upsert')
      throw new AppError(422, 'invalid_operation', 'unknown record write operation');
    const input = recordAction.parse(request.input);
    if (operation === 'records.patch' && !input.id)
      throw new AppError(422, 'invalid_request', 'a patch needs a record ID');
    const caller: Caller = {
      workspaceId: lease.workspaceId,
      actor: { type: 'agent', id: lease.jobId },
      scopes: ['write'],
    };
    try {
      return await withWrite(
        sql,
        caller,
        async (tx, context) => {
          const object = requireObject(context.schema, input.object);
          const action: JobActionRequest = {
            intent: request.intent,
            operation: { kind: 'record_write', operation, objectTypeId: object.id },
            input,
          };
          const key = jobIntentKey(lease.runId, request.intent);
          const [existing] = await tx<{ id: string }[]>`
          select id from job_actions where workspace_id=${lease.workspaceId}
            and job_id=${lease.jobId} and intent_key=${key}`;
          if (existing) {
            // Reuse an admitted intent even if its target now points at a merged or deleted record.
            const reserved = await reserveJobAction(tx, lease, action);
            await guard?.(tx);
            return reserved;
          }

          const values = Object.fromEntries(
            Object.entries(input.values).map(([key, value]) => {
              const field = object.activeFields.find((candidate) => candidate.key === key);
              if (!field)
                throw new AppError(
                  422,
                  'unknown_field',
                  `unknown field key "${key}" on ${object.name}`,
                );
              return [field.name, value];
            }),
          );

          if (!input.id && object.isEvent)
            throw new AppError(
              422,
              'use_log_event',
              'create events through an approved event tool',
            );
          const writes = prepareValues(object, values, input.id ? 'update' : 'create');
          const scope = await lockFamilyWriteScope(tx, lease, input.id, input.source);
          let createdId: string | undefined;
          if (scope) {
            checkFamilyWrite(scope, context.schema, object.id, input.id, writes);
            if (input.id) {
              // Replacing a relation cannot remove an edge to an out-of-family record.
              const relations = [...writes.keys()].flatMap((field) =>
                field.type === 'relation' && field.id ? [field.id] : [],
              );
              const [hidden] =
                await tx`select 1 from record_links where source_record_id=${input.id}
                and field_id=any(${relations}::uuid[]) and not(target_record_id=any(${scope.records}::uuid[])) limit 1`;
              if (hidden)
                throw fenceRefusal('record relations outside the family cannot be changed');
            } else {
              const [row] = await tx<{ id: string }[]>`select uuidv7() as id`;
              if (!row) throw new Error('could not allocate record ID');
              createdId = row.id;
              scope.records.push(createdId);
            }
            await restrictFamily(tx, scope);
          }
          const cited = input.source ? await lockSource(tx, context, input.source) : undefined;
          const record = input.id
            ? await lockRecord(tx, lease.workspaceId, input.id)
            : await insertRecord(tx, context, object, createdId);
          if (record.object_type_id !== object.id)
            throw new AppError(
              422,
              'wrong_object',
              'the record belongs to a different object type',
            );
          const fields = await writeFields(
            tx,
            context,
            object,
            record,
            writes,
            cited ? { sourceRecordId: cited.id, observedAt: cited.occurredAt } : {},
          );

          const reserved = await reserveJobAction(tx, lease, action);
          await guard?.(tx);
          const admitted = await submitJobAction(tx, lease, reserved.id);
          if (!admitted.dispatchGranted || !admitted.dispatch_nonce)
            throw new RecordedAction(admitted);
          // An assignment books under the same rule as its agent's calls and chats. Only an
          // admitted write gets an answer, which says something about other people's time.
          if (
            touchesTime(object, writes, !input.id) &&
            (await isAssignment(tx, lease.workspaceId, lease.jobId)) &&
            !(await beyondFamily(tx, scope, () =>
              bookingFits(tx, context.schema, caller, record.id),
            ))
          )
            throw new AppError(
              422,
              'slot_unavailable',
              'That time is taken, or cannot be confirmed as free. Read the calendar again and offer another time.',
            );
          const keyed = Object.fromEntries(
            Object.entries(fields).map(([name, status]) => [
              object.fieldsByName.get(name)?.key ?? name,
              status,
            ]),
          );
          return resolveJobAction(tx, lease.workspaceId, admitted.id, admitted.dispatch_nonce, {
            status: 'done',
            result: { id: record.id, fields: keyed },
          });
        },
        { asPerson: false, jobLease: lease },
      );
    } catch (error) {
      if (!(error instanceof RecordedAction)) throw error;
      return error.action;
    }
  };
}

/**
 * A fact on a record, as the `remember` tool writes it, with the job's agent
 * as the actor (jobs-upgrade §9.3). Granted by `records.remember` on the
 * record's object.
 */
async function remember(
  sql: Sql,
  lease: JobLease,
  request: JobEffectRequest,
  guard?: JobActionGuard,
): Promise<JobAction> {
  const input = rememberAction.parse(request.input);
  const caller: Caller = {
    workspaceId: lease.workspaceId,
    actor: { type: 'agent', id: lease.jobId },
    scopes: ['write'],
  };
  try {
    return await withWrite(
      sql,
      caller,
      async (tx, context) => {
        const object = requireObject(context.schema, input.object);
        if (object.isEvent)
          throw new AppError(422, 'wrong_object', 'remember a fact on a record, not an event');
        const action: JobActionRequest = {
          intent: request.intent,
          operation: {
            kind: 'record_write',
            operation: 'records.remember',
            objectTypeId: object.id,
          },
          input,
        };
        const key = jobIntentKey(lease.runId, request.intent);
        const [existing] = await tx<{ id: string }[]>`
          select id from job_actions where workspace_id=${lease.workspaceId}
            and job_id=${lease.jobId} and intent_key=${key}`;
        if (existing) {
          const reserved = await reserveJobAction(tx, lease, action);
          await guard?.(tx);
          return reserved;
        }
        const scope = await lockFamilyWriteScope(tx, lease, input.id, input.source);
        if (scope) await restrictFamily(tx, scope);
        const plan = await planRemember(tx, context, input.id, {
          text: input.text,
          ...(input.source ? { source: input.source } : {}),
        });
        if (plan.target.kind !== 'record')
          throw new AppError(422, 'wrong_object', 'remember a fact on a record');
        // The cited event, then the record, then the job: the order deletion takes.
        // rememberFact takes the same row locks again below.
        if (input.source) await lockSource(tx, context, input.source);
        const record = await lockRecord(tx, lease.workspaceId, plan.target.id);
        if (record.object_type_id !== object.id)
          throw new AppError(422, 'wrong_object', 'the record belongs to a different object type');
        const reserved = await reserveJobAction(tx, lease, action);
        await guard?.(tx);
        const admitted = await submitJobAction(tx, lease, reserved.id);
        if (!admitted.dispatchGranted || !admitted.dispatch_nonce)
          throw new RecordedAction(admitted);
        const { fact } = await rememberFact(tx, context, plan, {
          text: input.text,
          ...(input.source ? { source: input.source } : {}),
        });
        return resolveJobAction(tx, lease.workspaceId, admitted.id, admitted.dispatch_nonce, {
          status: 'done',
          result: { factId: fact.id },
        });
      },
      { asPerson: false, jobLease: lease },
    );
  } catch (error) {
    if (!(error instanceof RecordedAction)) throw error;
    return error.action;
  }
}
