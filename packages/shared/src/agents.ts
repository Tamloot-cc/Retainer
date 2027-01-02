import { z } from 'zod';
import { reviewAnswerOptionSchema } from './job-answers.js';
import { JOB_RUNTIME_LIMITS } from './job-runtime.js';
import {
  JOB_NAME_MAX,
  JOB_SEND_GAP_HOURS_MAX,
  JOB_SWEEP_MAX_STARTS,
  jobRecordFilter,
  jobReenter,
} from './jobs-api.js';
import type { CustomerOutcome } from './voice-agents.js';
import type { WhatsAppDeliveryStatus, WhatsAppTemplate } from './whatsapp-templates.js';

/**
 * Agents of the rebuild (docs/specs/agents-rebuild-step-1.md): an agent is
 * instructions, tools and a mailbox; an assignment is one piece of work it
 * carries until it finishes; a run is one bounded turn of the model.
 */

export const AGENT_INSTRUCTIONS_MAX = 200_000;
export const AGENT_NOTES_MAX = 20_000;
export const AGENT_TEXT_MAX = 8000;

/** What records look like here. Every agent has it, whether or not its tools list it. */
export const AGENT_SCHEMA_TOOL = 'describe_schema';
/** Tools a definition can list. Every agent also has the assignment tools below. */
export const AGENT_READ_TOOLS = [
  AGENT_SCHEMA_TOOL,
  'search',
  'query_records',
  'get_context',
  'get_timeline',
  'get_event_content',
  'get_calendar',
  'get_record',
  'aggregate_records',
  'list_members',
  'list_views',
  'get_guide',
] as const;
export const AGENT_WRITE_TOOLS = [
  'upsert_record',
  'upsert_records',
  'remember',
  'log_event',
  'link_event',
] as const;
export const AGENT_EMAIL_TOOLS = ['email_send', 'email_reply'] as const;
export const AGENT_WHATSAPP_TOOLS = ['whatsapp_send', 'whatsapp_template_send'] as const;
export type AgentWhatsAppTool = (typeof AGENT_WHATSAPP_TOOLS)[number];
/** What an agent with a WhatsApp number can look up, whether or not its tools list it. */
export const AGENT_WHATSAPP_INFO = 'whatsapp_info';
/** Makes the address of a published page. */
export const AGENT_PAGE_LINK = 'page_link';
/** Places a call. It ends the run, which goes on once the call is over. */
export const AGENT_PHONE_CALL = 'phone_call';
/** What writes or calls people. */
export const AGENT_SEND_TOOLS = [
  ...AGENT_EMAIL_TOOLS,
  ...AGENT_WHATSAPP_TOOLS,
  AGENT_PHONE_CALL,
] as const;
/** Whether an agent's code calls one of these tools through `ctx`, whatever its definition lists. */
export const agentCodeUses = (code: string | undefined, ...tools: string[]) =>
  !!code && new RegExp(`\\bctx\\s*\\.\\s*(${tools.join('|')})\\b`).test(code);
/** The record tools a call may use. A new tool is not offered on calls until it is listed here. */
export const AGENT_PHONE_RECORD_TOOLS = [
  AGENT_SCHEMA_TOOL,
  'search',
  'query_records',
  'get_context',
  'get_timeline',
  'get_event_content',
  'get_calendar',
  'upsert_record',
  'remember',
  'log_event',
  'link_event',
] as const satisfies readonly (
  | (typeof AGENT_READ_TOOLS)[number]
  | (typeof AGENT_WRITE_TOOLS)[number]
)[];
export const AGENT_WEB_TOOLS = ['web_search', 'web_fetch'] as const;
export const AGENT_RUN_SECONDS = 840;
export const AGENT_CATALOG_TOOLS = [
  ...AGENT_WEB_TOOLS,
  ...AGENT_READ_TOOLS,
  ...AGENT_WRITE_TOOLS,
  ...AGENT_EMAIL_TOOLS,
  ...AGENT_WHATSAPP_TOOLS,
  AGENT_PAGE_LINK,
  AGENT_PHONE_CALL,
] as const;
export type AgentCatalogTool = (typeof AGENT_CATALOG_TOOLS)[number];

export const AGENT_ENDING_TOOLS = ['wait', 'ask', 'finish', AGENT_PHONE_CALL] as const;
export type AgentEndingTool = (typeof AGENT_ENDING_TOOLS)[number];
export const AGENT_ASSIGNMENT_TOOLS = [
  'notes_update',
  'post_update',
  'wakeup_set',
  'wakeup_cancel',
  'watch_set',
  'watch_cancel',
  'history_read',
  'assignment_message',
  'action_resolve',
  'call_brief_update',
  ...AGENT_ENDING_TOOLS,
] as const;
export type AgentAssignmentTool = (typeof AGENT_ASSIGNMENT_TOOLS)[number];
/** What an agent with a phone number keeps for whoever answers. It needs no place in `tools`. */
export const AGENT_CALL_BRIEF = 'call_brief_update';

export const AGENT_MAIL_PROVIDERS = ['resend_inbox'] as const;
export type AgentMailProvider = (typeof AGENT_MAIL_PROVIDERS)[number];

export const agentLimitsSchema = z.strictObject({
  days: z.int().positive().max(36500).describe('How many days an assignment may stay open.'),
  runs: z.int().positive().max(100_000).describe('How many runs an assignment may take.'),
  sends: z.int().nonnegative().max(100_000).describe('How many messages an assignment may send.'),
  modelUsd: z
    .number()
    .positive()
    .max(10_000)
    .describe('What the model may cost over one assignment, in US dollars.'),
});
export type AgentLimits = z.infer<typeof agentLimitsSchema>;

/** Names of functions, extension tools and triggers, as a model's tool call takes them. */
export const AGENT_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export type AgentToolEffect = 'read' | 'write' | 'send';
/** The names `ctx` uses for its values and its model step, so no tool can take them. */
export const AGENT_CTX_NAMES = ['assignment', 'now', 'timeZone', 'model', 'then'] as const;

