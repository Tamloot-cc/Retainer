import { setTimeout as delay } from 'node:timers/promises';
import type { CustomerAction, CustomerActionResult, CustomerBinding } from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import { ChangeCollector } from '../changes/collect.js';
import { inWorkspace, jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools, sameContract, toolContract } from '../extensions/tools.js';
import { prepareValues } from '../records/values.js';
import { insertRecord, lockRecord, writeFields } from '../records/write.js';
import { calendarOwnerConnection } from '../routines/calendar-owner.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { stableJson } from '../stable-json.js';
import {
  type ConversationRow,
  type CustomerConversations,
  conversationVersion,
  customerActor,
} from './conversation.js';
import { actionBindings, activeField, customerTool, definitionObject } from './definition.js';
import { resolveScope, type ScopedRecord } from './scope.js';
import type { CustomerAuthority } from './service.js';
import { findCustomerTimes, slotStillFree } from './slots.js';

type Args = Record<string, unknown>;
type StoredAction = {
  result: CustomerActionResult | null;
  job_id: string | null;
  name: string;
  input: Args;
  created_at: Date;
};
type Effect = ReturnType<typeof customerTool>['effect'];
type Execution =
  | { result: CustomerActionResult; touched?: string[] }
  | { jobId: string; touched: string[] };
type ActionContext = {
  tx: Tx;
  row: ConversationRow;
  schema: CompiledSchema;
  caller: Caller;
  authority: CustomerAuthority;
  key: string;
};

const refused = (reason: string): Execution => ({ result: { outcome: 'refused', reason } });

function callerValue(binding: Extract<CustomerBinding, { source: 'caller' }>, value: unknown) {
  switch (binding.type) {
    case 'string':
      return z.string().trim().min(1).max(1500).parse(value);
    case 'number':
      return z.number().parse(value);
    case 'integer':
      return z.number().int().parse(value);
    case 'boolean':
      return z.boolean().parse(value);
    case 'datetime':
      return z.iso.datetime({ offset: true }).parse(value);
    case 'date':
      return z.iso.date().parse(value);
    case 'phone':
      return z
        .string()
        .trim()
        .regex(/^\+[1-9]\d{7,14}$/)
        .parse(value);
  }
}

function filterOutputs(action: Extract<CustomerAction, { kind: 'tool' }>, output: unknown) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return {};
  return Object.fromEntries(
    action.outputs.flatMap((key) =>
      Object.hasOwn(output, key) ? [[key, (output as Args)[key]]] : [],
    ),
  );
}

function requireHandle(scope: ScopedRecord[], handle: unknown, object?: string) {
  const record = scope.find(
    (entry) => entry.handle === handle && (!object || entry.object === object),
  );
  if (!record)
    throw new AppError(422, 'unknown_handle', 'Choose a record handle from this conversation');
  return record;
}

async function scopedData(tx: Tx, records: string[]) {
  const rows = await tx<{ id: string; data: Args; object_type_id: string }[]>`
    select id, data, object_type_id from records where id = any(${records}::uuid[]) and deleted_at is null
    order by id for share`;
  return new Map(rows.map((row) => [row.id, row]));
}

async function resolveInputs(
  context: ActionContext,
  action: CustomerAction,
  input: Args,
  scope: ScopedRecord[],
) {
  const { tx, row, schema, caller } = context;
  const bound = Object.entries(actionBindings(action));
  const referenced = bound.flatMap(([, binding]) =>
    binding.source === 'record' ? [requireHandle(scope, input[binding.argument])] : [],
  );
  const records = await scopedData(
    tx,
    referenced.map(({ id }) => id),
  );
  const slotsChecked = new Set<string>();
  const values: Args = Object.create(null);
  for (const [key, binding] of bound) {
    if (binding.source === 'fixed') {
      values[key] = binding.value;
      continue;
    }
    const value = input[binding.argument];
    switch (binding.source) {
      case 'record': {
        const scoped = requireHandle(scope, value);
        const record = records.get(scoped.id);
        const info = binding.field && activeField(schema, binding.field);
        if (!record || (binding.field && (!info || info.object.id !== record.object_type_id)))
          throw new AppError(
            422,
            'unknown_handle',
            'The record is no longer available for this binding',
          );
        values[key] = info ? (record.data[info.field.key] ?? null) : record.id;
        break;
      }
      case 'slot': {
        const id = typeof value === 'string' ? value : '';
        const slot = Object.hasOwn(row.slots, id) ? row.slots[id] : undefined;
        if (
          !slot ||
          ('accountOwner' in action &&
            action.accountOwner &&
            action.accountOwner !== slot.accountOwner)
        )
          throw new AppError(422, 'unknown_slot', 'Choose a slot offered in this conversation');
        if (!slotsChecked.has(id) && !(await slotStillFree(tx, schema, caller, slot)))
          throw new AppError(
            422,
            'slot_unavailable',
            'The time is unavailable. Offer another time.',
          );
        slotsChecked.add(id);
        values[key] = slot[binding.part];
        break;
      }
      case 'caller':
        values[key] = callerValue(binding, value);
        break;
    }
  }
  return { values, referenced: [...new Set(referenced.map(({ id }) => id))] };
}

