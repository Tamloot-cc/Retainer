import { z } from 'zod';
import type { Actor } from './actor.js';
import type { AutomationContact } from './automations.js';
import { normalizeEmail } from './domain.js';
import { INPUT_SCHEMA_RULES } from './input-schema.js';
import { JOB_RUNTIME_LIMITS, type JobPreviewEvidence } from './job-runtime.js';
import { type JobStartAt, jobStartAt } from './job-start-time.js';
import type { PageParameter } from './pages.js';
import type { CustomerOutcome } from './voice-agents.js';
import {
  type WhatsAppDeliveryStatus,
  type WhatsAppTemplate,
  whatsappTemplateContent,
} from './whatsapp-templates.js';

const jsonObject = z.record(z.string(), z.json());
type JobJson = z.infer<typeof jsonObject>;

export const toolRoleSchema = z.enum([
  'calendar_book',
  'calendar_move',
  'calendar_cancel',
  'email_send',
]);
export type ToolRole = z.infer<typeof toolRoleSchema>;

export const jobPlanKind = z.enum(['one_off', 'shared']);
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
    .max(JOB_RUNTIME_LIMITS.sourceBytes)
    .refine((source) => new TextEncoder().encode(source).length <= JOB_RUNTIME_LIMITS.sourceBytes, {
      message: 'plan source exceeds 512 KiB',
    }),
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
export type JobSweepSpec = z.infer<typeof jobSweepSpec>;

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

export const jobTriggerInput = z.strictObject({
  expectedVersionId: z.uuid(),
  mode: z.enum(['start', 'wake']),
  source: jobTriggerSource,
  keyMode: z.enum(['occurrence', 'record']).optional(),
});
export const jobTriggerDraft = jobTriggerInput.omit({ expectedVersionId: true });
export const jobEditRouting = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('preserve') }),
  z.strictObject({
    kind: z.literal('replace'),
    triggers: z.array(jobTriggerDraft).min(1).max(10),
    pending: z.enum(['drain', 'discard']),
  }),
]);
export type JobEditRouting = z.infer<typeof jobEditRouting>;
export const jobTriggerPreviewInput = z.strictObject({ source: jobTriggerSource });
export type JobTriggerPreviewInput = z.infer<typeof jobTriggerPreviewInput>;
/** What a trigger's filter matches now (jobs-upgrade §7.3). */
export type JobTriggerPreview = {
  matched: number;
  sample: { id: string; label: string | null }[];
  wouldStart: number;
};

export const jobPrepareInput = z.strictObject({
  expectedVersionId: z.uuid(),
  focusRecordId: z.uuid().optional(),
  input: jsonObject,
  startAt: jobStartAt.optional(),
});

export const jobStartInput = jobPrepareInput.extend({
  approvalProof: z.string().min(1).max(8192).optional(),
});

export const jobBulkPrepareInput = jobPrepareInput
  .omit({ focusRecordId: true, startAt: true })
  .extend({
    recordIds: z.array(z.uuid()).min(1).max(50),
  });

export const jobBulkStartInput = jobBulkPrepareInput.extend({
  approvalProof: z.string().regex(/^[a-f0-9]{64}$/),
});
export const jobBulkReviewConfirmInput = jobBulkStartInput.pick({ approvalProof: true });

