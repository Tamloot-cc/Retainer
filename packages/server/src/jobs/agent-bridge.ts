import { setTimeout as delay } from 'node:timers/promises';
import {
  calendarQuerySchema,
  JOB_CALL_OPERATION,
  JOB_PAGE_LINK_OPERATION,
  JOB_RUNTIME_LIMITS,
  JOB_WHATSAPP_OPERATION,
  type JobActionResult,
  type JobEffectRequest,
  type JobRuntimeContext,
  jobAgentAnswerSchema,
  jobAgentRequestSchema,
  jobCallRequestSchema,
  jobPageLinkRequestSchema,
  jobWhatsAppRequestSchema,
  TIMELINE_ITEM_KINDS,
} from '@retainer/shared';
import { z } from 'zod';
import {
  admitJobAgentParent,
  type JobAgentParent,
  jobAgentLease,
} from '../agent-runtime/job-tasks.js';
import { createTask, deliverTask } from '../agent-runtime/tasks.js';
import { admitAgentTurn } from '../agent-runtime/turns.js';
import type { AgentTaskDriver } from '../agent-sessions/dispatch.js';
import type { RetainerToolResult } from '../agent-sessions/tools.js';
import type { AgentBinding } from '../caller.js';
import { jobAgent, recentSends } from '../db/agent-work.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { type InstalledTool, installedTools } from '../extensions/tools.js';
import { reserveJobAction, resolveJobAction, submitJobAction } from '../job-runtime/actions.js';
import { admitJob } from '../job-runtime/authority.js';
import type {
  IntentSteps,
  JobAction,
  JobAuthority,
  JobLease,
  JobRun,
} from '../job-runtime/types.js';
import { DEFAULT_TOKEN_BUDGET, MAX_TOKEN_BUDGET } from '../retrieval/context.js';
import { getSchema } from '../schema/compiled.js';
import { agentPrompt, joined } from '../voice-agent-runtime/prompt.js';
import type { AssignmentCapabilities } from '../voice-agents/assignment.js';
import { type JobActionBroker, readGrant } from './action-broker.js';
import { readsMembers } from './members.js';
import { jobToolReady, matchesJobTool } from './tool-contracts.js';

const turnOperation = 'agent.turn';
const recordWrites = ['records.patch', 'records.upsert', 'records.remember'];
const slotRequest = z.strictObject({ slot: z.string(), input: z.json() });
const workerInterval = 500;
const visitReportMarginMs = 5_000;
const visitStartWindowMs = JOB_RUNTIME_LIMITS.shortRunWindowMs;

