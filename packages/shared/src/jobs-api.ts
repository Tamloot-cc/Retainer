import { z } from 'zod';
import type { Actor } from './actor.js';
import { normalizeEmail } from './domain.js';
import { INPUT_SCHEMA_RULES } from './input-schema.js';
import { AGENT_RUNTIME_LIMITS } from './job-runtime.js';
import { whatsappTemplateContent } from './whatsapp-templates.js';

const jsonObject = z.record(z.string(), z.json());

export const toolRoleSchema = z.enum([
  'calendar_book',
  'calendar_move',
  'calendar_cancel',
  'email_send',
]);
export type ToolRole = z.infer<typeof toolRoleSchema>;
export const jobState = z.enum(['running', 'waiting', 'needs_you', 'done', 'stopped', 'expired']);
export const jobLimits = z.strictObject({
  maxRuns: z.int().positive().max(2_147_483_647),
  maxDays: z.int().positive().max(36500),
  maxSends: z.int().nonnegative().max(2_147_483_647),
  runSeconds: z.int().positive().max(600).optional(),
});

const jobAccountBinding = z.strictObject({
  provider: z.string().min(1),
  installationId: z.uuid(),
  registrationId: z.uuid(),
  connectionId: z.uuid().nullable(),
  ownerId: z.uuid().nullable(),
  generation: z.int().positive().nullable(),
  /** Bindings no longer pin a release: jobs use the installed one (decided 2026-12-10). */
  releaseDigest: z.string().min(1).optional(),
});

/** Optional focus-relative family fence, pinned as part of plan approval. */
export const jobFenceSchema = z.strictObject({
  /** Approved text field on related appointment records holding Retainer calendar entry IDs. */
  calendarEntryField: z.uuid().optional(),
  outsideContacts: z
    .array(
      z.strictObject({
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u, 'use a short, single-line name'),
        email: z
          .string()
          .overwrite(normalizeEmail)
          .max(254)
          .check(z.email('use one exact email address, without wildcards or a domain rule')),
      }),
    )
    .max(20)
    .refine(
      (contacts) => new Set(contacts.map(({ email }) => email)).size === contacts.length,
      'list each outside email address only once',
    )
    .optional()
    .describe(
      'Up to 20 named, exact email addresses. Email only, with replies in this assignment’s own threads.',
    ),
  family: z
    .array(z.string().min(1).max(128))
    .max(20)
    .refine((keys) => new Set(keys).size === keys.length, 'family field keys must be distinct'),
});
export type JobFence = z.infer<typeof jobFenceSchema>;

export const jobGrantCeiling = z.strictObject({
  fence: jobFenceSchema.optional(),
  records: z
    .array(
      z.strictObject({
        operation: z.enum([
          'records.get',
          'records.query',
          'records.upsert',
          'records.patch',
          'records.remember',
        ]),
        objectTypeId: z.uuid(),
      }),
    )
    .max(100),
  model: z.boolean(),
  calendar: z
    .literal(true)
    .optional()
    .describe(
      'true lets the plan read calendar availability and meetings (retainer.calendar.get, or the get_calendar agent tool), as the member the job acts for could. Leave it out otherwise.',
    ),
  calls: z
    .strictObject({ agentId: z.uuid(), numberId: z.uuid(), voiceVersionId: z.uuid().optional() })
    .optional()
    .describe(
      'Lets the plan phone people (retainer.calls.place, or the place_call agent tool): the published voice agent that speaks, and the workspace number it calls from. Leave it out otherwise.',
    ),
  messages: z
    .strictObject({
      numberId: z.uuid(),
      templates: z
        .array(z.uuid())
        .min(1)
        .max(50)
        .refine((ids) => new Set(ids).size === ids.length),
    })
    .optional()
    .describe(
      'Send approved WhatsApp templates with whatsapp.send. Use IDs from get_job_capabilities.messages.',
    ),
  pages: z
    .array(z.uuid())
    .min(1)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length, 'list each page only once')
    .optional()
    .describe(
      'Published pages the plan may make links to (retainer.pages.link, or the create_page_link agent tool). Use IDs from get_job_capabilities.pages. Leave it out otherwise.',
    ),
  tools: z
    .array(
      z.strictObject({
        operation: z.string().min(1),
        functionId: z.uuid(),
        effectClass: z.enum(['read', 'write', 'send']),
        inputDigest: z.string().min(1),
        outputDigest: z.string().min(1),
        registrationId: z.uuid(),
        connection: z.enum(['member', 'workspace']),
        model: z.boolean(),
      }),
    )
    .max(20),
  triggerMember: z
    .strictObject({ userId: z.uuid(), accounts: z.array(jobAccountBinding).max(20) })
    .optional(),
});