export class CustomerActions {
  private readonly queue: ExtensionQueue;

  constructor(
    private readonly conversations: CustomerConversations,
    private readonly wake?: () => Promise<void>,
    private readonly voiceWaitMs = 19_000,
  ) {
    const { sql, options } = conversations.agents;
    this.queue = new ExtensionQueue(sql, options.catalog);
  }

  async run(
    id: string,
    token: string,
    name: string,
    key: string,
    input: Args,
  ): Promise<CustomerActionResult> {
    const attempt = await this.conversations.withToken(id, token, async (tx, row) => {
      const [prior] = await tx<
        StoredAction[]
      >`select result, job_id, name, input, created_at from customer_action_calls
        where conversation_id = ${id} and key = ${key}`;
      const { definition, contracts } = await conversationVersion(tx, row);
      const action = definition.actions.find(
        (entry) => entry.name === name && entry.channels.some((channel) => channel === row.channel),
      );
      if (prior) {
        if (prior.name !== name || stableJson(prior.input) !== stableJson(input))
          throw new AppError(
            409,
            'customer_action_key_conflict',
            'This action key has a different input',
          );
        return { ...prior, workspace: row.workspace_id, action, channel: row.channel };
      }
      if (!action || action.kind === 'end')
        return {
          result: {
            outcome: 'refused',
            reason: 'This action is unavailable',
          } satisfies CustomerActionResult,
        };
      const schema = await getSchema(tx, row.workspace_id);
      const actor = customerActor(row, definition.name);
      const caller: Caller = { workspaceId: row.workspace_id, actor, scopes: ['write'] };
      const scope =
        row.scope ??
        (await resolveScope(tx, row.workspace_id, schema, definition, row.caller_number));
      if (!row.scope)
        await tx`update customer_conversations set scope = ${tx.json(jsonValue(scope))} where id = ${id}`;
      const authority =
        row.preview_by && action.kind === 'tool'
          ? {
              ...contracts,
              tools: (await this.conversations.agents.checkInTransaction(tx, caller, definition))
                .contracts,
            }
          : contracts;
      const tool = customerTool(action, authority.tools);
      const expected = tool.parameters.required;
      let execution: Execution;
      if (
        expected.length !== Object.keys(input).length ||
        expected.some((name) => !Object.hasOwn(input, name))
      ) {
        execution = refused('Supply the declared action arguments');
      } else {
        const limits = this.conversations.agents.options.limits;
        const [used] = await tx<{ writes: number; creates: number }[]>`select
          count(*) filter (where effect in ('write','send'))::int as writes,
          count(*) filter (where effect = 'create')::int as creates
          from customer_action_calls where conversation_id = ${id}
          and (result is null or result->>'outcome' <> 'refused')`;
        if (
          (tool.effect === 'write' || tool.effect === 'send') &&
          ((used?.writes ?? 0) + (used?.creates ?? 0) >= (limits?.writes ?? 10) ||
            (action.kind === 'create' && (used?.creates ?? 0) >= (limits?.creates ?? 3)))
        ) {
          execution = refused('The conversation has reached its write limit');
        } else {
          // A rejected field value or stale relation rolls back just this action.
          const changes =
            !row.preview_by && (action.kind === 'create' || action.kind === 'update')
              ? await ChangeCollector.forCaller(tx, caller, schema)
              : undefined;
          try {
            execution = await tx.savepoint((savepoint) =>
              this.execute(
                { tx: savepoint as unknown as Tx, row, schema, caller, authority, key },
                action,
                input,
                scope,
                changes,
              ),
            );
          } catch (error) {
            if (
              !(error instanceof z.ZodError) &&
              !(error instanceof AppError && error.status < 500)
            )
              throw error;
            execution = refused(
              error instanceof AppError &&
                ['unknown_handle', 'unknown_slot', 'slot_unavailable'].includes(error.code)
                ? error.message
                : 'The action could not be performed with these arguments',
            );
          }
        }
      }
      const result = 'result' in execution ? execution.result : null;
      const job = 'jobId' in execution ? execution.jobId : null;
      const effect: Effect | 'create' = action.kind === 'create' ? 'create' : tool.effect;
      const [call] = await tx<{ created_at: Date }[]>`insert into customer_action_calls
        (workspace_id,conversation_id,key,name,input,effect,result,job_id,touched_records)
        values (${row.workspace_id},${id},${key},${name},${tx.json(jsonValue(input))},${effect},
          ${result ? tx.json(jsonValue(result)) : null}, ${job}, ${tx.json(execution.touched ?? [])}) returning created_at`;
      if (!call) throw new Error('Customer action insertion returned no timestamp');
      return {
        result,
        job_id: job,
        action,
        workspace: row.workspace_id,
        channel: row.channel,
        created_at: call.created_at,
      };
    });
    if (attempt.result) return attempt.result;
    if (!attempt.job_id || attempt.action?.kind !== 'tool')
      return { outcome: 'unknown' } satisfies CustomerActionResult;
    void this.wake?.().catch(() => undefined);
    return this.poll(
      attempt.workspace,
      id,
      key,
      attempt.job_id,
      attempt.action,
      attempt.created_at.getTime() + (attempt.channel === 'voice' ? this.voiceWaitMs : 120_000),
    );
  }

