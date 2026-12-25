import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type Actor,
  actionInChannel,
  type CustomerAction,
  type CustomerActionResult,
  type CustomerBinding,
  createPageLinkSchema,
  customerPhone,
  customerTimeMembers,
  isMemberSet,
  isSharedAction,
  memberHandle,
  memberHandleIndex,
  primaryCopyValue,
  type VoiceAgentDefinition,
} from '@retainer/shared';
import { z } from 'zod';
import { lockBookingMember } from '../calendars/booking.js';
import type { Caller } from '../caller.js';
import { ChangeCollector } from '../changes/collect.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools, sameContract, toolContract } from '../extensions/tools.js';
import { requestHash } from '../idempotency.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import { lockWorkspaceTemplates, workspaceTemplates } from '../job-runtime/whatsapp.js';
import { log } from '../log.js';
import { logWhatsAppEvent } from '../memory/whatsapp-event.js';
import { type AuthorizeRecords, issuePageLink, sharedPageLink } from '../pages/service.js';
import { memberIdsIn, memberReferences } from '../records/members.js';
import { prepareValues } from '../records/values.js';
import {
  insertRecord,
  type LockedRecord,
  lockRecord,
  relationTargets,
  writeFields,
} from '../records/write.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { stableJson } from '../stable-json.js';
import { lockPhoneIngress } from '../voice-agent-runtime/phone-lock.js';
import {
  confirmedContacts,
  dateRange,
  LIST_LIMIT,
  peopleTypes,
  personConversations,
  presentFields,
  templateValues,
  whatsappRefusal,
} from './capabilities.js';
import {
  type ConversationRow,
  type CustomerConversations,
  conversationVersion,
  customerActor,
} from './conversation.js';
import {
  actionBindings,
  activeField,
  customerTool,
  definitionObject,
  takesMessage,
} from './definition.js';
import { sameAction } from './power.js';
import { callableNumbers, currentScope, resolveScope, type ScopedRecord } from './scope.js';
import {
  type CustomerAuthority,
  CustomerSendRefused,
  customerOwnerConnection,
  hasUsableListedSchedule,
  loadCustomerVersion,
  usableTimeMembers,
} from './service.js';
import { findCustomerTimes, slotStillFree, timePreference } from './slots.js';
import { localTime, workspaceZone } from './times.js';
import {
  renderWhatsAppTemplate,
  twilioTemplates,
  type WhatsAppProvider,
} from './whatsapp-provider.js';

type Args = Record<string, unknown>;
type StoredAction = {
  result: CustomerActionResult | null;
  job_id: string | null;
  name: string;
  input: Args;
  created_at: Date;
};
type Effect = ReturnType<typeof customerTool>['effect'];
type TemplateApproval = { sid: string; contentHash: string } | null;
type TemplateDispatch = {
  reservation: string;
  request: Parameters<WhatsAppProvider['send']>[0];
  /** What to put on the timeline once the provider accepts it, and whose send it is. */
  timeline?: { event: Omit<Parameters<typeof logWhatsAppEvent>[3], 'at'>; actor: Actor };
};
type Execution =
  | {
      result: CustomerActionResult;
      touched?: string[];
      dispatch?: TemplateDispatch;
      /** A page link's address, which is never stored. */
      url?: string;
    }
  | { jobId: string; touched: string[] }
  | { lookup: string };
type ActionContext = {
  tx: Tx;
  row: ConversationRow;
  schema: CompiledSchema;
  caller: Caller;
  authority: CustomerAuthority;
  definition: VoiceAgentDefinition;
  key: string;
};

/** A refusal whose message tells the agent what to fix or ask for. */
class RefusedInput extends AppError {}

const confirmationOf = (booking: string, template: string) => requestHash({ booking, template });

const refused = (reason: string, code?: CustomerActionResult['code']): Execution => ({
  result: { outcome: 'refused', ...(code && { code }), reason },
});

export function callerValue(
  binding: Extract<CustomerBinding, { source: 'caller' }>,
  value: unknown,
) {
  switch (binding.type) {
    case 'string':
    case 'full_name': // The record value validator splits the name into first and last.
      return z.string().trim().min(1).max(1500).parse(value);
    case 'number':
      return z.number().parse(value);
    case 'integer':
      return z.number().int().parse(value);
    case 'boolean':
      return z.boolean().parse(value);
    case 'datetime':
      if (!z.iso.datetime({ offset: true }).safeParse(value).success)
        throw new RefusedInput(
          422,
          'invalid_date',
          'Give the date and time in ISO 8601 with Z or a UTC offset, such as 2026-12-13T09:30:00+02:00',
        );
      return value;
    case 'date':
      if (!z.iso.date().safeParse(value).success)
        throw new RefusedInput(422, 'invalid_date', 'Give a real date as YYYY-MM-DD');
      return value;
    case 'phone': {
      const phone = typeof value === 'string' ? value.trim() : '';
      if (!customerPhone.test(phone))
        throw new RefusedInput(
          422,
          'invalid_phone',
          'Give the phone number with + and the country code',
        );
      return phone;
    }
  }
}