export const jobPreviewInput = jobPrepareInput.omit({ expectedVersionId: true, startAt: true });
export const jobPlanControlInput = z.strictObject({ expectedVersionId: z.uuid() });
export const jobRunNowInput = jobPlanControlInput.extend({ input: jsonObject });
export const jobHeldInput = jobPlanControlInput.extend({ action: z.enum(['run', 'discard']) });
export const jobApproveInput = z.strictObject({ expectedActiveVersionId: z.uuid().nullable() });
export const jobConsentInput = z.strictObject({
  bindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export const jobNoteInput = z.strictObject({ text: z.string().trim().min(1).max(4000) });
export const jobRetryActionInput = z.strictObject({
  expectedRequestHash: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledgeUnknown: z.literal(true),
});

const oneOffDraft = z.strictObject({
  kind: z.literal('one_off'),
  version: jobPlanVersionInput,
  focusRecordId: z.uuid().optional(),
  input: jsonObject,
  startAt: jobStartAt.optional(),
  revisesDraftId: z.uuid().optional(),
});
const sharedDraft = z.strictObject({
  kind: z.literal('shared'),
  version: jobPlanVersionInput,
  triggers: z.array(jobTriggerDraft).max(10).optional(),
  revisesDraftId: z.uuid().optional(),
  routing: jobEditRouting.optional(),
  target: z
    .strictObject({ planId: z.uuid(), expectedActiveVersionId: z.uuid().nullable() })
    .optional(),
});

export const jobAuthoringInput = z.discriminatedUnion('kind', [oneOffDraft, sharedDraft]);
/** The tool also accepts the earlier shared-plan edit argument. */
export const jobDraftInput = z.discriminatedUnion('kind', [
  oneOffDraft,
  sharedDraft.extend({ planId: z.uuid().optional() }),
]);

export const JOB_AUTHORING_TOOLS = [
  'list_job_plans',
  'get_job_plan',
  'get_job_plan_for_edit',
  'get_job_capabilities',
  'prepare_job',
  'get_job_draft_status',
  'preview_job_plan',
  'get_job_preview',
] as const;

export const jobDraftTriggerInput = z.strictObject({ index: z.int().min(0).max(9) });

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

export const jobDraftCard = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('job_start'),
    planId: z.uuid(),
    requestId: z.uuid(),
    start: jobPrepareInput.omit({ startAt: true }),
  }),
  z.strictObject({
    kind: z.literal('job_plan'),
    planId: z.uuid(),
    versionId: z.uuid(),
    name: z.string().optional(),
    goal: z.string(),
    triggers: z.array(jobTriggerDraft).max(10).optional(),
  }),
]);

export type JobPlanKind = z.infer<typeof jobPlanKind>;
export type JobState = z.infer<typeof jobState>;
export type JobLimits = z.infer<typeof jobLimits>;
export const allowedSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), code: z.string() }),
]);
export type Allowed = z.infer<typeof allowedSchema>;
export const blockerSchema = z.object({ code: z.string(), text: z.string() });
export type Blocker = z.infer<typeof blockerSchema>;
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
export const jobPowerChangeSchema = z.discriminatedUnion('code', [
  item.extend({
    code: z.enum([
      'records',
      'tools',
      'model',
      'calendar',
      'calls',
      'whatsapp',
      'pages',
      'acting_member',
      'fence',
      'record_action',
      'action_kinds',
      'input',
      'stop_rule',
      'send_gap',
      'consent_again',
      'start_rule',
    ]),
  }),
  item.extend({
    code: z.literal('limit'),
    key: z.enum(['maxRuns', 'maxDays', 'maxSends', 'runSeconds']),
    before: z.number(),
    after: z.number(),
  }),
]);
export type JobPowerChange = z.infer<typeof jobPowerChangeSchema>;
export const jobGrantCeilingPresentation = jobGrantCeiling.extend({
  tools: z
    .array(jobGrantCeiling.shape.tools.element.extend({ role: toolRoleSchema.nullable() }))
    .max(20),
});
export type JobGrantCeiling = z.infer<typeof jobGrantCeilingPresentation>;
export type JobAccountBinding = z.infer<typeof jobAccountBinding>;
export type JobPlanVersionInput = z.input<typeof jobPlanVersionInput>;
export type JobTriggerInput = z.infer<typeof jobTriggerInput>;
export type JobPrepareInput = z.infer<typeof jobPrepareInput>;
export type JobBulkPrepareInput = z.infer<typeof jobBulkPrepareInput>;
export type JobBulkStartInput = z.infer<typeof jobBulkStartInput>;
export type JobPreviewInput = z.infer<typeof jobPreviewInput>;
export type JobRunNowInput = z.infer<typeof jobRunNowInput>;
export type JobHeldInput = z.infer<typeof jobHeldInput>;
export type JobHeldResult = { planId: string; status: 'active' | 'paused'; affectedJobs: number };
/** The result of a control over all of a plan's jobs (jobs-upgrade §11.3). */
export type JobPlanJobsResult = { planId: string; affectedJobs: number };
export type JobPlanStats = {
  live: Record<'running' | 'waiting' | 'needs_you', number>;
  /** Live jobs that carry an error, whatever their state. */
  failing: number;
  ended: { state: 'done' | 'stopped' | 'expired'; outcome: string | null; count: number }[];
  sendsLast30Days: number;
  /** When the plan last sent or tried a send, done or unknown; null before its first. */
  lastSendAt: string | null;
};
export type JobSweep = {
  id: string;
  triggerId: string;
  tickAt: string;
  matched: number;
  started: number;
  skippedLive: number;
  skippedStop: number;
  skippedReentry: number;
  capped: number;
  startedAt: string;
  finishedAt: string | null;
};
export type JobRecordActionConfig = z.infer<typeof jobRecordActionConfig>;
export type JobRecordAction = JobRecordActionConfig & { planId: string; versionId: string };
export type JobStartInput = z.infer<typeof jobStartInput>;
export type JobRetryActionInput = z.infer<typeof jobRetryActionInput>;
export type JobDraftInput = z.infer<typeof jobDraftInput>;
export type JobDraftCard = z.infer<typeof jobDraftCard>;
export type JobAuthoringInput = z.infer<typeof jobAuthoringInput>;
export type JobDraftReference = z.infer<typeof jobDraftReference>;
export type JobDraftStatus = JobDraftReference & {
  state: z.infer<typeof jobDraftPhase>;
  successor?: JobDraftReference;
  startAt?: JobStartAt;
};
export type JobPlanAuthoring = {
  planId: string;
  activeVersionId: string | null;
  versionId: string;
  definition: JobPlanVersionInput;
};

