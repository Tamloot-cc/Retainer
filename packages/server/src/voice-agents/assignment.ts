import {
  CUSTOMER_WEB_MAX_USES,
  type CustomerAction,
  type CustomerBinding,
  customerTimeMembers,
  isMemberSet,
  isSharedAction,
  JOB_PAGE_LINK_OPERATION,
  JOB_WHATSAPP_OPERATION,
  type JobActionResult,
  jobIntentKey,
} from '@retainer/shared';
import { z } from 'zod';
import { planAgent } from '../db/agent-work.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import {
  type InstalledTool,
  installedTools,
  sameContract,
  toolContract,
} from '../extensions/tools.js';
import { requestHash } from '../idempotency.js';
import { failedRuns } from '../job-runtime/actions.js';
import { admitJob } from '../job-runtime/authority.js';
import { familyScope } from '../job-runtime/family-fence.js';
import type {
  JobAccountBinding,
  JobAuthority,
  JobCapability,
  JobEffect,
  JobGrantCeiling,
  JobLease,
  JobOperation,
} from '../job-runtime/types.js';
import { whatsappLines } from '../job-runtime/whatsapp.js';
import { publishedPages } from '../pages/service.js';
import { memberReferences } from '../records/members.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import {
  assignmentLimit,
  confirmedContacts,
  dateRange,
  LIST_LIMIT,
  peopleTypes,
  personConversations,
  presentFields,
  templateValues,
  whatsappRefusal,
} from './capabilities.js';
import { actionBindings, activeField, customerTool, definitionObject } from './definition.js';
import { sameAction } from './power.js';
import { scopeOfCall } from './scope.js';
import {
  type CustomerAuthority,
  customerOwnerConnection,
  loadCustomerVersion,
  usableTimeMembers,
  type VoiceAgents,
} from './service.js';
import { findCustomerTimes, inHours, slotStillFree, timePreference } from './slots.js';
import { localTime, workspaceZone } from './times.js';
import { callerValue, chosenMembers, requireAssignable, storedValue, toolValue } from './values.js';

type Args = Record<string, unknown>;
type FindTimes = Extract<CustomerAction, { kind: 'find_times' }>;
type Guard = (tx: Tx) => Promise<void>;
type Version = Awaited<ReturnType<typeof loadCustomerVersion>>;

/** How the jobs layer describes an extension tool. It is above this one, so it passes them in. */
export type JobToolContracts = {
  ready: (tool: InstalledTool) => boolean;
  grant: (tool: InstalledTool) => JobGrantCeiling['tools'][number];
  binding: (
    tool: InstalledTool,
    connection?: { id: string; generation: number },
    userId?: string,
  ) => JobAccountBinding;
};

/** The effects an assignment has, as the job broker performs them. */
type CapabilityBroker = {
  invoke(lease: JobLease, request: JobEffect, guard?: Guard): Promise<JobActionResult>;
  poll(lease: JobLease, actionId: string, guard?: Guard): Promise<JobActionResult>;
};

type CapabilityOutcome = { output: unknown } | { effect: JobActionResult };

const invalid = (message: string, code = 'invalid_capability_input') =>
  new AppError(422, code, message);

type Context = {
  tx: Tx;
  lease: JobLease;
  schema: CompiledSchema;
  version: Version;
  authority: JobAuthority;
  timeZone: string;
  /** Records in reach, and the people among them. */
  records: { id: string; object_type_id: string; data: Args }[];
  people: string[];
  types: string[];
  /** The events a fence lets it read. */
  events: string[] | undefined;
};