/** A tool takes one address or number as text, so it gets the record's primary one. */
export function toolValue(field: FieldState, value: unknown) {
  if (field.type !== 'emails' && field.type !== 'phones') return value;
  const primary = primaryCopyValue(field.type, value);
  if (!primary)
    throw new RefusedInput(
      422,
      'no_address',
      field.type === 'emails'
        ? 'No email address is on file for this record. Ask for one or offer to take a message'
        : 'No phone number is on file for this record. Ask for one or offer to take a message',
    );
  return primary;
}

/** A bound value in the shape its field holds. */
export function storedValue(
  field: FieldState,
  binding: CustomerBinding | undefined,
  value: unknown,
) {
  if (binding?.source === 'caller' && binding.type === 'phone' && field.type === 'phones')
    return { primary: { number: value }, additional: [] };
  if (field.type === 'relation' && field.settings.relationCardinality === 'many_to_many')
    return [value];
  // A record's one member, or none, for a field that holds several.
  return isMemberSet(field) && !Array.isArray(value) ? memberIdsIn(value) : value;
}

function filterOutputs(action: Extract<CustomerAction, { kind: 'tool' }>, output: unknown) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return {};
  return Object.fromEntries(
    action.outputs.flatMap((key) =>
      Object.hasOwn(output, key) ? [[key, (output as Args)[key]]] : [],
    ),
  );
}

/** Whether a value names anyone: a set may be empty, and a single member may be missing. */
const namesNobody = (value: unknown) => memberIdsIn(value).length === 0;

/**
 * The listed members a customer chose, by handle. Only the version's own list
 * is accepted. One who has left since is refused by name, with who is left.
 */
export async function chosenMembers(
  tx: Tx,
  binding: Extract<CustomerBinding, { source: 'member' }>,
  value: unknown,
  several: boolean,
) {
  const handles = several && Array.isArray(value) ? value : [value];
  const chosen = handles.map((handle) => memberHandleIndex(binding.members, handle));
  const ids = binding.members.map((id) => id.toLowerCase());
  const names = await memberReferences(tx, ids);
  const offer = () => {
    const left = ids.flatMap((id, index) =>
      names[id]?.status === 'active' ? [`${memberHandle(index)} (${names[id].name})`] : [],
    );
    return left.length
      ? `Offer ${left.join(' or ')}, or take a message`
      : 'Offer to take a message';
  };
  if (!handles.length || chosen.includes(-1))
    throw new RefusedInput(422, 'unknown_member', `Choose from the listed people only. ${offer()}`);
  for (const index of chosen) {
    const member = names[ids[index] ?? ''];
    if (member?.status !== 'active')
      throw new RefusedInput(
        422,
        'member_unavailable',
        `${member?.name ?? 'That person'} is no longer available. ${offer()}`,
      );
  }
  const members = [...new Set(chosen.map((index) => ids[index] as string))].sort();
  return several ? members : members[0];
}

/**
 * A fixed member, or the one a record holds, who can no longer be assigned.
 * `held` is what the updated record has now, which it may keep.
 */
export async function requireAssignable(tx: Tx, label: string, value: unknown, held: unknown) {
  const kept = memberIdsIn(held);
  const members = await memberReferences(
    tx,
    memberIdsIn(value)
      .map((id) => id.toLowerCase())
      .filter((id) => !kept.includes(id)),
  );
  for (const { name, status } of Object.values(members))
    if (status !== 'active')
      throw new RefusedInput(
        422,
        'member_unavailable',
        `${label}: ${name} is no longer available. Offer to take a message`,
      );
}

function requireHandle(scope: ScopedRecord[], handle: unknown, object?: string) {
  const record = scope.find(
    (entry) => entry.handle === handle && (!object || entry.object === object),
  );
  if (!record)
    throw new RefusedInput(422, 'unknown_handle', 'Choose a record handle from this conversation');
  return record;
}

async function scopedData(tx: Tx, records: ScopedRecord[]) {
  const ids = records.filter(({ example }) => !example).map(({ id }) => id);
  const rows = ids.length
    ? await tx<{ id: string; data: Args; object_type_id: string }[]>`
        select id, data, object_type_id from records where id = any(${ids}::uuid[]) and deleted_at is null
        order by id for share`
    : [];
  const data = new Map(rows.map((row) => [row.id, row]));
  // A merge needs an exclusive record lock. Check after taking the shared
  // locks so a merge that finished while this action waited is visible.
  const merged = await mergedIntoCreatedRecords(
    tx,
    records.flatMap(({ id, created }) => (created && data.has(id) ? [id] : [])),
  );
  for (const id of merged) data.delete(id);
  for (const { id, example, object } of records) {
    if (example) data.set(id, { id, data: example, object_type_id: object });
  }
  return data;
}

async function mergedIntoCreatedRecords(tx: Tx, ids: string[]) {
  if (!ids.length) return [];
  const rows = await tx<{ merged_into_id: string }[]>`
    select distinct merged_into_id from records where merged_into_id = any(${ids}::uuid[])`;
  return rows.map(({ merged_into_id }) => merged_into_id);
}