/** A version's grant as an author writes it: Retainer fills in the named member's accounts. */
const jobGrantCeilingInput = jobGrantCeiling.extend({
  // Clients can copy a tool from capabilities or a previous plan. Its role is derived on read.
  tools: z
    .array(
      jobGrantCeiling.shape.tools.element
        .extend({
          role: toolRoleSchema
            .nullable()
            .optional()
            .describe('Derived by Retainer. Accepted when copying a tool grant and ignored.'),
        })
        .transform(({ role: _role, ...tool }) => tool),
    )
    .max(20),
  triggerMember: z
    .strictObject({
      userId: z.uuid(),
      accounts: z
        .array(jobAccountBinding)
        .max(20)
        .optional()
        .describe(
          "Filled in by Retainer from the member's connected accounts when the plan is prepared, and replaced if given. Omit it.",
        ),
    })
    .optional()
    .describe('The member a shared plan acts for when a trigger starts a job. Give only userId.'),
});

export const jobRecordActionConfig = z.strictObject({
  objectTypeId: z.uuid(),
  label: z.string().trim().min(1).max(80),
});

/** A `records.query` filter keyed by field key, with `and`, `or`, `not` and relative dates. */
export const jobRecordFilter = z.record(z.string(), z.json());
export type JobRecordFilter = z.infer<typeof jobRecordFilter>;

export const JOB_SEND_GAP_HOURS_MAX = 720;
/** Rules Retainer enforces for every job of a version (jobs-upgrade §10). */
export const jobPlanRules = z.strictObject({
  stopWhen: z
    .strictObject({ objectTypeId: z.uuid(), filter: jobRecordFilter })
    .optional()
    .describe('A job stops when its focus record matches this filter: opt-out and the goal.'),
  sendGapHours: z
    .int()
    .min(1)
    .max(JOB_SEND_GAP_HOURS_MAX)
    .optional()
    .describe('The fewest hours between two messages the plan starts by itself to one record.'),
});
export type JobPlanRules = z.infer<typeof jobPlanRules>;

export const JOB_NAME_MAX = 60;
export const jobPlanVersionInput = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(JOB_NAME_MAX)
    .describe('A short title people see in lists, such as "Pre-treatment reminders".'),
  description: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .optional()
    .describe('One or two plain sentences: what the job does, for whom, and when it stops.'),
  goal: z.string().trim().min(1).max(4000),
  completionCriteria: z.string().trim().min(1).max(4000),
  source: z
    .string()
    .min(1)
    .max(AGENT_RUNTIME_LIMITS.sourceBytes)
    .refine(
      (source) => new TextEncoder().encode(source).length <= AGENT_RUNTIME_LIMITS.sourceBytes,
      {
        message: 'plan source exceeds 512 KiB',
      },
    ),
  inputSchema: jsonObject.describe(INPUT_SCHEMA_RULES),
  grantCeiling: jobGrantCeilingInput,
  limits: jobLimits,
  recordAction: jobRecordActionConfig.optional(),
  rules: jobPlanRules.optional(),
  intentSteps: z.record(
    z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    z.strictObject({ scope: z.enum(['batch', 'job']), operation: z.string().min(1).max(200) }),
  ),
});

export const JOB_SWEEP_MAX_STARTS = 1000;
export const JOB_SWEEP_DEFAULT_STARTS = 100;
/** A plan holds at most this many live jobs started by its triggers. */
export const JOB_PLAN_LIVE_JOBS_MAX = 1000;
export const jobReenter = z.union([
  z.enum(['always', 'never']),
  z.strictObject({ afterDays: z.int().min(1).max(3650) }),
]);
export type JobReenter = z.infer<typeof jobReenter>;
/** A schedule with `records` is a sweep: one job per matching record (jobs-upgrade §7). */
export const jobSweepSpec = z.strictObject({
  objectTypeId: z.uuid(),
  filter: jobRecordFilter.optional(),
  focusField: z.string().min(1).optional(),
  reenter: jobReenter,
  maxStarts: z.int().min(1).max(JOB_SWEEP_MAX_STARTS).optional(),
});

export const jobTriggerSource = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('record_change'),
    objectTypeId: z.uuid(),
    operation: z.enum(['create', 'update']),
    fieldKey: z.string().min(1).optional(),
    enteredValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    filter: jobRecordFilter.optional(),
  }),
  z.strictObject({
    kind: z.literal('record_event'),
    objectTypeId: z.uuid(),
    focus: z
      .strictObject({ objectTypeId: z.uuid(), filter: jobRecordFilter.optional() })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('inbound_call'),
    agentId: z.uuid(),
    voiceVersionId: z.uuid(),
    lineId: z.uuid(),
    objectTypeId: z.uuid(),
    focus: z.strictObject({ objectTypeId: z.uuid() }),
  }),
  z.strictObject({
    kind: z.literal('schedule'),
    cron: z.string().trim().min(1).max(100),
    records: jobSweepSpec.optional(),
  }),
]);
export type JobTriggerSource = z.infer<typeof jobTriggerSource>;