export const agentExtensionToolSchema = z.strictObject({
  installationId: z.uuid(),
  name: z.string().regex(AGENT_TOOL_NAME).describe('The installed tool, as capabilities list it.'),
  connectionId: z
    .uuid()
    .optional()
    .describe('For a tool on a member’s account: that connection. Only its owner can add it.'),
  codeOnly: z
    .boolean()
    .optional()
    .describe('Code can call it through ctx, and the model is not offered it.'),
});
export type AgentExtensionTool = z.infer<typeof agentExtensionToolSchema>;

const triggerText = z.string().trim().min(1).max(AGENT_TEXT_MAX);
export const agentTriggerSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('record_change'),
    objectTypeId: z.uuid().describe('A record type’s ID, from the agent capabilities.'),
    operation: z.enum(['create', 'update']),
    fieldKey: z
      .string()
      .min(1)
      .optional()
      .describe(
        'With update: only when this field changes. Its key, from the agent capabilities, not its name.',
      ),
    enteredValue: z
      .union([z.string(), z.number(), z.boolean(), z.null()])
      .optional()
      .describe('With fieldKey: only when the field changes to this value.'),
    filter: jobRecordFilter.optional(),
  }),
  z.strictObject({
    kind: z.literal('schedule'),
    cron: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe('Five cron fields, in the workspace’s time zone.'),
    records: z
      .strictObject({
        objectTypeId: z.uuid(),
        filter: jobRecordFilter.optional(),
        reenter: jobReenter,
        maxStarts: z.int().min(1).max(JOB_SWEEP_MAX_STARTS).optional(),
      })
      .optional()
      .describe('Start once for each matching record.'),
  }),
  z.strictObject({ kind: z.literal('email') }),
  z.strictObject({ kind: z.literal('whatsapp') }),
  z.strictObject({ kind: z.literal('phone') }),
]);
export type AgentTriggerSource = z.infer<typeof agentTriggerSourceSchema>;

export const agentTriggerActionSchema = z.union([
  z.strictObject({
    start: z.strictObject({ goal: triggerText, instructions: triggerText.optional() }),
  }),
  z.strictObject({
    routine: z.string().regex(AGENT_TOOL_NAME).describe('A routine the code exports.'),
    goal: triggerText.optional(),
  }),
]);
export const agentTriggerSchema = z.strictObject({
  name: z.string().regex(AGENT_TOOL_NAME),
  on: agentTriggerSourceSchema,
  do: agentTriggerActionSchema,
  key: z
    .enum(['record', 'trigger'])
    .optional()
    .describe(
      'record: one live assignment per record, woken instead of started again. trigger: one standing assignment that each tick of a schedule without records wakes.',
    ),
});
export type AgentTrigger = z.infer<typeof agentTriggerSchema>;

/** What a call brings the speaker, from `phone_call` and `call_brief_update`. */
export const AGENT_CALL_BRIEF_MAX = 4000;

export const agentPhoneSchema = z.strictObject({
  numberId: z
    .uuid()
    .toLowerCase()
    .describe(
      'A number of the workspace, from the agent capabilities. An operator assigns numbers.',
    ),
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(12_000)
    .describe(
      'How to speak on a call, and what to do with a stranger. The speaker does not see the agent’s own instructions.',
    ),
  toolInstructions: z
    .string()
    .trim()
    .min(1)
    .max(12000)
    .optional()
    .describe(
      'Complete phone tool policy, including permissions and required checks. Replaces the speaking instructions for the backend only. Defaults to the same instructions.',
    ),
  greeting: z.string().trim().min(1).max(1000).describe('The first words of an incoming call.'),
  language: z.string().trim().min(1).max(100),
  voice: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe('One of the voices of the agent capabilities. Default: the installation’s.'),
  tools: z
    .array(z.string().regex(AGENT_TOOL_NAME))
    .max(30)
    .refine((tools) => new Set(tools).size === tools.length, 'list each tool once')
    .optional()
    .describe(
      'What the speaker can use during a call: built-in reads and writes, extension tools, and functions of the code. Default none.',
    ),
  maxSeconds: z.int().min(1).max(600).optional().describe('Default 600.'),
  silenceSeconds: z
    .int()
    .min(1)
    .max(60)
    .optional()
    .describe('Hangs up after this much silence. Default 60.'),
  record: z.boolean().optional().describe('Keep a recording. Default true.'),
});
export type AgentPhone = z.infer<typeof agentPhoneSchema>;

export const AGENT_ACTION_LABEL_MAX = 60;
/** The button that starts an agent from a record of one type. */
export const agentRecordActionSchema = z.strictObject({
  objectTypeId: z.uuid().toLowerCase().describe('A record type’s ID, from the agent capabilities.'),
  label: z
    .string()
    .trim()
    .min(1)
    .max(AGENT_ACTION_LABEL_MAX)
    .describe('What the button says, such as "Start follow-up".'),
  goal: triggerText.describe('The goal it starts with. The person can change it first.'),
});
export type AgentRecordAction = z.infer<typeof agentRecordActionSchema>;