export type JobDraftReview = JobDraftStatus & {
  kind: JobPlanKind;
  version: JobPlanVersion & { source: string };
  baseVersionId: string | null;
  activeVersionId: string | null;
  stale: boolean;
  member: { id: string; name: string };
  accounts: string[];
  start: { requestId: string; input: JobPrepareInput; focusLabel: string | null } | null;
  startedJobId: string | null;
  triggers: JobTrigger[];
  proposals: {
    index: number;
    input: z.infer<typeof jobTriggerDraft>;
    triggerId: string | null;
    line?: string;
    overlaps?: boolean;
    conflictingPlanId?: string;
  }[];
  /** Live jobs of a shared plan that will continue on this version once it is approved. */
  liveJobs?: number;
  publisherBlocker?: Blocker;
  separateDecisions?: boolean;
  reusableConsent?: boolean;
  automationRequestId?: string;
  newPower?: JobPowerChange[];
  consentRequest?: 'requested' | 'declined' | null;
  routing?: {
    kind: JobEditRouting['kind'];
    pending?: 'drain' | 'discard' | undefined;
    work: { captured: number; sweeps: number; lateCalls: number; unread: boolean };
  };
  canStart: boolean;
  canApprove: boolean;
  canActivate: boolean;
  canPreview: boolean;
  canDecline: boolean;
  canUndo: boolean;
};

/** Whether earlier start rules still have work waiting to be dispatched. */
export const hasRoutingWork = (work: NonNullable<JobDraftReview['routing']>['work']) =>
  work.captured > 0 || work.sweeps > 0 || work.lateCalls > 0 || work.unread;

export type JobCapabilities = {
  timeZone: string;
  objects: {
    id: string;
    name: string;
    event: boolean;
    fields: { key: string; name: string; type: string }[];
  }[];
  member: { id: string; name: string } | null;
  model: boolean;
  agent: boolean;
  /** Calendar availability can be granted (`grantCeiling.calendar`). */
  calendar: boolean;
  /** Who can phone people and from which numbers (`grantCeiling.calls`). Null where calls are not set up. */
  calls: {
    agents: { agentId: string; name: string; voiceVersionId: string }[];
    numbers: { numberId: string; number: string; answeredBy: string | null }[];
  } | null;
  inboundCalls:
    | {
        agentId: string;
        voiceVersionId: string;
        lineId: string;
        objectTypeId: string;
        focus: { objectTypeId: string };
        name: string;
        number: string;
      }[]
    | null;
  messages?: {
    numbers: { numberId: string; number: string; agent: string }[];
    templates: WhatsAppTemplate[];
  };
  /** Published pages a plan may make links to (`grantCeiling.pages`), and what fills each one. */
  pages: { id: string; title: string; parameters: PageParameter[] }[];
  tools: (JobGrantCeiling['tools'][number] & {
    label: string;
    inputSchema: unknown;
    outputSchema: unknown;
    account: JobAccountBinding | null;
  })[];
};