  private async execute(
    context: ActionContext,
    action: CustomerAction,
    input: Args,
    scope: ScopedRecord[],
    changes: ChangeCollector | undefined,
  ): Promise<Execution> {
    const { tx, row, schema, caller } = context;
    if (action.kind === 'end') return refused('This action runs in the voice runtime');
    const object = 'object' in action ? definitionObject(schema, action.object) : undefined;
    if ('object' in action && (!object || !schema.entityTypeIds.includes(object.id)))
      return refused('This object is unavailable');
    if (action.kind === 'read') {
      const record = requireHandle(scope, input.record, object?.id);
      const data = (await scopedData(tx, [record.id])).get(record.id)?.data;
      if (!data) return refused('This record is no longer available');
      const output = Object.fromEntries(
        action.fields.flatMap((fieldId) => {
          const field = activeField(schema, fieldId)?.field;
          return field && field.type !== 'relation' && field.type !== 'files'
            ? [[field.name, data[field.key] ?? null]]
            : [];
        }),
      );
      return { result: { outcome: 'done', output }, touched: [record.id] };
    }
    if (action.kind === 'find_times') {
      const owner = context.authority.owners[action.name];
      if (
        !row.preview_by &&
        (!owner ||
          !(await calendarOwnerConnection(
            tx,
            row.workspace_id,
            owner.installationId,
            owner.id,
            owner.sourceAccountId,
          )))
      ) {
        await this.pause(context, 'account_owner_unavailable');
        return refused('The calendar connection is unavailable');
      }
      if (row.preview_by && row.tester_person_id !== action.accountOwner)
        return refused('Preview availability on your own calendar');
      const slots = await findCustomerTimes(tx, schema, caller, action);
      if (!slots) return refused('Calendar coverage is unavailable');
      await tx`update customer_conversations set slots = slots || ${tx.json(jsonValue(slots))}::jsonb where id = ${row.id}`;
      return {
        result: {
          outcome: 'done',
          output: {
            slots: Object.entries(slots).map(([id, { start, end }]) => ({ id, start, end })),
          },
        },
      };
    }
    if (action.kind === 'update') {
      // Lock the write target before reading bindings that may refer to it.
      const target = requireHandle(scope, input.record, object?.id);
      if (!row.preview_by) {
        const locked = await lockRecord(tx, row.workspace_id, target.id);
        if (locked.id !== target.id) return refused('This record is no longer available');
      } else if (!(await scopedData(tx, [target.id])).has(target.id))
        return refused('This record is no longer available');
    }
    const { values, referenced } = await resolveInputs(context, action, input, scope);
    if (action.kind === 'tool') return this.callTool(context, action, values, referenced);
    if (!object) return refused('This object is unavailable');
    const fieldValues = Object.fromEntries(
      Object.entries(values).map(([id, value]) => {
        const info = activeField(schema, id);
        if (!info || info.object.id !== object.id || info.field.type === 'files')
          throw new AppError(422, 'field_unavailable', 'This field is unavailable');
        const binding = action.values[id];
        const converted =
          binding?.source === 'caller' && binding.type === 'phone' && info.field.type === 'phones'
            ? { primary: { number: value }, additional: [] }
            : info.field.type === 'relation' &&
                info.field.settings.relationCardinality === 'many_to_many'
              ? [value]
              : value;
        return [info.field.name, converted];
      }),
    );
    const writes = prepareValues(object, fieldValues, action.kind);
    if (row.preview_by) return { result: { outcome: 'done', example: true } };
    const write = {
      workspaceId: row.workspace_id,
      schema,
      actor: caller.actor,
      changes,
      confidenceThreshold: 0.5,
    };
    const record =
      action.kind === 'create'
        ? await insertRecord(tx, write, object)
        : await lockRecord(tx, row.workspace_id, requireHandle(scope, input.record, object?.id).id);
    if (record.object_type_id !== object.id) return refused('This record is unavailable');
    const result = await writeFields(tx, write, object, record, writes);
    const statuses = Object.values(result);
    return {
      result: { outcome: statuses.includes('pending_review') ? 'pending_review' : 'done' },
      touched: [...new Set([record.id, ...referenced])],
    };
  }