const agentDefinitionShape = z.strictObject({
  instructions: z.string().trim().min(1).max(AGENT_INSTRUCTIONS_MAX),
  tools: z
    .array(z.enum(AGENT_CATALOG_TOOLS))
    .max(AGENT_CATALOG_TOOLS.length)
    .refine((tools) => new Set(tools).size === tools.length, 'list each tool once'),
  channels: z.strictObject({
    email: z
      .strictObject({
        provider: z.enum(AGENT_MAIL_PROVIDERS),
        accountId: z
          .uuid()
          .describe(
            'Installation ID of the workspace Resend Inbox. A workspace admin must enable the extension first.',
          ),
      })
      .optional(),
    whatsapp: z
      .strictObject({
        numberId: z
          .uuid()
          .toLowerCase()
          .describe(
            'A number of the workspace with WhatsApp on, from the agent capabilities. An operator assigns numbers.',
          ),
      })
      .optional(),
    phone: agentPhoneSchema.optional(),
  }),
  limits: agentLimitsSchema,
  stop: z
    .strictObject({ objectTypeId: z.uuid(), filter: jobRecordFilter })
    .optional()
    .describe('An assignment stops when its `about` record matches this filter.'),
  sendGapHours: z.int().min(1).max(JOB_SEND_GAP_HOURS_MAX).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  code: z
    .string()
    .min(1)
    .refine(
      (code) => new TextEncoder().encode(code).length <= JOB_RUNTIME_LIMITS.sourceBytes,
      'code is at most 512 KiB',
    )
    .optional()
    .describe('One TypeScript file exporting tools, routines and context (get_guide "agents").'),
  extensionTools: z.array(agentExtensionToolSchema).max(40).optional(),
  triggers: z.array(agentTriggerSchema).max(20).optional(),
  recordAction: agentRecordActionSchema
    .optional()
    .describe('A button on every record of one type that starts this agent on it.'),
  recordsOnlyMembers: z
    .array(z.string().min(1).max(200))
    .max(50)
    .refine((members) => new Set(members).size === members.length, 'list each member once')
    .optional()
    .describe(
      'IDs of members whose schedule is only what Retainer’s records say. Their connected calendars are left out when the agent reads the calendar and when it books.',
    ),
});

/** Names that extension tools and an agent's own functions cannot have. */
export const AGENT_RESERVED_NAMES: readonly string[] = [
  ...AGENT_CATALOG_TOOLS,
  ...AGENT_ASSIGNMENT_TOOLS,
  ...AGENT_CTX_NAMES,
  AGENT_WHATSAPP_INFO,
  'assignment_start',
];

/** What the parts of a definition need of each other (agents-rebuild-step-2 §4). */
const definitionSchema = (stored: boolean) =>
  agentDefinitionShape.superRefine((definition, ctx) => {
    const problem = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    // Immutable versions keep names accepted at save time, even as the catalog grows.
    const taken = new Set<string>(stored ? definition.tools : AGENT_RESERVED_NAMES);
    const accounts = new Map<string, string | undefined>();
    for (const [index, tool] of (definition.extensionTools ?? []).entries()) {
      if (taken.has(tool.name))
        problem(['extensionTools', index, 'name'], `${tool.name} is listed already or is built in`);
      taken.add(tool.name);
      if (
        accounts.has(tool.installationId) &&
        accounts.get(tool.installationId) !== tool.connectionId
      )
        problem(
          ['extensionTools', index, 'connectionId'],
          'an agent uses one account per extension: give its tools the same connectionId',
        );
      accounts.set(tool.installationId, tool.connectionId);
    }
    const names = new Set<string>();
    let email = false;
    for (const [index, trigger] of (definition.triggers ?? []).entries()) {
      const at = (...path: string[]) => ['triggers', index, ...path];
      if (names.has(trigger.name)) problem(at('name'), 'each trigger needs its own name');
      names.add(trigger.name);
      if ('routine' in trigger.do && !definition.code)
        problem(at('do', 'routine'), 'a routine needs code that exports it');
      if (trigger.on.kind === 'email') {
        if (email) problem(at('on'), 'an agent has one email trigger');
        email = true;
        if (!definition.channels.email)
          problem(at('on'), 'an email trigger needs a mailbox: set channels.email');
      }
      if (trigger.on.kind === 'whatsapp') {
        if (!definition.channels.whatsapp)
          problem(at('on'), 'a WhatsApp trigger needs a number: set channels.whatsapp');
        if (!('start' in trigger.do))
          problem(at('do'), 'a WhatsApp trigger starts an assignment: use start, not a routine');
        if (trigger.key) problem(at('key'), 'a WhatsApp trigger takes no key');
      }
      if (trigger.on.kind === 'phone') {
        if (!definition.channels.phone)
          problem(at('on'), 'a phone trigger needs a number: set channels.phone');
        if (!('start' in trigger.do))
          problem(at('do'), 'a phone trigger starts an assignment: use start, not a routine');
        if (trigger.key) problem(at('key'), 'a phone trigger takes no key');
      }
      if (trigger.on.kind === 'record_change') {
        if (trigger.on.fieldKey && trigger.on.operation === 'create')
          problem(at('on', 'fieldKey'), 'fieldKey is for update');
        if (trigger.on.enteredValue !== undefined && !trigger.on.fieldKey)
          problem(at('on', 'enteredValue'), 'enteredValue needs fieldKey');
      }
      const records =
        trigger.on.kind === 'record_change' ||
        (trigger.on.kind === 'schedule' && trigger.on.records !== undefined);
      if (trigger.key === 'record' && !records)
        problem(at('key'), 'key "record" needs a trigger that is about a record');
      if (trigger.key === 'trigger' && (trigger.on.kind !== 'schedule' || records))
        problem(at('key'), 'key "trigger" is for a schedule without records');
    }
  });
export const agentDefinitionSchema = definitionSchema(false);
export const storedAgentDefinitionSchema = definitionSchema(true);
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;

const agentName = z.string().trim().min(1).max(JOB_NAME_MAX);
const agentDescription = z.string().trim().max(1000);
const idempotencyKey = z.string().trim().min(1).max(200);
const text = z.string().trim().min(1).max(AGENT_TEXT_MAX);
const email = z.email().max(320);
const e164 = z.e164('use the full international number, such as +14155550100');

export const createAgentSchema = z.strictObject({
  name: agentName,
  description: agentDescription.optional(),
  definition: agentDefinitionSchema,
});
export type CreateAgentInput = z.infer<typeof createAgentSchema>;

export const saveAgentVersionSchema = z.strictObject({
  name: agentName.optional(),
  description: agentDescription.optional(),
  definition: agentDefinitionSchema,
});
export type SaveAgentVersionInput = z.infer<typeof saveAgentVersionSchema>;

export const agentStateSchema = z.strictObject({ state: z.enum(['on', 'paused', 'archived']) });
export type AgentState = 'draft' | z.infer<typeof agentStateSchema>['state'];