export type JobPlan = {
  id: string;
  kind: JobPlanKind;
  status: 'draft' | 'active' | 'paused' | 'archived';
  /** Why a paused plan is paused: an admin, or five jobs that failed with no success between them. */
  pausedReason?: 'admin' | 'failures' | null;
  activeVersionId: string | null;
  /** The name and description of the active version, or of the latest one before approval. */
  name: string | null;
  description: string | null;
  goal: string | null;
  createdAt: string;
};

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

export type JobTrigger = Omit<JobTriggerInput, 'expectedVersionId'> & {
  id: string;
  status: 'enabled' | 'disabled' | 'blocked';
  /** Why a blocked trigger is blocked, such as `invalid_filter`. */
  blockedCode?: string;
  sourceLabel?: string;
  lastSkippedReason?: string;
};

export type JobPlanDetail = JobPlan & {
  operatorPauses?: { at: string; actor: Actor; reason: string }[];
  heldInboundCalls?: number;
  /** The agent this plan belongs to. While it is paused, the plan's work waits. */
  agent?: { id: string; name: string; paused: boolean };
  versions: JobPlanVersion[];
  triggers: JobTrigger[];
  /** Plan detail includes whether the caller can edit, withdraw, or archive the plan. */
  canEdit?: boolean;
  actions: { retry: Allowed; stop: Allowed };
};

export type JobStartReceipt = { jobId: string; receiptId: string };
export type JobBulkStartReceipt = { items: (JobStartReceipt & { recordId: string })[] };
export type JobBulkReviewLink = {
  reviewId: string;
  planId: string;
  versionId: string;
  path: string;
};
export type JobBulkReview = JobBulkReviewLink & {
  input: JobBulkPrepareInput;
  expiresAt: string;
  status: 'pending' | 'confirmed' | 'expired';
  receipt: JobBulkStartReceipt | null;
};
export type PreparedJobBatch = Omit<PreparedJob, 'focus'> & {
  records: { requestedId: string; id: string; label: string | null }[];
  /** Stable across input edits, but changes when the reviewed authority or records change. */
  scopeProof?: string;
};
export type JobPreviewReport = {
  id: string;
  planId: string;
  versionId: string;
  name: string;
  goal: string;
  completionCriteria: string;
  permissions: string[];
  focusRecordId: string | null;
  status: 'queued' | 'running' | JobPreviewEvidence['status'];
  evidence: JobPreviewEvidence | null;
  problems: string[];
};

export type PreparedJob = {
  planId: string;
  versionId: string;
  approvalProof: string;
  name: string;
  description: string | null;
  goal: string;
  completionCriteria: string;
  source?: string;
  instructions?: string;
  focus: { id: string; label: string | null } | null;
  member: { id: string; name: string };
  accounts: { label: string; provider: string }[];
  permissions: string[];
  access: AccessItem[];
  limits: JobLimits;
  input: JobJson;
  startAt?: JobStartAt;
};

export type JobError = {
  /**
   * The last failed run's code, `job_authority_lost` when the job has no access, or
   * `job_version_refused` when its plan changed and the member it acts for has not approved that.
   */
  code: string;
  since: string;
  /** Failed runs in a row. */
  failedRuns: number;
  /**
   * When it tries again by itself; news, such as a reply, can bring it forward.
   * Null while it is trying, and while its automation is paused.
   */
  nextTryAt: string | null;
};