/** The live version of the agent this assignment belongs to, or undefined for any other job. */
async function assignmentVersion(tx: Tx, lease: JobLease) {
  const [job] = await tx<{ plan_id: string }[]>`select plan_id from jobs
    where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
  const agent = job && (await planAgent(tx, lease.workspaceId, job.plan_id));
  if (!agent || agent.pause_reason) return undefined;
  const [row] = await tx<{ id: string | null }[]>`select active_version_id as id from voice_agents
    where workspace_id=${lease.workspaceId} and id=${agent.id}`;
  if (!row?.id) return undefined;
  return { agentId: agent.id, version: await loadCustomerVersion(tx, row.id) };
}

/**
 * The records an assignment works on: its family when its plan is fenced, and
 * otherwise its focus record and what that links to, as in a call it places.
 */
async function reach(tx: Tx, lease: JobLease, schema: CompiledSchema, version: Version) {
  const types = peopleTypes(schema, version.definition);
  const fence = await familyScope(tx, lease);
  let ids: string[] = [];
  let people: string[] | undefined;
  if (fence) {
    ids = fence.records;
    people = fence.family;
  } else {
    const [run] = await tx<{ focus: string | null }[]>`select focus_at_claim as focus from job_runs
      where workspace_id=${lease.workspaceId} and id=${lease.runId}`;
    if (run?.focus)
      ids = (
        await scopeOfCall(tx, lease.workspaceId, schema, version.definition, run.focus, null)
      ).map(({ id }) => id);
  }
  const records = ids.length
    ? await tx<Context['records']>`select id,object_type_id,data from records
        where workspace_id=${lease.workspaceId} and id=any(${ids}::uuid[]) and deleted_at is null
          and private_to_user is null order by updated_at desc,id`
    : [];
  return {
    records,
    types: fence?.types ?? types,
    events: fence ? [...fence.records, ...fence.mail.keys()] : undefined,
    people:
      people ??
      records.filter((record) => types.includes(record.object_type_id)).map(({ id }) => id),
  };
}

const slotToken = ({
  start,
  end,
  accountOwner,
}: {
  start: string;
  end: string;
  accountOwner: string;
}) => `${start}/${end}/${accountOwner}`;

type CheckedSlots = Map<
  string,
  { start: string; end: string; accountOwner: string; calendar: boolean }
>;

/** A capability as an agent task pins it: Retainer runs it, or the model's provider does. */
type OfferedCapability =
  | {
      kind: 'retainer';
      name: string;
      versionId: string;
      description: string;
      inputSchema: ReturnType<typeof customerTool>['parameters'];
    }
  | { kind: 'web_search'; name: 'web_search'; maxUses: number };

export class AssignmentCapabilities {
  constructor(
    private readonly sql: Sql,
    private readonly agents: VoiceAgents,
    private readonly tools: JobToolContracts,
    private readonly broker: CapabilityBroker,
  ) {}

  /** The agent's capabilities as tools for one visit, without those this job cannot use. */
  async offer(tx: Tx, lease: JobLease) {
    const found = await assignmentVersion(tx, lease);
    if (!found) return [];
    const { version } = found;
    const actions = version.definition.actions.filter(isSharedAction);
    if (!actions.length) return [];
    const schema = await getSchema(tx, lease.workspaceId);
    const [run] = await tx<{ focus: string | null }[]>`select focus_at_claim as focus from job_runs
      where workspace_id=${lease.workspaceId} and id=${lease.runId}`;
    // Without a record it is about, an assignment has nothing to use a capability on.
    if (!run?.focus) return [];
    const fence = await familyScope(tx, lease);
    const names = await memberReferences(
      tx,
      actions.flatMap((action) => [
        ...(action.kind === 'find_times' ? customerTimeMembers(action).map((m) => m.member) : []),
        ...Object.values(actionBindings(action)).flatMap((binding) =>
          binding.source === 'member' ? binding.members : [],
        ),
      ]),
    );
    const several = (id: string) => {
      const field = activeField(schema, id)?.field;
      return !!field && isMemberSet(field);
    };
    return actions.flatMap((action): OfferedCapability[] => {
      if (fence && assignmentLimit(schema, action, fence.types)) return [];
      if (action.kind === 'page_link' && !this.agents.options.pagesOrigin) return [];
      // The model's provider searches, so a turn already running keeps it until it ends.
      if (action.kind === 'web_search')
        return [{ kind: 'web_search', name: action.name, maxUses: CUSTOMER_WEB_MAX_USES }];
      const tool = customerTool(action, version.contracts.tools, { names, several }, true);
      return [
        {
          kind: 'retainer',
          name: tool.name,
          versionId: version.id,
          description: tool.description,
          inputSchema: tool.parameters,
        },
      ];
    });
  }

  /** Uses one capability, as long as the agent still has it as this visit was offered it. */
  async use(
    lease: JobLease,
    { name, versionId }: { name: string; versionId: string },
    raw: unknown,
    guard: Guard,
  ): Promise<CapabilityOutcome> {
    const input = z.record(z.string(), z.json()).parse(raw ?? {});
    const prepared = await inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      const { authority } = await admitJob(tx, lease);
      await guard(tx);
      const found = await assignmentVersion(tx, lease);
      const named = (version: Version | undefined) =>
        version?.definition.actions.find((entry) => entry.name === name && isSharedAction(entry));
      const action = named(found?.version);
      const offered =
        found?.version.id === versionId ? action : named(await loadCustomerVersion(tx, versionId));
      if (!found || !action || !offered || !sameAction(offered, action))
        throw new AppError(
          403,
          'job_capability_unavailable',
          `the agent no longer has the capability ${name} as it was offered. Go on without it`,
        );
      const { version, agentId } = found;
      const schema = await getSchema(tx, lease.workspaceId);
      const { parameters } = customerTool(
        action,
        version.contracts.tools,
        { names: {}, several: () => false },
        true,
      );
      const unknown = Object.keys(input).find((key) => !Object.hasOwn(parameters.properties, key));
      const missing = parameters.required.find((key) => !Object.hasOwn(input, key));
      if (unknown || missing)
        throw invalid(
          unknown ? `${name} has no argument "${unknown}"` : `${name} needs "${missing}"`,
        );
      const scope = await reach(tx, lease, schema, version);
      if (scope.events && assignmentLimit(schema, action, scope.types))
        throw invalid(
          `${name} works only in a live conversation, where the person is the one asking`,
          'live_conversation_only',
        );
      const context: Context = {
        tx,
        lease,
        schema,
        version,
        authority,
        timeZone: await workspaceZone(tx, lease.workspaceId),
        ...scope,
      };
      const reads = await this.read(context, action, input);
      if (reads) return { output: reads.output };
      const intent = await this.intent(context, action, input);
      const earlier = action.kind === 'page_link' ? undefined : await this.earlier(context, intent);
      if (earlier) return { earlier };
      const effect = await this.effect(context, action, input, agentId);
      return { effect: { ...effect, intent } };
    });
    if ('output' in prepared) return { output: prepared.output };
    if ('earlier' in prepared)
      return { effect: await this.broker.poll(lease, prepared.earlier as string, guard) };
    let result = await this.broker.invoke(lease, prepared.effect, guard);
    if (result.status === 'pending') result = await this.broker.poll(lease, result.actionId, guard);
    return { effect: result };
  }

  /**
   * One intent for each distinct request, named by the server. A write asked
   * again after a failed run, or again in the same visit, is the same write. A
   * send is the same send until a run settles, so a later visit may repeat it
   * when the person asks to.
   */
  private async intent({ tx, lease, version }: Context, action: CustomerAction, input: Args) {
    const sends =
      action.kind === 'whatsapp_send' ||
      action.kind === 'whatsapp_template' ||
      (action.kind === 'tool' && version.contracts.tools[action.name]?.effect === 'send');
    const hash = requestHash(input);
    if (!sends) return { scope: 'batch' as const, step: action.name, item: `capability:${hash}` };
    const [settled] = await tx<{ number: number }[]>`select coalesce(max(number),0)::int as number
      from job_runs where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
        and state='settled'`;
    return {
      scope: 'job' as const,
      step: action.name,
      item: `capability:${settled?.number ?? 0}:${hash}`,
    };
  }

  /**
   * What became of the same request, here or in a run that failed. It is looked
   * up before the request is checked again: a time this very request booked
   * would no longer look free.
   */
  private async earlier(
    { tx, lease }: Context,
    intent: Awaited<ReturnType<AssignmentCapabilities['intent']>>,
  ) {
    const failed = await failedRuns(tx, lease);
    const keys = [lease.runId, ...failed.map(({ id }) => id)].map((id) => jobIntentKey(id, intent));
    const [action] = await tx<{ id: string }[]>`select id from job_actions
      where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
        and intent_key=any(${keys}::text[]) and (status in ('done','unknown')
          or (status='pending' and dispatch_run_id=${lease.runId}))
      order by created_at desc limit 1`;
    return action?.id;
  }

  /** What every capability is checked as. Nothing beside what this action names is in it. */
  private capability(
    { version }: Context,
    action: CustomerAction,
    grants: Partial<Omit<JobCapability, 'name' | 'versionId'>> = {},
  ): JobCapability {
    return {
      name: action.name,
      versionId: version.id,
      records: [],
      tools: [],
      accounts: [],
      ...grants,
    };
  }

  private admit(context: Context, operation: JobOperation) {
    return admitJob(context.tx, context.lease, operation);
  }

  private record({ records, schema }: Context, id: unknown, object?: string) {
    const record = records.find(
      (entry) => entry.id === id && (!object || entry.object_type_id === object),
    );
    if (!record || !schema.visibleObjectIds.includes(record.object_type_id))
      throw invalid(
        'Use the ID of a live record this assignment is about, of the kind this capability names',
        'record_out_of_reach',
      );
    return record;
  }

  private object({ schema }: Context, ref: string) {
    const object = definitionObject(schema, ref);
    if (!object || !schema.entityTypeIds.includes(object.id))
      throw invalid('This object is unavailable', 'capability_unavailable');
    return object;
  }

  private async read(context: Context, action: CustomerAction, input: Args) {
    const { tx, lease, schema, version, records, timeZone } = context;
    switch (action.kind) {
      case 'read':
      case 'list': {
        const object = this.object(context, action.object);
        await this.admit(context, {
          kind: 'record_read',
          operation: 'records.get',
          objectTypeId: object.id,
          capability: this.capability(context, action, {
            records: [{ operation: 'records.get', objectTypeId: object.id }],
          }),
        });
        const found =
          action.kind === 'read'
            ? [this.record(context, input.record, object.id)]
            : records.filter((record) => record.object_type_id === object.id);
        const page = found.slice(0, LIST_LIMIT);
        const fields = await presentFields(
          tx,
          schema,
          action.fields,
          page.map(({ data }) => data),
          timeZone,
        );
        return {
          output:
            action.kind === 'read'
              ? fields[0]
              : {
                  records: page.map(({ id }, index) => ({ record: id, fields: fields[index] })),
                  more: found.length > page.length,
                },
        };
      }
      case 'conversations': {
        const range = dateRange.safeParse(input);
        if (!range.success) throw invalid('Give an ordered date range as YYYY-MM-DD, or omit it');
        // Its operation is any event type the workspace has: the capability names none.
        const [event] = schema.eventTypeIds;
        if (!event) return { output: { conversations: [], more: false } };
        await this.admit(context, {
          kind: 'record_read',
          operation: 'records.get',
          objectTypeId: event,
          capability: this.capability(context, action, {
            records: [{ operation: 'records.get', objectTypeId: event }],
          }),
        });
        return {
          output: await personConversations(
            tx,
            schema,
            {
              records: records.map(({ id }) => id),
              people: context.people,
              types: context.types,
              events: context.events,
            },
            range.data,
            timeZone,
          ),
        };
      }
      case 'find_times': {
        const preference = timePreference.safeParse(input);
        if (!preference.success)
          throw invalid(
            'Give an ordered date range as YYYY-MM-DD and morning, afternoon or evening, or omit them',
          );
        await this.admit(context, {
          kind: 'calendar_read',
          operation: 'calendar.get',
          capability: this.capability(context, action, { calendar: true }),
        });
        const usable = await usableTimeMembers(
          tx,
          lease.workspaceId,
          schema,
          action,
          version.contracts,
        );
        if (!usable.length)
          throw invalid(
            'No calendar this capability reads is available now',
            'calendar_unavailable',
          );
        const { slots, status, unavailable } = await findCustomerTimes(
          tx,
          schema,
          this.caller(context),
          action,
          preference.data,
          timeZone,
          usable,
        );
        if (unavailable.length === usable.length)
          throw invalid('Calendar coverage is unavailable', 'calendar_unavailable');
        const names = await memberReferences(
          tx,
          usable.map(({ member }) => member),
        );
        return {
          output: {
            status,
            slots: Object.values(slots).map((slot) => ({
              slot: slotToken(slot),
              start: localTime(slot.start, timeZone),
              end: localTime(slot.end, timeZone),
              ...(action.members && { member: names[slot.accountOwner]?.name }),
            })),
          },
        };
      }
      default:
        return undefined;
    }
  }

  private caller({ lease }: Context) {
    return {
      workspaceId: lease.workspaceId,
      actor: { type: 'agent' as const, id: lease.jobId },
      scopes: ['write' as const],
    };
  }

  /**
   * A time this agent offers. The token only names a time and a member: whether
   * the agent may offer it, and whether it is still free, are worked out here.
   */
  private async slot(context: Context, token: unknown, owner?: string, ignore: string[] = []) {
    const { tx, lease, schema, version } = context;
    const unknown = () =>
      invalid('Choose a slot that this visit’s time search returned', 'unknown_slot');
    const [start = '', end = '', member = '', ...rest] = String(token).split('/');
    const from = Date.parse(start);
    if (rest.length || !isUuid(member) || (owner && owner !== member)) throw unknown();
    const now = Date.now();
    // Every time this visit's searches offered kept the notice from its start or later.
    const [run] = await tx<{ claimed_at: Date }[]>`select claimed_at from job_runs
      where workspace_id=${lease.workspaceId} and id=${lease.runId}`;
    const since = run?.claimed_at.getTime() ?? now;
    const searches = version.definition.actions.filter(
      (action): action is FindTimes =>
        action.kind === 'find_times' &&
        isSharedAction(action) &&
        customerTimeMembers(action).some((entry) => entry.member === member) &&
        from + action.durationMinutes * 60_000 === Date.parse(end) &&
        from >= Math.max(now, since + action.noticeMinutes * 60_000) &&
        from + action.durationMinutes * 60_000 <= now + action.daysAhead * 86_400_000 &&
        inHours(action)(from),
    );
    for (const action of searches) {
      const usable = await usableTimeMembers(
        tx,
        lease.workspaceId,
        schema,
        action,
        version.contracts,
      );
      const found = usable.find((entry) => entry.member === member);
      if (!found) continue;
      const slot = {
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        accountOwner: member,
        calendar: found.calendar,
      };
      if (await slotStillFree(tx, schema, this.caller(context), slot, ignore)) return slot;
      throw invalid('The time is unavailable. Offer another time.', 'slot_unavailable');
    }
    throw unknown();
  }

  private async value(
    context: Context,
    action: CustomerAction,
    key: string,
    binding: CustomerBinding,
    input: Args,
    /** The times checked so far. One time often fills a start, an end and a member. */
    slots: CheckedSlots,
    target?: string,
  ) {
    const { tx, schema } = context;
    if (binding.source === 'fixed') return binding.value;
    const value = input[binding.argument];
    switch (binding.source) {
      case 'caller':
        return callerValue(binding, value);
      case 'member': {
        const field = activeField(schema, key)?.field;
        return chosenMembers(tx, binding, value, !!field && isMemberSet(field));
      }
      case 'slot': {
        const owner = 'accountOwner' in action ? action.accountOwner : undefined;
        const key = String(value);
        const slot =
          slots.get(key) ?? (await this.slot(context, value, owner, target ? [target] : []));
        slots.set(key, slot);
        return binding.part === 'member' ? slot.accountOwner : slot[binding.part];
      }
      case 'record': {
        const record = this.record(context, value);
        if (!binding.field) return record.id;
        const info = activeField(schema, binding.field);
        if (info?.object.id !== record.object_type_id)
          throw invalid('This record does not fit this argument', 'record_out_of_reach');
        const stored = record.data[info.field.key] ?? null;
        return action.kind === 'tool' ? toolValue(info.field, stored) : stored;
      }
    }
  }

  private async values(
    context: Context,
    action: CustomerAction,
    input: Args,
    target?: string,
    slots: CheckedSlots = new Map(),
  ) {
    const values: Args = {};
    for (const [key, binding] of Object.entries(actionBindings(action)))
      values[key] = await this.value(context, action, key, binding, input, slots, target);
    return values;
  }

  private async effect(
    context: Context,
    action: CustomerAction,
    input: Args,
    agentId: string,
  ): Promise<Omit<JobEffect, 'intent'>> {
    const { tx, lease, schema, version } = context;
    switch (action.kind) {
      case 'remember': {
        const object = this.object(context, action.object);
        const { id } = this.record(context, input.record, object.id);
        return {
          kind: 'record_write',
          operation: 'records.remember',
          input: { object: object.name, id, text: z.string().parse(input.text) },
          capability: this.capability(context, action, {
            records: [{ operation: 'records.remember', objectTypeId: object.id }],
          }),
        };
      }
      case 'create':
      case 'update': {
        const object = this.object(context, action.object);
        const target =
          action.kind === 'update' ? this.record(context, input.record, object.id) : undefined;
        const slots: CheckedSlots = new Map();
        const values = await this.values(context, action, input, target?.id, slots);
        const stored: Args = {};
        for (const [id, value] of Object.entries(values)) {
          const field = activeField(schema, id)?.field;
          const binding = action.values[id];
          if (!field || !binding || field.type === 'files')
            throw invalid('This field is unavailable', 'capability_unavailable');
          if (field.type === 'member' && binding.source !== 'member')
            await requireAssignable(tx, field.label, value, target?.data[field.key]);
          stored[field.key] = storedValue(field, binding, value);
        }
        const operation = target ? 'records.patch' : 'records.upsert';
        return {
          kind: 'record_write',
          operation,
          input: z
            .json()
            .parse({ object: object.name, ...(target && { id: target.id }), values: stored }),
          capability: this.capability(context, action, {
            records: [{ operation, objectTypeId: object.id }],
            recordsOnly: [...slots.values()]
              .filter(({ calendar }) => !calendar)
              .map(({ accountOwner }) => accountOwner),
          }),
        };
      }
      case 'page_link': {
        const inputs = await this.values(context, action, input);
        const [page] = await publishedPages(tx, schema, [action.page]);
        if (!page) throw invalid('This page is unavailable', 'capability_unavailable');
        // Whether the agent named a record or the action fixes it, it must be in reach.
        const named = new Set(
          page.parameters.flatMap(({ key, type }) =>
            type === 'record' && inputs[key] != null
              ? [this.record(context, inputs[key]).object_type_id]
              : [],
          ),
        );
        return {
          kind: 'page_link',
          operation: JOB_PAGE_LINK_OPERATION,
          input: z.json().parse({ page: action.page, inputs }),
          capability: this.capability(context, action, {
            pages: [action.page],
            outputs: ['url'],
            records: [...named].map((objectTypeId) => ({
              operation: 'records.get',
              objectTypeId,
            })),
          }),
        };
      }
      case 'tool': {
        const { tool, connection, owner } = await this.tool(context, action, version.contracts);
        return {
          kind: 'tool',
          operation: tool.name,
          input: z.json().parse(await this.values(context, action, input)),
          capability: this.capability(context, action, {
            tools: [this.tools.grant(tool)],
            outputs: action.outputs,
            accounts: [this.tools.binding(tool, connection, owner?.id)],
            ...(owner?.consentId && {
              consent: { proposalId: owner.consentId, ownerId: owner.id },
            }),
          }),
        };
      }
      case 'whatsapp_send':
      case 'whatsapp_template': {
        const { contact, record } = await this.recipient(context, action, input);
        const object = schema.objectsById.get(contact.object_type_id);
        if (!object) throw invalid('This object is unavailable', 'capability_unavailable');
        const stop = whatsappRefusal(schema, action, contact.data);
        if (stop) throw invalid(stop, 'whatsapp_no_consent');
        const variables = templateValues(schema, action.variables, {
          record: { object: record.object_type_id, data: record.data },
          contact: { object, data: contact.data },
          input,
          timeZone: context.timeZone,
        });
        if (!variables) throw invalid('The record does not contain all template values');
        const [line] = await whatsappLines(tx, lease.workspaceId, { agentId });
        if (!line) throw invalid('This agent has no WhatsApp number in use', 'whatsapp_no_line');
        return {
          kind: 'whatsapp',
          operation: JOB_WHATSAPP_OPERATION,
          input: { object: object.name, id: contact.id, template: action.template, variables },
          capability: this.capability(context, action, {
            records: [{ operation: 'records.get', objectTypeId: object.id }],
            messages: { numberId: line.numberId, templates: [action.template] },
            ...(action.kind === 'whatsapp_template' && { booking: record.id }),
          }),
        };
      }
      default:
        throw invalid(
          'This capability works only in a live conversation',
          'live_conversation_only',
        );
    }
  }

  private async tool(
    { tx, lease }: Context,
    action: Extract<CustomerAction, { kind: 'tool' }>,
    contracts: CustomerAuthority,
  ) {
    const tool = (await installedTools(tx, this.agents.options.catalog)).find(
      ({ name }) => name === action.tool,
    );
    const owner = contracts.owners[action.name];
    if (
      !tool ||
      !this.tools.ready(tool) ||
      !sameContract(contracts.tools[action.name], toolContract(tool))
    )
      throw invalid('This tool is unavailable or has changed', 'capability_unavailable');
    const connection = await customerOwnerConnection(tx, lease.workspaceId, owner);
    if ((owner || tool.connection === 'member') && !connection)
      throw invalid('The account this tool uses is not connected', 'capability_unavailable');
    return { tool, connection, owner };
  }

  /** Whom a template goes to, and the record its values come from. */
  private async recipient(
    context: Context,
    action: Extract<CustomerAction, { kind: 'whatsapp_send' | 'whatsapp_template' }>,
    input: Args,
  ) {
    if (action.kind === 'whatsapp_send') {
      const contact = this.record(context, input.record, this.object(context, action.object).id);
      return { contact, record: contact };
    }
    const { tx, schema } = context;
    const status = activeField(schema, action.bookingStatus);
    const record = this.record(context, input.booking, status?.object.id);
    const contacts = await confirmedContacts(tx, schema, action, record);
    if (!contacts)
      throw invalid('Confirm the booking before sending a message', 'booking_not_confirmed');
    return { contact: this.record(context, contacts[0]), record };
  }
}