export const startAssignmentSchema = z.strictObject({
  goal: text,
  instructions: text.optional(),
  about: z.uuid().optional().describe('The record the assignment is about.'),
  key: z
    .literal('record')
    .optional()
    .describe('Keeps one live assignment per agent and `about` record.'),
  idempotencyKey,
});
export type StartAssignmentInput = z.infer<typeof startAssignmentSchema>;

export const agentMessageSchema = z.strictObject({ text, idempotencyKey });
export type AgentMessageInput = z.infer<typeof agentMessageSchema>;

export const answerQuestionSchema = z.union([
  z.strictObject({ text }),
  z.strictObject({ option: z.string().min(1).max(1000) }),
]);
export type AnswerQuestionInput = z.infer<typeof answerQuestionSchema>;

export const resolveActionSchema = z.strictObject({
  outcome: z
    .enum(['done', 'not_done', 'dropped'])
    .describe('It arrived, it did not, or the stuck call is dropped.'),
  note: z.string().trim().max(2000).optional(),
});
export type ResolveActionInput = z.infer<typeof resolveActionSchema>;

export const AGENT_CHANNELS = ['email', 'whatsapp', 'phone'] as const;
export type AgentChannel = (typeof AGENT_CHANNELS)[number];

/** What a test pretends came in. A real email of the mailbox can be named instead. */
export const agentTestIncomingSchema = z
  .strictObject({
    channel: z.enum(AGENT_CHANNELS),
    eventId: z
      .uuid()
      .optional()
      .describe('Email: one this agent’s mailbox received, instead of from, subject and text.'),
    from: z
      .string()
      .trim()
      .max(320)
      .optional()
      .describe('An email address, or a phone number such as +14155550100.'),
    subject: z
      .string()
      .trim()
      .max(500)
      .regex(/^[^\r\n]*$/)
      .optional()
      .describe('Email.'),
    text: text.optional().describe('Email and WhatsApp: what the person wrote.'),
    turns: z
      .array(z.strictObject({ role: z.enum(['customer', 'agent']), text: text.max(8000) }))
      .min(1)
      .max(250)
      .optional()
      .describe('Phone: what was said on a call that has ended, in order.'),
    trigger: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe('One of the channel’s triggers, by name. Needed when there are several.'),
    goal: text.optional().describe('Needed when no trigger answers the channel.'),
  })
  .superRefine((input, context) => {
    const { channel, eventId, from } = input;
    const named = channel === 'email' && eventId !== undefined;
    const needs = named
      ? (['eventId'] as const)
      : channel === 'email'
        ? (['from', 'subject', 'text'] as const)
        : channel === 'whatsapp'
          ? (['from', 'text'] as const)
          : (['from', 'turns'] as const);
    const sample = `An ${channel === 'email' ? 'email' : `incoming ${channel}`} sample takes ${needs.join(', ')}`;
    for (const field of ['eventId', 'from', 'subject', 'text', 'turns'] as const) {
      const wanted = (needs as readonly string[]).includes(field);
      if (wanted === (input[field] !== undefined)) continue;
      context.addIssue({
        code: 'custom',
        path: [field],
        message: `${sample}${channel === 'email' && !named ? ', or only eventId' : ''}.`,
      });
    }
    if (from === undefined || named) return;
    const known = channel === 'email' ? email.safeParse(from) : e164.safeParse(from);
    if (!known.success)
      context.addIssue({
        code: 'custom',
        path: ['from'],
        message:
          channel === 'email'
            ? 'from must be an email address'
            : 'use the full international number, such as +14155550100',
      });
  });
export type AgentTestIncoming = z.infer<typeof agentTestIncomingSchema>;

/** A test of one version on one sample: `goal`, `trigger` or `incoming`. */
export const testAgentSchema = z
  .strictObject({
    versionId: z
      .uuid()
      .describe('The version that would run: the one a save returned, once it passed its check.'),
    idempotencyKey,
    goal: text.optional().describe('Sample 1: work a person would start by hand.'),
    instructions: text.optional().describe('With goal.'),
    trigger: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe('Sample 2: a record change or schedule trigger, by name.'),
    about: z
      .uuid()
      .optional()
      .describe(
        'A record. With goal: what the work is about. With trigger: the record that changed, or one the schedule goes over.',
      ),
    incoming: agentTestIncomingSchema
      .optional()
      .describe('Sample 3: an email, a WhatsApp message or a call that ended.'),
  })
  .superRefine((input, context) => {
    const samples = [input.goal, input.trigger, input.incoming].filter((s) => s !== undefined);
    if (samples.length !== 1)
      context.addIssue({ code: 'custom', message: 'Give exactly one of goal, trigger, incoming.' });
    if (input.instructions !== undefined && input.goal === undefined)
      context.addIssue({
        code: 'custom',
        path: ['instructions'],
        message: 'instructions goes with goal. A trigger has its own.',
      });
    if (input.about !== undefined && input.incoming !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['about'],
        message: 'An incoming sample is about whoever it is from. Leave about out.',
      });
  });
export type TestAgentInput = z.infer<typeof testAgentSchema>;

/** `ctx.assignment_start`: more work for this same agent. */
export const assignmentStartInputSchema = z
  .strictObject({
    goal: text,
    instructions: text.optional(),
    about: z.uuid().optional(),
    key: z.literal('record').optional(),
  })
  .refine((input) => !input.key || input.about, 'key "record" needs about');
export type AssignmentStartInput = z.infer<typeof assignmentStartInputSchema>;

// The tools every assignment has (§6.2).

const reason = z.string().trim().min(1).max(500);

export const emailSendInputSchema = z.strictObject({
  to: z.array(email).length(1),
  subject: z
    .string()
    .min(1)
    .max(500)
    .regex(/^[^\r\n]*$/),
  text: z.string().min(1).max(50_000),
  html: z.string().min(1).max(200_000).optional(),
});
export type EmailSendInput = z.infer<typeof emailSendInputSchema>;