export type JobView = {
  id: string;
  planId: string;
  versionId: string;
  name: string;
  description: string | null;
  goal: string;
  focus: { id: string; label: string | null } | null;
  state: JobState;
  actions: { retry: Allowed };
  /** Why a job ended, in the server's words. */
  stateReason: string | null;
  /** What went wrong with a live job. It keeps trying; a run that succeeds clears it. */
  error: JobError | null;
  startedBy: Actor;
  startedAt: string;
  startAt?: JobStartAt;
  startStatus?: 'scheduled' | 'queued' | 'missed_start';
  missedStartAcknowledgedAt?: string;
  endedAt: string | null;
  outcome: string | null;
  /** The next look: when the job wakes by itself, and why. */
  timer: { at: string; reason: string } | null;
  /** On one job and in a plan's list: the latest run's own words on where it stands. */
  standing?: string | null;
  /** On one job and in a plan's list: the last email, message or call with the person. */
  lastContact?: Pick<AutomationContact, 'channel' | 'direction' | 'at'> | null;
};

export type JobDetail = JobView & {
  completionCriteria: string;
  access: AccessItem[];
  expiresAt: string;
  question: JobQuestion | null;
  notes: JobJson;
  limits: JobLimits;
  runsStarted: number;
  /** Runs that count toward `limits.maxRuns`. A failed run does not. */
  runsUsed: number;
  sendCount: number;
  /** The job may call people, so its sends include calls. */
  calls: boolean;
  canControl: boolean;
  canManageSchedule?: boolean;
  canMakeReusable?: boolean;
  automationPlanId?: string;
  voiceId?: string;
};

export type JobRunView = {
  id: string;
  number: number;
  /** The plan version this run used. */
  versionId?: string | null;
  state: 'leased' | 'retry_due' | 'settled' | 'failed' | 'fenced';
  claimedAt: string;
  finishedAt: string | null;
  logLine: string | null;
  changed: boolean | null;
  failureCode: string | null;
  /**
   * What woke the run, one entry per kind of delivery it handled. `source`
   * says where a start came from (`manual_start`, `manual_schedule`,
   * `schedule`, `record_change`, `record_event`, `inbound_call`); it is null otherwise.
   */
  woke: { kind: JobDeliveryKind; source: string | null }[];
  /** How the run ended, as its report said. Null until it settles. */
  ending: JobRunEnding | null;
  /** Set when the run was the job's last because a limit was reached. */
  finalReason: 'time_limit' | 'run_limit' | null;
  /**
   * The job's state once this run settled, which can differ from its ending: a
   * finish with news waiting runs again, and a send refused by the stop rule stops it.
   */
  settledState: JobState | null;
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

export type JobRunEnding =
  | { kind: 'wait'; next: { at: string; reason: string } | null }
  | { kind: 'ask'; question: string; next: { at: string; reason: string } | null }
  | { kind: 'finish'; outcome: string };

export type JobActionDetail = { text: string } & (
  | { kind: 'calendar_book'; start: string | null; end: string | null; title: string | null }
  | { kind: 'calendar_move'; from: string | null; to: string | null; title: string | null }
  | { kind: 'calendar_cancel'; start: string | null; title: string | null }
  | { kind: 'email_send'; to: string[]; subject: string | null }
  | { kind: 'whatsapp'; to: string | null; template: string | null }
  | { kind: 'call'; to: string | null }
);

export type JobActionView = {
  id: string;
  /** The run that first asked for the action. */
  runId: string;
  operation: string;
  tool?: { registrationId: string; role: ToolRole | null };
  detail?: JobActionDetail;
  effectClass: 'read' | 'write' | 'send';
  status: 'pending' | 'done' | 'failed' | 'unknown';
  createdAt: string;
  finishedAt: string | null;
  errorCode: string | null;
  retryRequestHash: string | null;
  /** On a WhatsApp message: its delivery, and its event, once logged. */
  whatsapp?: { status: WhatsAppDeliveryStatus; eventId: string | null; reason: string | null };
  /** On a phone call: how it went, once it ended, and its event, once logged. */
  call?: { outcome: CustomerOutcome | null; eventId: string | null };
};

export type JobQuestion = {
  id: string;
  job: { id: string; name: string; description: string | null; goal: string } | null;
  record: { id: string; label: string | null } | null;
  question: string;
  options: string[];
  createdAt: string;
};