const jobDraftPhase = z.enum(['pending', 'superseded', 'withdrawn', 'approved', 'started']);

export const jobDraftReference = z.strictObject({
  draftId: z.uuid(),
  planId: z.uuid(),
  versionId: z.uuid(),
  validation: z.strictObject({
    status: z.enum(['pending', 'valid', 'invalid']),
    problems: z.array(z.string()).optional(),
  }),
  state: jobDraftPhase.optional(),
  reviewPath: z.string(),
  reviewUrl: z.url().optional(),
});
export type JobState = z.infer<typeof jobState>;
export type JobLimits = z.infer<typeof jobLimits>;
export const allowedSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), code: z.string() }),
]);
export type Allowed = z.infer<typeof allowedSchema>;
const recordActionSchema = z.enum(['read', 'search', 'create', 'update', 'remember']);
export type RecordAction = z.infer<typeof recordActionSchema>;
const item = z.object({ text: z.string() });
export const accessItemSchema = z.discriminatedUnion('kind', [
  item.extend({
    kind: z.literal('records'),
    objectTypeId: z.string(),
    object: z.string(),
    actions: z.array(recordActionSchema),
  }),
  item.extend({
    kind: z.literal('tool'),
    registrationId: z.string(),
    operation: z.string(),
    label: z.string(),
    role: toolRoleSchema.nullable(),
    account: z.string().nullable(),
  }),
  item.extend({
    kind: z.literal('call'),
    agentId: z.string(),
    agentName: z.string().nullable(),
    numberId: z.string(),
    number: z.string().nullable(),
  }),
  item.extend({
    kind: z.literal('whatsapp_sender'),
    numberId: z.string(),
    number: z.string().nullable(),
    agentName: z.string().nullable(),
  }),
  whatsappTemplateContent.extend({
    kind: z.literal('whatsapp_template'),
    text: z.string(),
    templateId: z.string(),
    name: z.string().nullable(),
    language: z.string().nullable(),
    body: z.string().nullable(),
  }),
  item.extend({
    kind: z.literal('fence'),
    ...jobFenceSchema.shape,
    calendarEntryLabel: z.string().optional(),
  }),
  item.extend({
    kind: z.literal('calendar_read'),
    calendars: z.enum(['availability', 'meetings']),
  }),
  item.extend({ kind: z.literal('page'), pageId: z.string(), title: z.string().nullable() }),
  item.extend({ kind: z.literal('model') }),
]);
export type AccessItem = z.infer<typeof accessItemSchema>;
export const jobGrantCeilingPresentation = jobGrantCeiling.extend({
  tools: z
    .array(jobGrantCeiling.shape.tools.element.extend({ role: toolRoleSchema.nullable() }))
    .max(20),
});
export type JobGrantCeiling = z.infer<typeof jobGrantCeilingPresentation>;
export type JobAccountBinding = z.infer<typeof jobAccountBinding>;
export type JobPlanVersionInput = z.input<typeof jobPlanVersionInput>;
export type JobRecordActionConfig = z.infer<typeof jobRecordActionConfig>;

export type JobPlanVersion = Omit<
  JobPlanVersionInput,
  'source' | 'description' | 'grantCeiling'
> & {
  grantCeiling: JobGrantCeiling;
  id: string;
  planId: string;
  number: number;
  description: string | null;
  validation: { status: 'pending' | 'valid' | 'invalid'; problems?: string[] };
  permissions: string[];
  /** The permissions in plain words, with the account each send uses where it is known. */
  access: AccessItem[];
  source?: string;
  approvalDigest: string;
  reviewDraftId?: string;
  consent?: {
    bindingDigest: string;
    member: string;
    accounts: string[];
    granted: boolean;
    canGrant: boolean;
  };
  approvedAt: string | null;
  /** The name of who approved the version, when the approval recorded one. */
  approvedBy?: string | null;
  note?: string | null;
  withdrawnAt: string | null;
  /** When the version was prepared, and whether an agent or a person did it. */
  createdAt?: string;
  createdBy?: { type: Actor['type']; name: string | null };
};

export type JobDeliveryKind =
  | 'start'
  | 'reply'
  | 'event'
  | 'timer'
  | 'answer'
  | 'note'
  | 'action_retry'
  | 'call'
  | 'whatsapp_failure'
  | 'expiry';