export const emailReplyInputSchema = z.strictObject({
  replyTo: z
    .uuid()
    .describe('The email being answered: its event ID, or the reply reference in its text.'),
  text: z.string().min(1).max(50_000),
});
export type EmailReplyInput = z.infer<typeof emailReplyInputSchema>;

/** The most characters one WhatsApp text may have: Twilio's limit. */
export const AGENT_WHATSAPP_TEXT_MAX = 1600;

export const whatsappSendInputSchema = z.strictObject({
  to: e164.describe('The person’s number in international form, such as +14155550100.'),
  text: z.string().trim().min(1).max(AGENT_WHATSAPP_TEXT_MAX),
});

export const whatsappTemplateSendInputSchema = z.strictObject({
  to: e164.describe('The person’s number in international form, such as +14155550100.'),
  templateId: z.uuid().describe('A template’s ID, from the context or whatsapp_info.'),
  variables: z
    .record(z.string(), z.string())
    .describe('A value for every variable of the template, by its key. {} when it has none.'),
});

export const whatsappInfoInputSchema = z.strictObject({
  to: e164
    .optional()
    .describe('Also tell whether free text can be sent to this number, and who owns the chat.'),
});

export const pageLinkInputSchema = z.strictObject({
  page: z.uuid().describe('A published page’s ID.'),
  record: z
    .uuid()
    .optional()
    .describe('The record it is for. Needed when the page is filled from a record.'),
});

export const AGENT_HISTORY_KINDS = ['event', 'message', 'action'] as const;

export const assignmentToolInputs = {
  post_update: z.strictObject({ text: z.string().trim().min(1).max(4000) }),
  notes_update: z.strictObject({
    notes: z.string().max(AGENT_NOTES_MAX).describe('The whole text of the notes.'),
  }),
  wakeup_set: z.union([
    z.strictObject({ at: z.iso.datetime({ offset: true }), reason }),
    z.strictObject({ inMinutes: z.int().min(1).max(525_600), reason }),
  ]),
  wakeup_cancel: z.strictObject({ id: z.uuid() }),
  watch_set: z.strictObject({
    recordId: z.uuid(),
    condition: jobRecordFilter.optional(),
    reason,
  }),
  watch_cancel: z.strictObject({ id: z.uuid() }),
  history_read: z.strictObject({
    before: z.string().min(1).max(200).optional(),
    kinds: z.array(z.enum(AGENT_HISTORY_KINDS)).min(1).max(3).optional(),
    limit: z.int().min(1).max(100).optional(),
    tools: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(20)
      .optional()
      .describe('Only the actions of these tools, those that code called as well.'),
    /** Reads what was said on this call instead. */
    callId: z.uuid().optional(),
  }),
  assignment_message: z.strictObject({ assignmentId: z.uuid(), text }),
  action_resolve: z.strictObject({
    actionId: z.uuid(),
    outcome: z.enum(['done', 'not_done']),
    evidence: z.string().trim().min(1).max(2000),
  }),
  call_brief_update: z.strictObject({
    text: z
      .string()
      .trim()
      .max(AGENT_CALL_BRIEF_MAX)
      .describe('The whole brief: where things stand, for whoever answers if they call.'),
  }),
  wait: z.strictObject({
    for: z.enum(['wakeup', 'watch', 'reply', 'answer', 'routine', 'call']),
    note: z.string().trim().min(1).max(4000),
  }),
  ask: z.strictObject({
    question: z.string().trim().min(1).max(4000),
    options: z.array(reviewAnswerOptionSchema).min(1).max(20).optional(),
    to: z.uuid().optional().describe('A workspace member. Default: who started the assignment.'),
  }),
  finish: z.strictObject({ outcome: z.string().trim().min(1).max(4000) }),
  phone_call: z.strictObject({
    to: e164.describe('The person’s number in international form, such as +14155550100.'),
    brief: z
      .string()
      .trim()
      .min(1)
      .max(AGENT_CALL_BRIEF_MAX)
      .describe('Whom to ask for, what the call is for, and all the speaker needs to know.'),
    opening: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .describe('The first words, once the person has answered.'),
  }),
} as const satisfies Record<AgentAssignmentTool, z.ZodType>;

export type AgentEnding =
  | ({ kind: 'wait' } & z.infer<(typeof assignmentToolInputs)['wait']>)
  | ({ kind: 'ask' } & z.infer<(typeof assignmentToolInputs)['ask']>)
  | ({ kind: 'finish' } & z.infer<(typeof assignmentToolInputs)['finish']>)
  | ({ kind: 'phone_call' } & z.infer<(typeof assignmentToolInputs)['phone_call']>);

/** What a refused tool call returns to the model (§6.3). The loop goes on. */
export type AgentToolError = { code: string; message: string; fix: string };

// What the web app, the SDK and an agent read.