export async function enqueueJobAgent(tx: Tx, lease: JobLease, request: JobEffectRequest) {
  if (request.operation !== turnOperation || request.intent.scope !== 'batch')
    throw new AppError(422, 'invalid_intent', 'an agent call requires a declared batch intent');
  const parsed = jobAgentRequestSchema.safeParse(request.input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AppError(
      422,
      'invalid_agent_request',
      `agent request: ${issue?.path.join('.') ?? 'input'} ${issue?.message ?? 'is invalid'}`,
    );
  }
  const input = parsed.data;
  if (Buffer.byteLength(JSON.stringify(input.input ?? null)) > JOB_RUNTIME_LIMITS.agentContextBytes)
    throw new AppError(413, 'agent_context_too_large', 'agent context exceeds 512 KiB');
  const [version] = await tx<
    { intent_steps: IntentSteps; authority: JobAuthority }[]
  >`select v.intent_steps,j.authority from jobs j
    join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
  const slots = input.slots ?? [];
  const slotKeys = new Set(
    slots.map(({ scope, step, item }) => JSON.stringify([scope, step, item])),
  );
  if (slotKeys.size !== slots.length)
    throw new AppError(422, 'invalid_agent_slots', 'agent effect intents must be distinct');
  if (
    slots.some((slot) => {
      const step = version?.intent_steps[slot.step];
      return (
        !step ||
        step.scope !== slot.scope ||
        (!recordWrites.includes(step.operation) &&
          !grantedTools.some(
            (tool) => tool.operation === step.operation && version?.authority[tool.grant],
          ) &&
          !version?.authority.tools.some((tool) => tool.operation === step.operation))
      );
    })
  )
    throw new AppError(
      422,
      'invalid_agent_slots',
      'agent effects must select from declared job intents',
    );
  const action = await reserveJobAction(tx, lease, {
    intent: request.intent,
    operation: { kind: 'agent_call', operation: turnOperation },
    input: request.input,
  });
  if (action.status === 'done' || action.status === 'failed') return action;
  if (action.dispatch_state === 'submitted' && action.dispatch_fence === lease.fence) return action;
  // Only the agent call can restart after fence loss. Its nested effects keep their ledger entries.
  const [saved] = await tx<
    JobAction[]
  >`update job_actions set status='pending',dispatch_state='reserved',
    dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint,dispatch_nonce=null,
    dispatch_at=null,error_code=null,finished_at=null
    where workspace_id=${lease.workspaceId} and id=${action.id} returning *`;
  if (!saved) throw new Error('reserved agent call disappeared');
  return saved;
}

/** What the agent behind an assignment can do everywhere it works (shared-agent-capabilities). */
export type JobAgentCapabilities = Pick<AssignmentCapabilities, 'offer' | 'use'>;

type AgentWorkerOptions = {
  sql: Sql;
  driver: AgentTaskDriver;
  catalog: RuntimeCatalog;
  context: (lease: JobLease) => Promise<JobRuntimeContext>;
  capabilities?: JobAgentCapabilities;
  /** The focus record's context pack, or null when the job may not read it. */
  focus?: (lease: JobLease, recordId: string) => Promise<unknown>;
};
type Run = { lease: JobLease; effectsUntil: Date };
const recordReadTools = [
  {
    name: 'records_get',
    operation: 'records.get',
    description: 'Read one record by object name and ID.',
  },
  {
    name: 'records_query',
    operation: 'records.query',
    description: 'Query an approved object by field key.',
  },
  {
    name: 'records_context',
    operation: 'records.context',
    description:
      "Read a record's context: its values, linked records, current facts, recent events and coming calendar entries.",
  },
  {
    name: 'records_timeline',
    operation: 'records.timeline',
    description:
      "Read a page of a record's timeline, newest first: events, field changes and facts.",
  },
  {
    name: 'events_content',
    operation: 'events.content',
    description:
      "Read an event's text by its ID: one delivered to this job, or any event linked to the job's record.",
  },
] as const;
const recordById = {
  type: 'object',
  required: ['object', 'id'],
  additionalProperties: false,
  properties: { object: { type: 'string' }, id: { type: 'string' } },
};
const readInputs: Record<(typeof recordReadTools)[number]['name'], unknown> = {
  records_get: recordById,
  events_content: recordById,
  records_context: {
    type: 'object',
    required: ['object', 'id'],
    additionalProperties: false,
    properties: {
      object: { type: 'string' },
      id: { type: 'string' },
      tokenBudget: {
        type: 'integer',
        description: `${DEFAULT_TOKEN_BUDGET.toLocaleString('en-US')} by default, ${MAX_TOKEN_BUDGET.toLocaleString('en-US')} at most.`,
      },
    },
  },
  records_timeline: {
    type: 'object',
    required: ['object', 'id'],
    additionalProperties: false,
    properties: {
      object: { type: 'string' },
      id: { type: 'string' },
      types: {
        type: 'array',
        items: { type: 'string', enum: [...TIMELINE_ITEM_KINDS] },
      },
      eventTypes: { type: 'array', items: { type: 'string' } },
      from: { type: 'string' },
      to: { type: 'string' },
      limit: { type: 'integer' },
      cursor: { type: 'string' },
    },
  },
  records_query: {
    type: 'object',
    required: ['object'],
    additionalProperties: false,
    properties: {
      object: { type: 'string' },
      filter: { type: 'object' },
      limit: { type: 'integer' },
      cursor: { type: 'string' },
    },
  },
};
const { $schema: _draft, ...calendarInput } = z.toJSONSchema(calendarQuerySchema, {
  unrepresentable: 'any',
});
/** `get_calendar`, with the MCP tool's name and inputs; offered when the job's grant has `calendar`. */
const calendarTool = {
  kind: 'retainer',
  name: 'get_calendar',
  operation: 'calendar.get' as const,
  description:
    'Read busy intervals and visible meetings for selected members or resource calendars, or for the calendar of the member this job acts for by default. A time can be considered free only when availability coverage is complete for every requested schedule and no interval in availability[].busy overlaps it.',
  inputSchema: calendarInput,
};
/** Offered when the job's grant has an object with a member field. */
const membersTool = {
  kind: 'retainer',
  name: 'list_members',
  operation: 'members' as const,
  description:
    'Names, emails and status of workspace members, for the IDs a member field holds, or of everyone with access when ids is left out. To assign someone, write their ID or email. Never pick between two similar names: end with a question instead.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { ids: { type: 'array', items: { type: 'string' }, maxItems: 100 } },
  },
};
const { $schema: _callDraft, ...callInput } = z.toJSONSchema(jobCallRequestSchema);
/** Offered when the job's grant has `calls` and the plan supplied a slot for it. */
const callTool = {
  kind: 'call',
  grant: 'calls',
  name: 'place_call',
  operation: JOB_CALL_OPERATION,
  description:
    'Have the approved voice agent phone a person, using a supplied intent slot. Done means the phone is ringing, not that anyone answered: end the visit waiting, and the result wakes this job as a call delivery. A calls_busy or call_too_soon refusal means wait and try again later.',
  input: callInput,
} as const;
const { $schema: _whatsappDraft, ...whatsappInput } = z.toJSONSchema(jobWhatsAppRequestSchema);
/** Offered when the job's grant has `messages` and the plan supplied a slot for it. */
const whatsappTool = {
  kind: 'whatsapp',
  grant: 'messages',
  name: 'send_whatsapp_template',
  operation: JOB_WHATSAPP_OPERATION,
  description:
    'Send an approved WhatsApp template to a record using a supplied job intent slot. Use the approved template ID and provide values for all placeholders. A Done action means Twilio accepted the message.',
  input: whatsappInput,
} as const;
const { $schema: _pageLinkDraft, ...pageLinkInput } = z.toJSONSchema(jobPageLinkRequestSchema);
/** Offered when the job's grant has `pages` and the plan supplied a slot for it. */
const pageLinkTool = {
  kind: 'page_link',
  grant: 'pages',
  name: 'create_page_link',
  operation: JOB_PAGE_LINK_OPERATION,
  description:
    'Get the link of an approved page for one record, using a supplied intent slot. Pass record, the ID of the record the page shows, unless the page has no object. Returns the url to put in your message, and data: what the page shows now. It sends nothing. The address stays the same, and the page follows the record.',
  input: pageLinkInput,
} as const;
/** Tools with a grant of their own, beside record writes and extension tools. */
const grantedTools = [callTool, whatsappTool, pageLinkTool];
const historyTool = {
  kind: 'retainer',
  name: 'job_history',
  description:
    'Read another page of this job’s action outcomes. Reuse intent slots already attempted.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { cursor: { type: 'string' } },
  },
};
const mutations = [
  {
    name: 'records_patch',
    operation: 'records.patch',
    description: 'Patch an approved record using a supplied intent slot.',
  },
  {
    name: 'records_upsert',
    operation: 'records.upsert',
    description: 'Write an approved record using a supplied intent slot.',
  },
  {
    name: 'records_remember',
    operation: 'records.remember',
    description:
      'Remember a plain-language fact on a record, such as "prefers mornings", using a supplied intent slot.',
  },
] as const;
const rememberInput = {
  type: 'object',
  required: ['object', 'id', 'text'],
  properties: {
    object: { type: 'string' },
    id: { type: 'string' },
    text: { type: 'string' },
    source: { type: 'string', description: 'The event the fact comes from.' },
  },
};
const recordMutationInput = {
  type: 'object',
  required: ['object', 'values'],
  properties: {
    object: { type: 'string' },
    id: { type: 'string' },
    values: { type: 'object' },
    source: { type: 'string' },
  },
};
export const reservedToolNames = new Set([
  historyTool.name,
  calendarTool.name,
  membersTool.name,
  ...grantedTools.map(({ name }) => name),
  ...recordReadTools.map(({ name }) => name),
  ...mutations.map(({ name }) => name),
]);

function availableTools(
  authority: JobAuthority,
  steps: IntentSteps,
  slots: NonNullable<z.infer<typeof jobAgentRequestSchema>['slots']>,
  extensionTools: InstalledTool[],
  members: boolean,
) {
  const reads = recordReadTools.filter(({ operation }) =>
    authority.records.some((grant) => grant.operation === readGrant(operation)),
  );
  const tools = [
    ...mutations
      .filter((tool) => authority.records.some((grant) => grant.operation === tool.operation))
      .map((tool) => ({
        ...tool,
        input: tool.operation === 'records.remember' ? rememberInput : recordMutationInput,
      })),
    ...grantedTools.filter(({ grant }) => authority[grant]),
    ...extensionTools.flatMap((tool) => {
      if (reservedToolNames.has(tool.name) || !jobToolReady(tool)) return [];
      const grant = authority.tools.find((entry) => matchesJobTool(tool, entry));
      const account = authority.accounts.find(
        (entry) => entry.installationId === tool.installationId,
      );
      if (!grant || !account) return [];
      return [
        {
          name: tool.name,
          operation: tool.name,
          description: `${tool.description} Use the supplied intent slot.`,
          input: tool.inputSchema,
        },
      ];
    }),
  ];
  const effects = tools.flatMap(({ name, operation, description, input }) => {
    const eligible = slots.flatMap((slot, index) =>
      steps[slot.step]?.operation === operation ? [String(index)] : [],
    );
    if (!eligible.length) return [];
    return [
      {
        kind: 'retainer',
        name,
        description,
        inputSchema: {
          type: 'object',
          required: ['slot', 'input'],
          additionalProperties: false,
          properties: {
            slot: { type: 'string', enum: eligible },
            input,
          },
        },
      },
    ];
  });
  return [
    historyTool,
    ...reads.map(({ name, description }) => ({
      kind: 'retainer',
      name,
      description,
      inputSchema: readInputs[name],
    })),
    ...(authority.calendar === true ? [calendarTool] : []),
    ...(members ? [membersTool] : []),
    ...effects,
  ];
}

async function reservedCall(options: AgentWorkerOptions, lease: JobLease, visitDeadline: Date) {
  const [candidate] = await inWorkspace(
    options.sql,
    lease.workspaceId,
    (tx) =>
      tx<
        JobAction[]
      >`select * from job_actions where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
      and dispatch_run_id=${lease.runId} and dispatch_fence=${lease.fence}::bigint
      and kind='agent_call' and status='pending' and dispatch_state='reserved' order by id limit 1`,
  );
  if (!candidate) return;
  const request = jobAgentRequestSchema.parse(candidate.resolved_input);
  const context = request.includeRunContext === false ? null : await options.context(lease);
  // The agent starts with the focus record's context pack beside the run context (§9.1).
  const focus = context?.job.focusRecordId
    ? await options.focus?.(lease, context.job.focusRecordId)
    : undefined;
  await inWorkspace(options.sql, lease.workspaceId, async (tx) => {
    const [data] = await tx<{ authority: JobAuthority; intent_steps: IntentSteps; run: JobRun }[]>`
      select j.authority,v.intent_steps,row_to_json(r) as run from jobs j
      join job_plan_versions v on v.id=j.version_id and v.workspace_id=j.workspace_id
      join job_runs r on r.job_id=j.id and r.id=${lease.runId}
      where j.id=${lease.jobId}`;
    if (!data || visitDeadline.getTime() <= Date.now()) return;
    const action = await submitJobAction(tx, lease, candidate.id);
    if (!action.dispatchGranted || !action.dispatch_nonce) return;
    const outsideContacts = data.authority.fence?.outsideContacts;
    // What other visits, calls and chats already sent them, so a repeat is a choice (§6).
    const sent = data.run.focus_at_claim
      ? await recentSends(tx, [data.run.focus_at_claim], lease.jobId)
      : [];
    const agentInput = z.json().parse({
      context,
      ...(sent.length
        ? { sent: sent.map(({ at, ...rest }) => ({ ...rest, at: at.toISOString() })) }
        : {}),
      ...(outsideContacts?.length ? { outsideContacts } : {}),
      ...(focus ? { focus } : {}),
      input: request.input ?? null,
    });
    if (Buffer.byteLength(JSON.stringify(agentInput)) > JOB_RUNTIME_LIMITS.agentContextBytes) {
      await resolveJobAction(tx, lease.workspaceId, action.id, action.dispatch_nonce, {
        status: 'failed',
        errorCode: 'agent_context_exceeds_512_kib',
      });
      return;
    }
    const parent: JobAgentParent = {
      ...lease,
      kind: 'job',
      mode: 'run',
      actionId: action.id,
      dispatchNonce: action.dispatch_nonce,
    };
    const tools = availableTools(
      data.authority,
      data.intent_steps,
      request.slots ?? [],
      await installedTools(tx, options.catalog),
      readsMembers(await getSchema(tx, lease.workspaceId), data.authority.records),
    );
    // Publishing refuses these names. An extension installed since then still keeps its own.
    const planned = new Set([...reservedToolNames, ...tools.map(({ name }) => name)]);
    const capabilities = ((await options.capabilities?.offer(tx, lease)) ?? []).filter(
      ({ name }) => !planned.has(name),
    );
    const agent = await jobAgent(tx, lease.workspaceId, lease.jobId);
    await createTask(tx, lease.workspaceId, {
      key: `job-action:${action.id}:${lease.fence}`,
      parent,
      mode: 'run',
      state: 'queued',
      request: {
        instructions: agent
          ? joined([
              agentPrompt(
                agent.definition,
                agent.work,
                'email',
                capabilities.some(({ kind }) => kind === 'web_search'),
              ),
              `What to do in this visit:\n${request.instructions}`,
            ])
          : request.instructions,
        input: agentInput,
        output: jobAgentAnswerSchema(request.output),
        tools: ['retainer.read'],
      },
      owner: `job:${lease.jobId}`,
      tools: [...tools, ...capabilities],
      extensionTools: {},
      baseSystemPrompt: [
        'Work on this job for one bounded visit. Use only the offered tools and intent slots.',
        'This is a visit between conversations, and nobody is waiting on the line. An action succeeded only when it returns ok: true. Otherwise its error says why, and whether it may already have happened.',
        'An Unknown send may have happened. Do not repeat it or use a new slot to send it again.',
        ...(capabilities.length
          ? [
              `These are your capabilities, the same ones you have in calls and chats, and they take no slot: ${capabilities.map(({ name }) => name).join(', ')}.`,
            ]
          : []),
        ...(sent.length
          ? [
              'sent lists messages and calls already started for this person elsewhere. Repeat one only when they asked or prefer it.',
            ]
          : []),
        ...(outsideContacts?.length
          ? [
              'outsideContacts lists additional approved email recipients. Use their exact email addresses, never a record ID. Start a new thread for new outside recipients. Read and answer only your own threads with them.',
            ]
          : []),
        'When expecting a reply, rely on the incoming message to wake the job. Choose a later fallback instead of checking repeatedly.',
      ].join('\n'),
      expiresAt: visitDeadline,
      cause: data.run.cause,
      causeDepth: data.run.cause_depth,
    });
  });
}

/** A freshly fenced agent task runs using the existing agent turn and settles the pending action. */
export function jobAgentWorker(options: AgentWorkerOptions) {
  return async (run: Run, signal: AbortSignal) => {
    const { lease } = run;
    const effectsUntil = run.effectsUntil.getTime();
    const available = effectsUntil - Date.now();
    if (available <= 0) return;

    // Preserve the usual reserves, but leave room for a visit on short leases.
    const short = available <= visitStartWindowMs;
    const reportMargin = short ? Math.ceil(available / 4) : visitReportMarginMs;
    const startWindow = short ? Math.ceil(available / 2) : visitStartWindowMs;
    const visitDeadline = new Date(effectsUntil - reportMargin);
    const pollInterval = short
      ? Math.min(workerInterval, Math.max(1, Math.floor(available / 10)))
      : workerInterval;

    while (!signal.aborted && effectsUntil - Date.now() > startWindow) {
      await reservedCall(options, lease, visitDeadline);
      const delivery = await inWorkspace(options.sql, lease.workspaceId, async (tx) => {
        const [pending] = await tx`select 1 from job_actions where job_id=${lease.jobId}
          and dispatch_run_id=${lease.runId} and dispatch_fence=${lease.fence}::bigint
          and kind='agent_call' and status='pending' and dispatch_state='submitted'`;
        if (!pending) return undefined;
        const [task] = await tx<{ session_id: string }[]>`
          select t.session_id from agent_tasks t join job_actions a
            on a.workspace_id=t.workspace_id and a.id=t.job_action_id and a.dispatch_nonce=t.job_dispatch_nonce
          where t.workspace_id=${lease.workspaceId} and a.job_id=${lease.jobId}
            and t.job_run_id=${lease.runId} and t.job_fence=${lease.fence}::bigint
            and t.caller_kind='job' and a.status='pending' and t.expires_at>clock_timestamp()
            and ((t.state='queued' and t.available_at<=clock_timestamp()) or
              (t.state='running' and t.lease_until<=clock_timestamp()))
          order by t.available_at,t.session_id limit 1`;
        if (!task) return undefined;
        await admitJob(tx, lease);
        const started = await deliverTask(tx, task.session_id, 'job');
        return started && { sessionId: task.session_id, jobToken: started.jobToken };
      });
      if (delivery && !signal.aborted)
        await options.driver.deliver(delivery).catch(() => {
          // The existing task delivery lease makes a transient refusal recoverable.
        });
      await delay(pollInterval, undefined, { signal }).catch((error) => {
        if (!signal.aborted) throw error;
      });
    }
  };
}

/**
 * The focus record's context pack for the agent's input (§9.1), or null when
 * the job's grant may not read the record's object.
 */
export function jobFocusContext(sql: Sql, broker: Pick<JobActionBroker, 'read'>) {
  return async (lease: JobLease, recordId: string) => {
    const object = await inWorkspace(sql, lease.workspaceId, async (tx) => {
      const [row] = await tx<{ object_type_id: string }[]>`select object_type_id from records
        where workspace_id=${lease.workspaceId} and id=${recordId}`;
      return (
        row && (await getSchema(tx, lease.workspaceId)).objectsById.get(row.object_type_id)?.name
      );
    });
    if (!object) return null;
    try {
      return await broker.read(lease, {
        operation: 'records.context',
        args: { object, id: recordId },
      });
    } catch (error) {
      if (error instanceof AppError && error.status === 403) return null;
      throw error;
    }
  };
}

/** A model chooses a slot. Only the plan supplies its logical intent and operation. */
export function jobAgentTool(
  sql: Sql,
  broker: JobActionBroker,
  capabilities?: JobAgentCapabilities,
) {
  return async (
    binding: AgentBinding,
    name: string,
    input: unknown,
  ): Promise<RetainerToolResult | { pending: true }> => {
    if (binding.task?.kind !== 'job')
      throw new AppError(403, 'forbidden', 'a job agent turn is required');
    const parent = binding.task;
    const lease = jobAgentLease(parent);
    const guard = (tx: Tx) => admitAgentTurn(tx, binding);
    if (name === historyTool.name)
      return {
        ok: true,
        output: await broker.read(
          lease,
          { operation: 'history', args: z.record(z.string(), z.json()).parse(input) },
          guard,
        ),
      };
    const read =
      [calendarTool, membersTool].find((tool) => tool.name === name) ??
      recordReadTools.find((tool) => tool.name === name);
    if (read)
      return {
        ok: true,
        output: await broker.read(
          lease,
          { operation: read.operation, args: z.record(z.string(), z.json()).parse(input) },
          guard,
        ),
      };
    const mutation = mutations.find((tool) => tool.name === name);
    const granted = grantedTools.find((tool) => tool.name === name);
    // The names of the plan's own tools are never capabilities.
    const versionId =
      capabilities &&
      !mutation &&
      !granted &&
      (await offeredVersion(sql, binding, parent, name, guard));
    if (capabilities && versionId) {
      const used = await capabilities.use(lease, { name, versionId }, input, guard);
      return 'output' in used ? { ok: true, output: used.output } : settle(used.effect);
    }
    const operation = mutation?.operation ?? granted?.operation ?? name;
    const selected = slotRequest.parse(input);
    const intent = await inWorkspace(sql, lease.workspaceId, async (tx) => {
      const { action, grant } = await admitJobAgentParent(tx, parent);
      await guard(tx);
      if (
        !mutation &&
        !(granted
          ? grant.authority[granted.grant]
          : grant.authority.tools.some((tool) => tool.operation === operation))
      )
        throw new AppError(403, 'job_tool_unavailable', 'the job agent tool is unavailable');
      const request = jobAgentRequestSchema.parse(action.resolved_input);
      const slot = /^\d+$/.test(selected.slot) ? request.slots?.[Number(selected.slot)] : undefined;
      const [version] = await tx<{ intent_steps: IntentSteps }[]>`select v.intent_steps from jobs j
        join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id where j.id=${lease.jobId}`;
      if (!slot || version?.intent_steps[slot.step]?.operation !== operation)
        throw new AppError(
          403,
          'job_slot_forbidden',
          'select an approved intent slot for this tool',
        );
      return slot;
    });
    let outcome = await broker.invoke(
      lease,
      {
        intent,
        kind: mutation ? 'record_write' : (granted?.kind ?? 'tool'),
        operation,
        input: selected.input,
      },
      guard,
    );
    if (outcome.status === 'pending') outcome = await broker.poll(lease, outcome.actionId, guard);
    return settle(outcome);
  };
}

/** The agent version this turn's tool was offered from, when the tool is a capability. */
function offeredVersion(
  sql: Sql,
  binding: AgentBinding,
  parent: JobAgentParent,
  name: string,
  guard: (tx: Tx) => Promise<void>,
) {
  return inWorkspace(sql, parent.workspaceId, async (tx) => {
    await admitJobAgentParent(tx, parent);
    await guard(tx);
    const [tool] = await tx<{ version: string | null }[]>`select tool->>'versionId' as version
      from agent_sessions s cross join lateral jsonb_array_elements(s.tools) tool
      where s.workspace_id=${parent.workspaceId} and s.id=${binding.sessionId}
        and tool->>'name'=${name}`;
    return tool?.version;
  });
}

async function settle(outcome: JobActionResult): Promise<RetainerToolResult | { pending: true }> {
  if (outcome.status === 'pending') {
    await delay(workerInterval);
    return { pending: true };
  }
  if (outcome.status === 'done') return { ok: true, output: outcome.result ?? null };
  return {
    ok: false,
    error: {
      code: outcome.errorCode ?? 'job_effect_failed',
      message:
        outcome.status === 'unknown'
          ? 'The effect may already have happened. Keep this slot and report the uncertainty.'
          : outcome.errorCode === 'channel_off'
            ? 'A person turned this channel off for the automation, so nothing was sent. Do not retry it. Use another channel you have, or end the visit waiting.'
            : 'The job could not apply this effect.',
    },
  };
}