async function resolveInputs(
  context: ActionContext,
  action: CustomerAction,
  input: Args,
  scope: ScopedRecord[],
  target?: string,
) {
  const { tx, row, schema, caller, authority } = context;
  const bound = Object.entries(actionBindings(action));
  const referenced = bound.flatMap(([, binding]) =>
    binding.source === 'record' ? [requireHandle(scope, input[binding.argument])] : [],
  );
  const records = await scopedData(tx, referenced);
  const slotsChecked = new Set<string>();
  const slotIds = [
    ...new Set(
      bound.flatMap(([, binding]) =>
        binding.source === 'slot' ? [String(input[binding.argument])] : [],
      ),
    ),
  ];
  if (action.kind === 'create' || action.kind === 'update') {
    // Record locks precede these transaction locks; every competing booking checks after acquiring them.
    const members = [...new Set(slotIds.flatMap((id) => row.slots[id]?.accountOwner ?? []))].sort();
    for (const member of members) await lockBookingMember(tx, row.workspace_id, member);
  }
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
          throw new RefusedInput(
            422,
            'unknown_handle',
            'The record is no longer available for this binding',
          );
        const stored = info ? (record.data[info.field.key] ?? null) : record.id;
        values[key] = info && action.kind === 'tool' ? toolValue(info.field, stored) : stored;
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
          throw new RefusedInput(422, 'unknown_slot', 'Choose a slot offered in this conversation');
        const ignore = action.kind === 'tool' ? (slot.records ?? []) : target ? [target] : [];
        // Every entry for one member pins the same connection and consent.
        const owner = Object.values(authority.owners).find((o) => o.id === slot.accountOwner);
        if (
          !slotsChecked.has(id) &&
          ((slot.calendar !== false &&
            (row.preview_by
              ? row.tester_person_id !== slot.accountOwner
              : !(await customerOwnerConnection(tx, row.workspace_id, owner)))) ||
            (await memberReferences(tx, [slot.accountOwner]))[slot.accountOwner]?.status !==
              'active' ||
            !(await slotStillFree(tx, schema, caller, slot, ignore)))
        )
          throw new RefusedInput(
            422,
            'slot_unavailable',
            'The time is unavailable. Offer another time.',
          );
        slotsChecked.add(id);
        values[key] = binding.part === 'member' ? slot.accountOwner : slot[binding.part];
        break;
      }
      case 'member': {
        const field = activeField(schema, key)?.field;
        values[key] = await chosenMembers(tx, binding, value, !!field && isMemberSet(field));
        break;
      }
      case 'caller':
        values[key] = callerValue(binding, value);
        break;
    }
  }
  return { values, slotIds, referenced: [...new Set(referenced.map(({ id }) => id))] };
}

/** Actions whose stored result shows something, rather than saying what was done. */
const REVEALS = new Set<CustomerAction['kind']>([
  'read',
  'list',
  'conversations',
  'find_times',
  'page_link',
]);

const noLongerHas = 'The agent no longer has this action. Go on without it';

/**
 * Whether the agent is running and its live version still has this capability
 * here, unchanged. Read without a lock: an action already under way when the
 * agent is paused counts as done before it.
 */
async function stillHas(tx: Tx, row: ConversationRow, action: CustomerAction) {
  const [live] = await tx<
    { version_id: string | null }[]
  >`select active_version_id as version_id from voice_agents
    where workspace_id=${row.workspace_id} and id=${row.agent_id} and pause_reason is null`;
  if (!live?.version_id) return false;
  if (live.version_id === row.version_id) return true;
  const { definition } = await loadCustomerVersion(tx, live.version_id);
  const now = definition.actions.find(({ name }) => name === action.name);
  return !!now && actionInChannel(now, row.channel) && sameAction(action, now);
}

export class CustomerActions {
  private readonly queue: ExtensionQueue;
  private readonly templateSender: WhatsAppProvider | undefined;

  constructor(
    private readonly conversations: CustomerConversations,
    private readonly wake?: () => Promise<void>,
    private readonly voiceWaitMs = 19_000,
  ) {
    const { sql, options } = conversations.agents;
    this.queue = new ExtensionQueue(sql, options.catalog);
    this.templateSender =
      options.templateSender ??
      (options.twilio && twilioTemplates(options.twilio.accountSid, options.twilio.authToken));
  }