export type AgentSummary = {
  id: string;
  name: string;
  description: string | null;
  state: AgentState;
  pausedReason: string | null;
  versionId: string | null;
  versionNumber: number | null;
  /** Live assignments. A routine is one its own code runs. */
  live: { work: number; routines: number };
  /** Assignments with an open question to the caller. */
  questionsForYou: number;
  /** Assignments with an action nobody knows the result of. */
  unknownResults: number;
  /** Live assignments whose last run failed. */
  failing: number;
  blockedTriggers: number;
  /** How the check of a newer version stands, while there is one. */
  pendingCheck: AgentCheckState | null;
  /** The button it puts on records of one type, as the version it runs says. */
  recordAction: AgentRecordAction | null;
  createdAt: string;
  updatedAt: string;
};
export const AGENT_CHECK_STATES = [
  'checking',
  'passed',
  'failed',
  'unavailable',
  'replaced',
] as const;
export type AgentCheckState = (typeof AGENT_CHECK_STATES)[number];
export type AgentCheckProblem = { code: string; message: string; line?: number; column?: number };
/** One saved version and what came of checking it. */
export type AgentVersion = {
  id: string;
  number: number;
  check: AgentCheckState;
  problems: AgentCheckProblem[];
};
export type AgentVersionDetail = AgentVersion & {
  agentId: string;
  name: string;
  description: string | null;
  definition: AgentDefinition;
  /** What the code exports, once it passed. */
  exports: {
    tools: { name: string; description: string }[];
    routines: string[];
    context: boolean;
  } | null;
  active: boolean;
  createdAt: string;
};
/** One version in an agent's history. */
export type AgentVersionSummary = {
  id: string;
  number: number;
  name: string;
  description: string | null;
  check: AgentCheckState;
  /** It runs now. */
  active: boolean;
  /** It is newer and waits for its check, or did not pass it. */
  pending: boolean;
  createdAt: string;
  createdBy: { type: string; id: string; name?: string };
};
export type AgentTriggerStatus = {
  /** Null until the agent is turned on. */
  id: string | null;
  name: string;
  on: AgentTriggerSource;
  do: AgentTrigger['do'];
  key: AgentTrigger['key'] | null;
  state: 'on' | 'off' | 'blocked';
  blocked: { code: string; message: string } | null;
  /** The member its work acts for. */
  actsFor: { id: string; name: string | null } | null;
  nextAt: string | null;
  lastFiredAt: string | null;
};
export type AgentTriggerActivity = {
  id: string;
  trigger: { id: string; name: string };
  at: string;
  record: { id: string; label: string | null } | null;
  email: { eventId: string; label: string | null } | null;
  /** The person's number, for a start by a WhatsApp message or a call. Null when it is hidden. */
  from: string | null;
  /** `looked`: a schedule went over its records, and `records` counts what it did. */
  result: 'waiting' | 'started' | 'woke' | 'ignored' | 'looked';
  assignmentId: string | null;
  records: {
    matched: number;
    started: number;
    skippedLive: number;
    skippedStop: number;
    skippedReentry: number;
    capped: number;
  } | null;
  /** Why it started nothing. */
  reason: { code: string; message: string } | null;
};
export type AgentCapabilities = {
  /** What a trigger's `objectTypeId` and `fieldKey` take. */
  recordTypes: {
    id: string;
    name: string;
    label: string;
    fields: { key: string; name: string; label: string; type: string }[];
  }[];
  extensionTools: {
    installationId: string;
    connectionId: string | null;
    account: string | null;
    extension: string;
    name: string;
    description: string;
    effect: AgentToolEffect;
    inputSchema: Record<string, unknown>;
    outputSchema: Record<string, unknown> | null;
    /** Why it cannot be used now, or null. */
    unavailable: string | null;
  }[];
  /** The workspace's numbers. `channels.phone` takes any, `channels.whatsapp` one with WhatsApp on. */
  numbers: { id: string; number: string; whatsapp: boolean }[];
  /** What `channels.phone.voice` takes. */
  voices: string[];
  /** What `whatsapp_template_send` can send, from any of the numbers. */
  templates: WhatsAppTemplate[];
  /** What the workspace still needs before an agent can use WhatsApp or the phone, and who can add it. */
  missing: string[];
  /** The global types code is checked against, with every tool listed here. */
  types: string;
};