  private async pause({ tx, row }: ActionContext, reason: string) {
    await tx`update customer_agents set pause_reason = ${reason}, updated_at = now()
      where id = ${row.agent_id} and active_version_id = ${row.version_id} and pause_reason is null`;
  }

  private async callTool(
    context: ActionContext,
    action: Extract<CustomerAction, { kind: 'tool' }>,
    input: Args,
    referenced: string[],
  ): Promise<Execution> {
    const { tx, row, authority, key } = context;
    if (row.preview_by)
      return {
        result: { outcome: 'done', output: filterOutputs(action, action.example), example: true },
      };
    const tools = await installedTools(tx, this.conversations.agents.options.catalog);
    const tool = tools.find(({ name }) => name === action.tool);
    if (!tool || !sameContract(authority.tools[action.name], toolContract(tool))) {
      await this.pause(context, 'tool_changed');
      return refused('This tool has changed');
    }
    const member = authority.owners[action.name];
    const connection = member
      ? await calendarOwnerConnection(
          tx,
          row.workspace_id,
          member.installationId,
          member.id,
          member.sourceAccountId,
        )
      : undefined;
    if (member && !connection) {
      await this.pause(context, 'account_owner_unavailable');
      return refused('The member connection is unavailable');
    }
    if ((!member && tool.status !== 'ready') || (tool.connection === 'member' && !connection))
      return refused('This tool is unavailable');
    const jobId = await this.queue.enqueueTool(tx, row.workspace_id, {
      installationId: tool.installationId,
      connectionId: connection?.id ?? null,
      functionId: tool.functionId,
      input,
      dedupeKey: `customer:${row.id}:${key}`,
      cause: row.agent_id ? [row.agent_id] : [],
      depth: 0,
      expiresAt: new Date(Date.now() + 120_000),
      callerUserId: member?.id ?? null,
    });
    return { jobId, touched: referenced };
  }

  private async poll(
    workspace: string,
    id: string,
    key: string,
    jobId: string,
    action: Extract<CustomerAction, { kind: 'tool' }>,
    until: number,
  ): Promise<CustomerActionResult> {
    for (;;) {
      const state = await inWorkspace(this.conversations.agents.sql, workspace, async (tx) => {
        const [call] = await tx<{ result: CustomerActionResult | null }[]>`select result
          from customer_action_calls where conversation_id = ${id} and key = ${key} for update`;
        if (!call) return { outcome: 'unknown' } satisfies CustomerActionResult;
        if (call.result) return call.result;
        const [job] = await tx<
          { status: string; output: unknown }[]
        >`select status,output from extension_jobs where id = ${jobId}`;
        if (
          Date.now() < until &&
          (job?.status === 'queued' || job?.status === 'running' || job?.status === 'waiting')
        )
          return null;
        const result: CustomerActionResult =
          job?.status === 'succeeded'
            ? { outcome: 'done', output: filterOutputs(action, job.output) }
            : { outcome: 'unknown' };
        await tx`update customer_action_calls set result = ${tx.json(jsonValue(result))}
          where conversation_id = ${id} and key = ${key}`;
        return result;
      });
      if (state) return state;
      await delay(Math.max(0, Math.min(until - Date.now(), 250)));
    }
  }
}