  async run(
    id: string,
    token: string,
    name: string,
    key: string,
    input: Args,
  ): Promise<CustomerActionResult> {
    const perform = (approval?: TemplateApproval) =>
      this.conversations.withToken(
        id,
        token,
        async (tx, row) => {
          const [prior] = await tx<
            StoredAction[]
          >`select result, job_id, name, input, created_at from customer_action_calls
        where conversation_id = ${id} and key = ${key}`;
          const { definition, contracts } = await conversationVersion(tx, row);
          const action = definition.actions.find(
            (entry) => entry.name === name && actionInChannel(entry, row.channel),
          );
          const schema = await getSchema(tx, row.workspace_id);
          const actor = customerActor(row, definition.name);
          const caller: Caller = { workspaceId: row.workspace_id, actor, scopes: ['write'] };
          // A handle names a record. Whether it is still this person's is read each time.
          const reach = (known: ScopedRecord[], add?: string) =>
            row.preview_by
              ? known
              : currentScope(
                  tx,
                  row.workspace_id,
                  schema,
                  definition,
                  known,
                  { called: row.called_record_id, job: row.job_id },
                  add,
                );
          const address = async (result: CustomerActionResult | null) => {
            const link =
              action?.kind === 'page_link' && result && 'output' in result && result.output?.link;
            if (action?.kind !== 'page_link' || typeof link !== 'string') return undefined;
            const scope = await reach(row.scope ?? []);
            return (await this.pageLink({ tx, caller, schema }, action, scope, { link })).url;
          };
          // A shared capability ends at once for calls already open (shared-agent-capabilities §4).
          const lost =
            !!action &&
            !row.preview_by &&
            isSharedAction(action) &&
            !(await stillHas(tx, row, action));
          const ended: CustomerActionResult = {
            outcome: 'refused',
            reason: noLongerHas,
          };
          if (prior) {
            if (prior.name !== name || stableJson(prior.input) !== stableJson(input))
              throw new AppError(
                409,
                'customer_action_key_conflict',
                'This action key has a different input',
              );
            // What was done stays done. What was read, or a link's address, is not given again.
            if (lost && REVEALS.has(action.kind)) return { result: ended };
            return {
              ...prior,
              url: await address(prior.result),
              workspace: row.workspace_id,
              action,
              channel: row.channel,
            };
          }
          // A mailbox answered, or the job was stopped. The line may take a moment to close.
          if (row.hangup_reason)
            return {
              result: {
                outcome: 'refused',
                reason: 'The call is ending',
              } satisfies CustomerActionResult,
            };
          if (!action || action.kind === 'end')
            return {
              result: {
                outcome: 'refused',
                reason: 'This action is unavailable',
              } satisfies CustomerActionResult,
            };
          if (lost) return { result: ended };
          const resolved =
            row.scope ??
            (await resolveScope(tx, row.workspace_id, schema, definition, row.caller_number));
          // A time search names no record, so it needs no fresh look at what is in reach.
          const scope =
            action.kind === 'find_times'
              ? resolved
              : await reach(
                  resolved,
                  action.kind === 'list' ? definitionObject(schema, action.object)?.id : undefined,
                );
          // Records that left stay in the stored scope, so no handle is ever used twice.
          const joined = scope.filter(({ id }) => !resolved.some((entry) => entry.id === id));
          const known = [...resolved, ...joined];
          if (!row.scope || joined.length)
            await tx`update customer_conversations set scope = ${tx.json(jsonValue(known))} where id = ${id}`;
          row.scope = known;
          const authority =
            row.preview_by && action.kind === 'tool'
              ? {
                  ...contracts,
                  tools: (
                    await this.conversations.agents.checkInTransaction(
                      tx,
                      row.workspace_id,
                      definition,
                    )
                  ).contracts,
                }
              : contracts;
          const tool = customerTool(action, authority.tools);
          const expected = tool.parameters.required;
          let execution: Execution;
          if (
            Object.keys(input).some((name) => !Object.hasOwn(tool.parameters.properties, name)) ||
            expected.some((name) => !Object.hasOwn(input, name))
          ) {
            execution = refused('Supply the declared action arguments');
          } else {
            const limits = this.conversations.agents.options.limits;
            const messageNames = definition.actions
              .filter((entry) => takesMessage(definition, entry))
              .map(({ name }) => name);
            const [used] = await tx<{ writes: number; creates: number; messages: number }[]>`select
          count(*) filter (where effect in ('write','send'))::int as writes,
          count(*) filter (where effect = 'create')::int as creates,
          count(*) filter (where name = any(${messageNames}::text[]))::int as messages
          from customer_action_calls where conversation_id = ${id}
          and (result is null or result->>'outcome' <> 'refused')`;
            if (
              (tool.effect === 'write' || tool.effect === 'send') &&
              !(takesMessage(definition, action) && !used?.messages) &&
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
                    {
                      tx: savepoint as unknown as Tx,
                      row,
                      schema,
                      caller,
                      authority,
                      definition,
                      key,
                    },
                    action,
                    input,
                    scope,
                    changes,
                    approval,
                  ),
                );
              } catch (error) {
                if (
                  !(error instanceof z.ZodError) &&
                  !(error instanceof AppError && error.status < 500)
                )
                  throw error;
                execution =
                  error instanceof RefusedInput
                    ? refused(
                        error.message,
                        error.code === 'slot_unavailable' ? error.code : undefined,
                      )
                    : refused('The action could not be performed with these arguments');
              }
            }
          }
          if ('lookup' in execution) return { lookup: execution.lookup };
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
            url: 'url' in execution ? execution.url : undefined,
            dispatch: 'dispatch' in execution ? execution.dispatch : undefined,
            job_id: job,
            action,
            workspace: row.workspace_id,
            channel: row.channel,
            created_at: call.created_at,
          };
        },
        false,
        approval
          ? async (tx, workspace) => {
              await lockWorkspaceTemplates(tx, workspace);
              await lockPhoneIngress(tx);
            }
          : undefined,
      );
    let attempt = await perform();
    if (typeof attempt.lookup === 'string') {
      const sid = attempt.lookup;
      const content = await this.templateSender?.lookup(sid).catch(() => null);
      attempt = await perform(content ? { sid, contentHash: requestHash(content) } : null);
    }
    if ('lookup' in attempt) throw new Error('Unexpected repeated WhatsApp template lookup');
    const dispatch = attempt.dispatch;
    if (dispatch) {
      const result = await this.dispatchTemplate(dispatch);
      await inWorkspace(this.conversations.agents.sql, attempt.workspace, async (tx) => {
        await tx`update customer_action_calls set result=${tx.json(
          jsonValue({
            ...result,
            output: { ...result.output, reservation: dispatch.reservation },
          }),
        )} where conversation_id=${id} and key=${key}`;
      });
      if (result.outcome === 'done') await this.logDispatch(attempt.workspace, dispatch);
      return result;
    }
    if (attempt.result) {
      if (attempt.url) return { ...attempt.result, output: { url: attempt.url } };
      if (
        (attempt.action?.kind !== 'whatsapp_template' &&
          attempt.action?.kind !== 'whatsapp_send') ||
        !('output' in attempt.result) ||
        !attempt.result.output
      )
        return attempt.result;
      const { reservation: _, ...output } = attempt.result.output;
      return { ...attempt.result, output };
    }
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
    approval?: TemplateApproval,
  ): Promise<Execution> {
    const { tx, row, schema, caller } = context;
    if (action.kind === 'end') return refused('This action runs in the voice runtime');
    if (action.kind === 'whatsapp_template' || action.kind === 'whatsapp_send')
      return this.prepareTemplate(context, action, scope, input, approval);
    const object = 'object' in action ? definitionObject(schema, action.object) : undefined;
    if ('object' in action && (!object || !schema.entityTypeIds.includes(object.id)))
      return refused('This object is unavailable');
    if (action.kind === 'read') {
      const record = requireHandle(scope, input.record, object?.id);
      const data = (await scopedData(tx, [record])).get(record.id)?.data;
      if (!data) return refused('This record is no longer available');
      const zone = await workspaceZone(tx, row.workspace_id);
      const [output] = await presentFields(tx, schema, action.fields, [data], zone);
      return {
        result: { outcome: 'done', output, ...(record.example && { example: true }) },
        touched: record.example ? [] : [record.id],
      };
    }
    if (action.kind === 'list') {
      const listed = scope.filter((entry) => entry.object === object?.id);
      const data = await scopedData(tx, listed);
      const live = listed.filter(({ id }) => data.has(id));
      const page = live.slice(0, LIST_LIMIT);
      const values = await presentFields(
        tx,
        schema,
        action.fields,
        page.map(({ id }) => data.get(id)?.data ?? {}),
        await workspaceZone(tx, row.workspace_id),
      );
      return {
        result: {
          outcome: 'done',
          output: {
            records: page.map(({ handle }, index) => ({ record: handle, fields: values[index] })),
            more: live.length > page.length,
          },
          ...(row.preview_by && { example: true }),
        },
      };
    }
    if (action.kind === 'conversations') {
      const range = dateRange.safeParse(input);
      if (!range.success) return refused('Give an ordered date range as YYYY-MM-DD, or omit it');
      if (row.preview_by)
        return {
          result: { outcome: 'done', output: { conversations: [], more: false }, example: true },
        };
      const types = peopleTypes(schema, context.definition);
      const zone = await workspaceZone(tx, row.workspace_id);
      const output = await personConversations(
        tx,
        schema,
        {
          records: scope.map(({ id }) => id),
          people: scope.flatMap(({ id, object }) => (types.includes(object) ? [id] : [])),
          types,
        },
        range.data,
        zone,
      );
      return { result: { outcome: 'done', output } };
    }
    if (action.kind === 'remember') {
      const record = requireHandle(scope, input.record, object?.id);
      if (!z.string().trim().min(1).max(1500).safeParse(input.text).success)
        return refused('Give one short fact as text');
      if (!(await scopedData(tx, [record])).has(record.id))
        return refused('This record is no longer available');
      if (row.preview_by) return { result: { outcome: 'done', example: true } };
      // Written once, citing the conversation, when the conversation is logged.
      return { result: { outcome: 'done' }, touched: [record.id] };
    }
    if (action.kind === 'find_times') {
      const preference = timePreference.safeParse(input);
      if (!preference.success)
        return refused(
          'Give an ordered date range as YYYY-MM-DD and morning, afternoon or evening, or omit the preferences',
        );
      const candidates = customerTimeMembers(action);
      const names = await memberReferences(
        tx,
        candidates.map((m) => m.member),
      );
      const nameOf = (id: string) => names[id]?.name ?? id;
      const chosen = preference.data.member;
      const selected =
        chosen && action.members ? candidates[memberHandleIndex(candidates, chosen)] : undefined;
      if (chosen && !selected) return refused('Choose a listed member or omit member.');
      const usable = await usableTimeMembers(
        tx,
        row.workspace_id,
        schema,
        action,
        context.authority,
        {
          preview: row.preview_by ? { tester: row.tester_person_id } : undefined,
          line: row.direction === 'inbound' ? row.line_id : null,
          names,
        },
      );
      if (!usable.length) {
        if (!action.members && row.preview_by)
          return refused('Preview availability on your own calendar');
        if (
          !action.members &&
          row.line_id &&
          row.direction === 'inbound' &&
          context.authority.owners[action.name]?.inboundLines &&
          !context.authority.owners[action.name]?.inboundLines?.includes(row.line_id)
        )
          return refused('The account owner must allow use on this line.');
        if (
          !row.preview_by &&
          !(action.members
            ? await hasUsableListedSchedule(
                tx,
                row.workspace_id,
                schema,
                context.definition,
                context.authority,
              )
            : (await usableTimeMembers(tx, row.workspace_id, schema, action, context.authority))
                .length)
        )
          await this.pause(context, 'account_owner_unavailable');
        return action.members
          ? {
              result: {
                outcome: 'refused',
                reason: 'None of the listed members are available.',
                output: { unavailable: candidates.map((m) => nameOf(m.member)) },
              },
            }
          : refused('The calendar connection is unavailable');
      }
      const timeZone = await workspaceZone(tx, row.workspace_id);
      const found = await findCustomerTimes(
        tx,
        schema,
        caller,
        action,
        preference.data,
        timeZone,
        usable,
      );
      const unavailable = candidates
        .filter(
          (m) =>
            !usable.some((candidate) => candidate.member === m.member) ||
            found.unavailable.includes(m.member),
        )
        .map((m) => m.member);
      if (!action.members && unavailable.length) return refused('Calendar coverage is unavailable');
      if (unavailable.length === candidates.length) {
        return {
          result: {
            outcome: 'refused',
            reason: 'Calendar coverage is unavailable for all listed members.',
            output: { unavailable: unavailable.map(nameOf) },
          },
        };
      }
      if (selected && unavailable.includes(selected.member))
        return refused(
          `${nameOf(selected.member)} is unavailable. Offer ${candidates
            .filter((m) => !unavailable.includes(m.member))
            .map((m) => nameOf(m.member))
            .join(', ')}.`,
        );
      const { slots, status } = found;
      await tx`update customer_conversations set slots = slots || ${tx.json(jsonValue(slots))}::jsonb where id = ${row.id}`;
      // Every time an agent is given is in the workspace's zone, whatever zone the hours use.
      return {
        result: {
          outcome: 'done',
          output: {
            status,
            ...(action.members && { unavailable: unavailable.map(nameOf) }),
            slots: Object.entries(slots).map(([slot, { start, end, accountOwner }]) => ({
              slot,
              start: localTime(start, timeZone),
              end: localTime(end, timeZone),
              ...(action.members && { member: nameOf(accountOwner) }),
            })),
          },
        },
      };
    }
    let locked: LockedRecord | undefined;
    let target: ScopedRecord | undefined;
    if (action.kind === 'update') {
      // Lock the write target before reading bindings that may refer to it.
      target = requireHandle(scope, input.record, object?.id);
      if (!row.preview_by) {
        locked = await lockRecord(tx, row.workspace_id, target.id);
        if (
          locked.id !== target.id ||
          (target.created && (await mergedIntoCreatedRecords(tx, [target.id])).length)
        )
          return refused('This record is no longer available');
      } else if (!(await scopedData(tx, [target])).has(target.id))
        return refused('This record is no longer available');
    }
    const { values, referenced, slotIds } = await resolveInputs(
      context,
      action,
      input,
      scope,
      target?.id,
    );
    if (action.kind === 'tool') return this.callTool(context, action, values, referenced);
    if (action.kind === 'page_link') {
      if (row.preview_by)
        return {
          result: {
            outcome: 'done',
            output: { url: 'https://example.com/personal-link' },
            example: true,
          },
        };
      const { id, url } = await this.pageLink(context, action, scope, { inputs: values });
      return { result: { outcome: 'done', output: { link: id } }, touched: referenced, url };
    }
    if (!object) return refused('This object is unavailable');
    const stored = locked?.data ?? target?.example;
    for (const [id, binding] of Object.entries(action.values)) {
      const field = activeField(schema, id)?.field;
      if (field?.type !== 'member' || binding.source === 'member') continue;
      if (action.kind === 'create' && !field.isNullable && namesNobody(values[id]))
        return refused(`${field.label}: nobody is set on this record. Offer to take a message`);
      await requireAssignable(tx, field.label, values[id], stored?.[field.key]);
    }
    const fieldValues = Object.fromEntries(
      Object.entries(values).map(([id, value]) => {
        const info = activeField(schema, id);
        if (!info || info.object.id !== object.id || info.field.type === 'files')
          throw new AppError(422, 'field_unavailable', 'This field is unavailable');
        const binding = action.values[id];
        if (row.preview_by && info.field.type === 'relation' && binding?.source === 'record') {
          const target = requireHandle(scope, input[binding.argument]);
          if (!relationTargets(schema, info.field).some(({ id }) => id === target.object))
            throw new AppError(
              422,
              'invalid_values',
              'This record cannot be used for this relation',
            );
        }
        return [info.field.name, storedValue(info.field, binding, value)];
      }),
    );
    const writes = prepareValues(object, fieldValues, action.kind);
    if (row.preview_by) {
      const example = Object.fromEntries([...writes].map(([field, value]) => [field.key, value]));
      if (target) {
        if (target.example) {
          const updated = scope.map((entry) =>
            entry === target ? { ...entry, example: { ...entry.example, ...example } } : entry,
          );
          await tx`update customer_conversations set scope = ${tx.json(jsonValue(updated))}
            where id = ${row.id}`;
        }
        return { result: { outcome: 'done', example: true } };
      }
      return {
        result: await this.addCreatedRecord(context, randomUUID(), object.id, example),
      };
    }
    const write = {
      workspaceId: row.workspace_id,
      schema,
      actor: caller.actor,
      changes,
      confidenceThreshold: 0.5,
    };
    // An update locked its target above, before resolving the bindings.
    const record = locked ?? (await insertRecord(tx, write, object));
    if (record.object_type_id !== object.id) return refused('This record is unavailable');
    const result = await writeFields(tx, write, object, record, writes);
    const outcome = Object.values(result).includes('pending_review') ? 'pending_review' : 'done';
    if (slotIds.length) {
      const slots = { ...row.slots };
      for (const id of slotIds) {
        const slot = slots[id];
        if (slot)
          slots[id] = { ...slot, records: [...new Set([...(slot.records ?? []), record.id])] };
      }
      await tx`update customer_conversations set slots=${tx.json(jsonValue(slots))} where id=${row.id}`;
    }
    const touched = [...new Set([record.id, ...referenced])];
    if (action.kind === 'create' && outcome === 'done')
      return {
        result: await this.addCreatedRecord(context, record.id, object.id),
        touched,
      };
    return { result: { outcome }, touched };
  }

  private async addCreatedRecord(
    { tx, row }: ActionContext,
    id: string,
    object: string,
    example?: Args,
  ): Promise<CustomerActionResult> {
    const bindings = example ? null : await readWorkspaceBindings(tx, row.workspace_id);
    const record: ScopedRecord = {
      handle: `c-${randomBytes(12).toString('hex')}`,
      id,
      object,
      matched: false,
      created: true,
      ...(bindings?.contact.object === object && { createdContact: true }),
      ...(example && { example }),
    };
    await tx`update customer_conversations set scope = ${tx.json(jsonValue([...(row.scope ?? []), record]))}
      where id = ${row.id}`;
    return {
      outcome: 'done',
      output: { record: record.handle },
      ...(example && { example: true }),
    };
  }

  private async pause({ tx, row }: ActionContext, reason: string) {
    await tx`update voice_agents set pause_reason = ${reason}, updated_at = now()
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
    if (
      member?.inboundLines &&
      row.direction === 'inbound' &&
      row.line_id &&
      !member.inboundLines.includes(row.line_id)
    )
      return refused('The account owner must allow use on this line.');

    const connection = await customerOwnerConnection(tx, row.workspace_id, member);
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

  /** The booking a confirmation is about, and the caller it belongs to. */
  private async confirmedBooking(
    { tx, row, schema }: ActionContext,
    action: Extract<CustomerAction, { kind: 'whatsapp_template' }>,
    scope: ScopedRecord[],
    handle: unknown,
  ) {
    const booking = requireHandle(scope, handle);
    const contactField = activeField(schema, action.bookingContact);
    const statusField = activeField(schema, action.bookingStatus);
    const consentField = activeField(schema, action.consent);
    if (
      !contactField?.field.id ||
      !statusField ||
      !consentField ||
      contactField.object.id !== booking.object ||
      statusField.object.id !== booking.object
    )
      return 'Booking or consent fields are unavailable';
    const data = (await scopedData(tx, [booking])).get(booking.id)?.data;
    const contacts =
      data && (await confirmedContacts(tx, schema, action, { id: booking.id, data }));
    if (!contacts) return 'Confirm the booking before sending a message';
    const contact = scope.find(
      (entry) => entry.id === contacts[0] && (entry.matched || entry.createdContact),
    );
    if (!contact || contact.object !== consentField.object.id)
      return 'The booking contact must match this conversation';
    // Only an uncertain earlier attempt stops another: the agent may resend what it is asked to.
    const [uncertain] = await tx`select 1 from customer_action_calls
      where workspace_id=${row.workspace_id} and effect='send' and result->>'outcome'='unknown'
      and result->'output'->>'reservation'=${confirmationOf(booking.id, action.template)} limit 1`;
    if (uncertain) return 'An earlier confirmation for this booking may already have been sent';
    return { contact, record: { id: booking.id, object: booking.object, data } };
  }

  private async prepareTemplate(
    context: ActionContext,
    action: Extract<CustomerAction, { kind: 'whatsapp_send' | 'whatsapp_template' }>,
    scope: ScopedRecord[],
    input: Args,
    approval?: TemplateApproval,
  ): Promise<Execution> {
    const { tx, row, schema, definition, key } = context;
    if (row.preview_by) return { result: { outcome: 'done', example: true } };
    const confirms = action.kind === 'whatsapp_template';
    if (!this.templateSender) return refused('WhatsApp is unavailable');
    if (confirms && (!row.line_id || !row.caller_number || row.direction !== 'inbound'))
      return refused('WhatsApp confirmation is unavailable for this conversation');
    if (approval === undefined) {
      const [candidate] = await workspaceTemplates(tx, row.workspace_id, [action.template]);
      return candidate
        ? { lookup: candidate.sid }
        : refused('The approved WhatsApp template is unavailable');
    }
    if (!approval) return refused('The approved WhatsApp template could not be verified');
    let contact: ScopedRecord;
    let record: { id: string; object: string; data: Args } | undefined;
    if (confirms) {
      const booking = await this.confirmedBooking(context, action, scope, input.booking);
      if (typeof booking === 'string') return refused(booking);
      ({ contact, record } = booking);
    } else {
      contact = requireHandle(scope, input.record, definitionObject(schema, action.object)?.id);
    }
    const object = schema.objectsById.get(contact.object);
    const data = (await scopedData(tx, [contact])).get(contact.id)?.data;
    if (!object || !data) return refused('This record is no longer available');
    const stop = whatsappRefusal(schema, action, data);
    if (stop) return refused(stop);
    const [to, ...others] = await callableNumbers(
      tx,
      row.workspace_id,
      schema,
      definition,
      contact.id,
    );
    if (confirms && (others.length || to !== row.caller_number))
      return refused('The booking contact no longer matches the caller number');
    if (!to || others.length)
      return refused(
        to ? 'This record has more than one phone number' : 'This record has no phone number',
      );
    record ??= { id: contact.id, object: contact.object, data };
    const variables = templateValues(schema, action.variables, {
      record,
      contact: { object, data },
      input,
      timeZone: await workspaceZone(tx, row.workspace_id),
    });
    if (!variables) return refused('The record does not contain all template values');
    const [template] = await workspaceTemplates(tx, row.workspace_id, [action.template]);
    const text =
      template?.sid === approval.sid &&
      requestHash(template.content) === approval.contentHash &&
      renderWhatsAppTemplate(template.content, variables);
    if (!template || !text)
      return refused('The approved WhatsApp template or its values are unavailable');
    const [line] = await tx<{ number: string }[]>`select n.number from voice_agent_lines l
      join customer_numbers n on n.id=l.number_id and n.workspace_id=l.workspace_id
      join voice_agents a on a.id=l.agent_id and a.workspace_id=l.workspace_id
      where l.agent_id=${row.agent_id} and l.detached_at is null
      ${confirms ? tx`and l.id=${row.line_id}` : tx``}
      and n.provider='twilio' and n.whatsapp and n.unassigned_at is null
      ${isSharedAction(action) ? tx`` : tx`and a.active_version_id=${row.version_id}`}
      and a.pause_reason is null and not 'whatsapp'=any(a.channels_off)
      order by (l.id=${row.line_id}) desc nulls last,n.number limit 1 for share of a`;
    if (!line)
      return refused(
        confirms
          ? 'This line is no longer available for WhatsApp'
          : 'This agent has no WhatsApp number in use',
      );
    // The agent is locked now. A later version may send for this one only if the action is the same.
    if (isSharedAction(action) && !(await stillHas(tx, row, action))) return refused(noLongerHas);
    // The provider call starts only after this reservation commits. Never
    // replay a reserved send, even if the runtime lost its provider response.
    const reservation = confirms
      ? confirmationOf(record.id, action.template)
      : requestHash({ conversation: row.id, key });
    const event = definitionObject(schema, definition.event);
    return {
      result: { outcome: 'unknown', output: { reservation } },
      touched: [...new Set([record.id, contact.id])],
      dispatch: {
        reservation,
        request: { from: line.number, to, sid: template.sid, variables },
        ...(!confirms &&
          event && {
            timeline: {
              event: {
                id: reservation,
                eventType: event.id,
                focus: null,
                summary: `The business sent a WhatsApp message.\n${text}`,
                recordId: contact.id,
                to,
              },
              actor: context.caller.actor,
            },
          }),
      },
    };
  }

  /** Acceptance is already saved. A schema or event error leaves it intact. */
  private async logDispatch(workspace: string, { timeline }: TemplateDispatch) {
    if (!timeline) return;
    const { event, actor } = timeline;
    await inWorkspace(this.conversations.agents.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      await lockJobConfiguration(tx, workspace);
      await logWhatsAppEvent(tx, workspace, actor, { ...event, at: new Date() });
    }).catch(() => log.warn(`Could not log WhatsApp message ${event.id} on the timeline`));
  }

  /** A link's address is a key to it: read again each time, and never stored. */
  private async pageLink(
    { tx, caller, schema }: Pick<ActionContext, 'tx' | 'caller' | 'schema'>,
    action: Extract<CustomerAction, { kind: 'page_link' }>,
    scope: ScopedRecord[],
    source: { inputs: Args } | { link: string },
  ) {
    const origin = this.conversations.agents.options.pagesOrigin;
    if (!origin) throw new RefusedInput(422, 'pages_not_configured', 'Page links are unavailable');
    const pages = { tx, caller, schema };
    const authorize: AuthorizeRecords = async (named) => {
      const live = await scopedData(
        tx,
        scope.filter(({ id }) => named.some((record) => record.id === id)),
      );
      return new Map(
        named.map(({ id }) => {
          if (!live.has(id))
            throw new RefusedInput(422, 'unknown_handle', 'This record is no longer available');
          return [id, id];
        }),
      );
    };
    return 'link' in source
      ? sharedPageLink(pages, source.link, origin, authorize)
      : issuePageLink(
          pages,
          action.page,
          { inputs: createPageLinkSchema.shape.inputs.parse(source.inputs) },
          origin,
          authorize,
        );
  }

  private async dispatchTemplate(dispatch: TemplateDispatch): Promise<CustomerActionResult> {
    const sender = this.templateSender;
    if (!sender) return { outcome: 'refused', reason: 'WhatsApp is unavailable' };
    try {
      const sent = await sender.send(dispatch.request);
      if (sent.errorCode || ['failed', 'undelivered', 'canceled'].includes(sent.status))
        return { outcome: 'refused', reason: 'The provider rejected the message' };
      return { outcome: 'done', output: { status: 'accepted' } };
    } catch (error) {
      return error instanceof CustomerSendRefused
        ? { outcome: 'refused', reason: 'The provider rejected the message' }
        : { outcome: 'unknown', reason: 'WhatsApp acceptance could not be verified' };
    }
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