export type AgentDetail = AgentSummary & {
  /** On create and save only, review prompts for the submitted definition. These do not block activation. */
  warnings?: string[];
  /** The agent's page, to give to a person. */
  url: string | null;
  /** A newer version being checked, or the last one that did not pass. */
  pendingVersion: AgentVersion | null;
  triggers: AgentTriggerStatus[];
  definition: AgentDefinition | null;
  mailbox: { provider: AgentMailProvider; accountId: string; label: string | null } | null;
  /** What the caller may do next. */
  actions: ('turn_on' | 'pause' | 'archive' | 'save_version' | 'start_assignment' | 'test')[];
};
export const ASSIGNMENT_KINDS = ['work', 'routine'] as const;
export const ASSIGNMENT_ATTENTION = ['mine', 'unknown', 'failed'] as const;
export const assignmentFilterSchema = z.strictObject({
  agent: z.uuid().optional().describe('Only this agent’s.'),
  about: z.uuid().optional().describe('Only those about this record.'),
  attention: z
    .enum(ASSIGNMENT_ATTENTION)
    .optional()
    .describe(
      'mine: your open questions, unreadable stop rules and failed budget handovers. unknown: with an action whose result nobody knows. failed: live failures or failed budget handovers.',
    ),
  kind: z
    .enum(ASSIGNMENT_KINDS)
    .optional()
    .describe('routine: started for a routine of the agent’s code. work: every other one.'),
  state: z.enum(['live', 'ended']).optional(),
});
export type AssignmentFilter = z.infer<typeof assignmentFilterSchema>;
export type AssignmentQuestion = {
  id: string;
  question: string;
  options: string[];
  recipient: { id: string; name: string | null };
  askedAt: string;
  /** Whether it was put to the caller. */
  yours: boolean;
};
export type AssignmentState = 'running' | 'waiting' | 'needs_you' | 'done' | 'stopped' | 'expired';
export type AssignmentSummary = {
  id: string;
  agentId: string;
  agentName: string;
  /** From its first start, so a routine that gets a reply stays one. */
  kind: (typeof ASSIGNMENT_KINDS)[number];
  /** The version it runs. */
  versionNumber: number | null;
  goal: string;
  about: { id: string; label: string | null } | null;
  state: AssignmentState;
  /** Why it ended, or the error a live assignment's last run failed with. */
  reason: string | null;
  outcome: string | null;
  startedBy: { type: string; id: string; name?: string };
  startedAt: string;
  endedAt: string | null;
  expiresAt: string;
  /** How its last run ended, and what a wait is for. */
  lastEnding: { kind: string; text: string; waitsFor: string | null; at: string } | null;
  /** When it goes on by itself: a wake-up, or the schedule it stands for. */
  nextWake: { at: string; reason: string | null } | null;
  /** The person it is on the phone with now, or whose phone rings. */
  onCall: { person: string | null; since: string } | null;
  flags: { question: boolean; unknownResult: boolean; failing: boolean };
  /** The open questions put to the caller. */
  questionsForYou: AssignmentQuestion[];
  /** A test of the agent, which did nothing outside itself. */
};
export type AssignmentOpenItems = {
  questions: AssignmentQuestion[];
  wakeups: { id: string; at: string; reason: string }[];
  watches: { id: string; record: { id: string; label: string | null }; reason: string }[];
  unknownActions: {
    id: string;
    tool: string;
    /** Whom or what it was for: an address, a number or a record. */
    target: AssignmentTarget | null;
    input: unknown;
    names: Record<string, string>;
    since: string;
    /** What it can be settled as. */
    outcomes: ResolveActionInput['outcome'][];
  }[];
};
export type AssignmentTarget = {
  kind: 'email' | 'phone' | 'record';
  /** The address, the number or the record's ID. */
  value: string;
  label: string | null;
};
/** A member's message to an assignment. */
export type AssignmentMessage = {
  id: string;
  text: string;
  by: { type: string; id: string; name?: string };
  at: string;
  /** Whether a run has read it. */
  read: boolean;
};
export type AssignmentAnswer = {
  /** Present for a verified WhatsApp answer from the named recipient. */
  channel?: 'whatsapp';
  id: string;
  question: string;
  recipient: { id: string; name: string | null };
  /** Null when it was closed without one. */
  answer: string | null;
  askedAt: string;
  closedAt: string;
};
export type AssignmentAddress = {
  channel: 'whatsapp' | 'phone';
  /** The workspace's number. */
  number: string;
  /** The person's number. */
  person: string;
  /** Until when free text can be sent. Null when only a template can, and for a phone. */
  freeTextUntil: string | null;
};
/** A phone call of an assignment. The number of the other side is null when it is hidden. */
export type AssignmentCall = {
  id: string;
  direction: 'inbound' | 'outbound';
  person: string | null;
  /** Null while it is ringing or open. */
  outcome: CustomerOutcome | null;
  /** The timeline event, once it is logged. */
  eventId: string | null;
};
export type AssignmentDetail = AssignmentSummary & {
  /** The assignment on its agent's page, to give to a person. */
  url: string | null;
  /** Set for a test: what its one run came to. */
  test: AssignmentTest | null;
  /** What members told it, newest first. */
  messages: AssignmentMessage[];
  /** Closed questions, newest first. */
  answers: AssignmentAnswer[];
  instructions: string | null;
  notes: string;
  limits: AgentLimits & { runsUsed: number; sendsUsed: number; modelUsdUsed: number };
  openItems: AssignmentOpenItems;
  /** The people whose messages reach this assignment, for as long as it is live. */
  addresses: AssignmentAddress[];
  /** Earlier conversation. Use get_agent_conversation for the original messages. */
  conversationSummary: string | null;
  /** What the speaker is told if the person calls. */
  callBrief: string | null;
  /** The call that is ringing or open now. No run starts before it is over. */
  liveCall: (AssignmentCall & { state: 'ringing' | 'open'; since: string }) | null;
  actions: ('message' | 'stop' | 'answer' | 'resolve_action')[];
};
export type AssignmentRun = {
  id: string;
  /** A `call` is numbered on its own. Its tools are listed as actions with this run's ID. */
  kind: 'run' | 'call';
  call: AssignmentCall | null;
  number: number;
  versionNumber: number | null;
  /** The routine it was for. Null for the model's own run. */
  routine: string | null;
  state: string;
  attempt: number;
  startedAt: string;
  finishedAt: string | null;
  ending: { kind: string; text: string } | null;
  failure: string | null;
  modelAnswers: number;
  modelUsd: number;
};
export type AssignmentAction = {
  id: string;
  runId: string;
  /** For a step of a function: the call it belongs to, and its name. */
  parentId: string | null;
  step: string | null;
  tool: string;
  effect: 'read' | 'write' | 'send';
  status: 'pending' | 'done' | 'failed' | 'unknown';
  error: string | null;
  /** In a test: it would have acted, and did not. */
  held: boolean;
  target: AssignmentTarget | null;
  input: unknown;
  /** The names of the records and members its saved values point to, by ID. */
  names: Record<string, string>;
  /** What the input came to when it was decided, such as the sender and the filled-in template. */
  resolved: unknown;
  result: unknown;
  /** How far a WhatsApp message got, and why it failed. Null for anything else. */
  delivery: { status: WhatsAppDeliveryStatus; reason: string | null } | null;
  /** The call a `phone_call` placed. */
  call: AssignmentCall | null;
  createdAt: string;
  finishedAt: string | null;
};
export const agentUpdateFilterSchema = z.strictObject({ agent: z.uuid().optional() });
export type AgentUpdate = {
  id: string;
  agentId: string;
  agentName: string;
  assignmentId: string;
  text: string;
  postedAt: string;
};

export const agentFilterSchema = z.strictObject({
  objectType: z
    .string()
    .min(1)
    .optional()
    .describe(
      'A record type’s ID or API name: only the agents that are on and have a start button on its records.',
    ),
});
export type AgentFilter = z.infer<typeof agentFilterSchema>;
export type AgentPage<T> = { items: T[]; nextCursor: string | null };
export type AssignmentReceipt = { assignment: AssignmentSummary; created: boolean };
/** The tools that build, run and follow agents, as MCP and the Assistant have them. */
export const AGENT_TOOLS = [
  'list_agents',
  'get_agent',
  'get_agent_capabilities',
  'get_agent_version',
  'list_agent_versions',
  'test_agent',
  'list_agent_conversations',
  'get_agent_conversation',
  'list_agent_trigger_activity',
  'create_agent',
  'save_agent_version',
  'restore_agent_version',
  'set_agent_state',
  'start_assignment',
  'message_agent',
  'list_agent_updates',
  'list_assignments',
  'get_assignment',
  'list_assignment_runs',
  'list_assignment_actions',
  'message_assignment',
  'answer_assignment_question',
  'resolve_assignment_action',
  'stop_assignment',
] as const;

export const agentConversationFilterSchema = z.strictObject({
  assignment: z.uuid().optional().describe('Only this assignment’s.'),
  channel: z.enum(AGENT_CHANNELS).optional(),
});
export type AgentConversationFilter = z.infer<typeof agentConversationFilterSchema>;
/** How far a message got, or how a call ended or stands. */
export type AgentConversationState =
  WhatsAppDeliveryStatus | 'unknown' | CustomerOutcome | 'ringing' | 'open';
/** What an assignment and one person said to each other on one channel. */
export type AgentConversation = {
  /** Names it when it is read. */
  key: string;
  channel: AgentChannel;
  /** The address is null for someone who hides their number. */
  person: { address: string | null; name: string | null };
  excerpt: string;
  /** Who said the last thing, or who called. */
  direction: 'in' | 'out';
  /** Null for a message that came in. */
  state: AgentConversationState | null;
  at: string;
  assignment: { id: string; goal: string };
  record: { id: string; label: string | null } | null;
  /** The timeline event of the last message or the call, once it is logged. */
  eventId: string | null;
};
export type AgentConversationMessage = {
  id: string;
  direction: 'in' | 'out';
  at: string;
  title: string | null;
  text: string;
  state: AgentConversationState | null;
  eventId: string | null;
};
/** The page has the latest messages, in the order they were said. The next one has those before. */
export type AgentConversationDetail = AgentConversation & AgentPage<AgentConversationMessage>;

/** What came of asking for a test. Read the assignment until it ends. */
export type AgentTestReceipt =
  | {
      result: 'started';
      review?: string;
      assignmentId: string;
      url: string | null;
      created: boolean;
    }
  /** The trigger would not have fired for the record, so nothing ran. */
  | { result: 'not_matched'; reason: { code: string; message: string } };
/** What a test's one run came to. Both are null while it runs. */
export type AssignmentTest = {
  ending:
    | (
        | Exclude<AgentEnding, { kind: 'ask' | 'wait' }>
        | {
            kind: 'ask';
            question: string;
            options: string[];
            recipient: { id: string; name: string | null };
          }
        | {
            kind: 'wait';
            for: string;
            note: string;
            /** When it would go on, for a wake-up or a routine's wait. */
            at: string | null;
          }
      )
    | null;
  failure: { code: string; message: string } | null;
};
export type AgentVersionSaved = {
  agent: AgentDetail;
  /** The version just saved: live, or being checked while the old one keeps running. */
  version: AgentVersion & { live: boolean };
  undo: { versionId: string } | null;
};

// Between the agent role and the server, for one run (§5.1).

const summaryCursor = z.strictObject({
  count: z.int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  through: z.iso.datetime(),
});
const conversationSummarySchema = summaryCursor.extend({
  text: z.string().trim().min(1).max(6000),
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;

export const agentRunStepSchema = z.strictObject({
  webPending: z.literal(true).optional(),
  web: z
    .array(
      z.strictObject({
        name: z.enum(AGENT_WEB_TOOLS),
        input: z.record(z.string(), z.string()),
        output: z.string().max(10000),
      }),
    )
    .max(20)
    .optional(),
  summary: conversationSummarySchema.nullable().optional(),
  /** The answer's number within the run, from 1. */
  number: z.int().positive().max(1000),
  message: z.string().max(100_000).optional(),
  calls: z
    .array(
      z.strictObject({
        id: z.string().max(200).optional(),
        tool: z.string().min(1).max(100),
        input: z.unknown(),
      }),
    )
    .max(50),
  /** The last event the model had been shown. */
  seq: z.string().regex(/^\d+$/),
  usage: z
    .strictObject({
      model: z.string().max(200).optional(),
      inputTokens: z.number().nonnegative().optional(),
      outputTokens: z.number().nonnegative().optional(),
      cacheReadTokens: z.number().nonnegative().optional(),
      cacheWriteTokens: z.number().nonnegative().optional(),
      webSearches: z.int().nonnegative().optional(),
      cacheWrite1hTokens: z.number().nonnegative().optional(),
    })
    .optional(),
});
export type AgentRunStep = z.infer<typeof agentRunStepSchema>;

export type AgentRunTool = {
  hostedWeb?: boolean;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};
export type AgentRunSettlement = { state: string; retrying: boolean };
/** The request is still being carried out: ask the same again. */
export type AgentRunPending = { pending: true; ended?: undefined };
export type AgentRunLoad =
  | { ended: AgentRunSettlement; pending?: undefined }
  | AgentRunPending
  | {
      ended?: undefined;
      pending?: undefined;
      model: string;
      /** Part 1: the cached prefix. */
      system: string;
      /** Parts 2 to 7. */
      context: string;
      compact?: { input: string; cursor: z.infer<typeof summaryCursor> };
      tools: AgentRunTool[];
      /** The last event in the context. */
      seq: string;
      /** The number the run's next answer is saved under. */
      nextNumber: number;
      /** When the run must have ended. */
      deadline: string;
      /** The run answers a WhatsApp message, so typing is shown meanwhile. */
      typing?: true;
    };
export type AgentRunSaved =
  | { ended: AgentRunSettlement }
  | { ended?: undefined; calls: { actionId: string; tool: string; id: string | null }[] };
export type AgentRunResult = {
  /** Set when the call is still being carried out: ask the same again. */
  pending?: true;
  /** What the model is shown for the call. */
  output: unknown;
  /** Set when the call ended the run. */
  ended?: AgentRunSettlement;
};
export type AgentRunNext =
  | { ended: AgentRunSettlement; pending?: undefined }
  | AgentRunPending
  | { ended?: undefined; pending?: undefined; events: string | null; seq: string; handover?: true };

/** Where the agent role reaches the server for one run, with the run's own credential. */
export const AGENT_RUN_PREFIX = '/v1/assignments/runtime/';
export const agentRunFailSchema = z.strictObject({
  code: z.string().regex(/^[a-z0-9_]{1,64}$/),
  message: z.string().max(1000).optional(),
});
/** What the worker hands the agent role to start a run. */
export const agentRunDeliverySchema = z.strictObject({
  runToken: z.string().min(1).max(4000),
});
export type AgentRunDelivery = z.infer<typeof agentRunDeliverySchema>;
