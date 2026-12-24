import { z } from 'zod';
import { actorSchema } from './actor.js';
import { agentOutputSchemaSchema } from './agent-tasks.js';
import type { MemberReference } from './api.js';
import { FIELD_TYPES } from './field-types.js';
import { inputSchema } from './input-schema.js';
import { reviewAnswerOptionSchema } from './job-answers.js';
import { createPageLinkSchema } from './pages.js';
import { customerOutcome } from './voice-agents.js';

export const JOB_SDK_VERSION = 2 as const;
export const JOB_RUNNER_REGISTRATION_ID = 'dc276a55-8145-4ad8-a366-71c668e539f1';
export const JOB_RUNNER_FUNCTION_ID = '61f58aa3-87e1-407a-87a8-41a1a7214ca6';
export const JOB_RUNTIME_PREFIX = '/v1/jobs/runtime/';
export const JOB_RUNTIME_LIMITS = {
  modelCallsPerRun: 50,
  modelOutputTokens: 4096,
  scheduleMinutes: 15,
  sourceBytes: 512 * 1024,
  compiledBytes: 640 * 1024,
  requestBytes: 2 * 1024 * 1024,
  agentContextBytes: 512 * 1024,
  playbookChars: 200_000,
  planBodyBytes: 2 * 1024 * 1024,
  resultBytes: 32_768,
  defaultRunSeconds: 120,
  maxRunSeconds: 600,
  reportMarginMs: 2_000,
  shortRunWindowMs: 10_000,
  calls: 1_000,
} as const;

const timestamp = z.iso.datetime({ offset: true });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const boundedText = z.string().min(1).max(4_000);
const jsonObject = z.record(z.string(), z.json());

export const jobIntentSchema = z.strictObject({
  scope: z.enum(['batch', 'job']),
  step: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  item: z
    .string()
    .min(1)
    .refine((item) => new TextEncoder().encode(item).length <= 160),
});
export type JobIntent = z.infer<typeof jobIntentSchema>;

export function jobIntentKey(runId: string, intent: JobIntent) {
  return JSON.stringify(
    intent.scope === 'batch'
      ? ['batch', runId, intent.step, intent.item]
      : ['job', intent.step, intent.item],
  );
}

const nextLook = z.union([
  z.strictObject({ at: timestamp, reason: boundedText }),
  z.strictObject({ delayMs: z.number().int().positive(), reason: boundedText }),
]);

export const jobEndingSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('wait'), next: nextLook.optional() }),
  z.strictObject({
    kind: z.literal('ask'),
    question: boundedText,
    options: z.array(reviewAnswerOptionSchema).min(1).max(20).optional(),
    next: nextLook.optional(),
  }),
  z.strictObject({ kind: z.literal('finish'), outcome: boundedText }),
]);
export type JobEnding = z.infer<typeof jobEndingSchema>;

export const jobEndingValidationSchema = z.strictObject({
  ending: jobEndingSchema,
  proof: z.string().min(1).max(8_192),
});

export const jobReportSchema = z.strictObject({
  ending: jobEndingSchema,
  endingProof: jobEndingValidationSchema.shape.proof.optional(),
  notes: jsonObject,
  log: z.string().max(4_000),
  changed: z.boolean(),
});
export type JobReport = z.infer<typeof jobReportSchema>;

const deliveryFields = { id: z.uuid(), receivedAt: timestamp };
const jobDeliverySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('start'),
    payload: z.strictObject({
      receiptId: z.uuid(),
      triggerId: z.uuid().optional(),
      focusRecordId: z.uuid().optional(),
      eventId: z.uuid().optional(),
    }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('reply'),
    payload: z.strictObject({
      eventId: z.uuid(),
      /** Null when the mailbox belongs to the workspace, not to a member's connection. */
      connectionId: z.uuid().nullable(),
      threadId: z.string().min(1),
    }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('event'),
    payload: z.strictObject({ recordId: z.uuid(), triggerId: z.uuid().optional() }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('timer'),
    payload: z.strictObject({ at: timestamp, reason: boundedText }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('answer'),
    payload: z.strictObject({
      questionId: z.uuid(),
      text: z.string().optional(),
      option: z.string().optional(),
    }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('note'),
    payload: z.strictObject({ author: actorSchema, text: z.string() }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('action_retry'),
    payload: z.strictObject({ actionId: z.uuid() }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('expiry'),
    payload: z.strictObject({ at: timestamp }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('whatsapp_failure'),
    payload: z.strictObject({ actionId: z.uuid(), reason: z.string() }),
  }),
  z.strictObject({
    ...deliveryFields,
    kind: z.literal('call'),
    payload: z.strictObject({
      conversationId: z.uuid(),
      /** The job's call action, or null when the person called back. */
      actionId: z.uuid().nullable(),
      direction: z.enum(['outbound', 'inbound']),
      outcome: customerOutcome,
      summary: z.string(),
      /** Null when the call could not be logged as an event. */
      eventId: z.uuid().nullable(),
    }),
  }),
]);
export type JobDelivery = z.infer<typeof jobDeliverySchema>;

const actionStatus = z.enum(['pending', 'done', 'failed', 'unknown']);
const actionMetadata = {
  actionId: z.uuid(),
  status: actionStatus,
  errorCode: z.string().min(1).max(80).optional(),
};
export const jobActionResultSchema = z.strictObject({
  ...actionMetadata,
  result: z.json().optional(),
});
export type JobActionResult = z.infer<typeof jobActionResultSchema>;

export const jobDeliveryCursorSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .refine((cursor) => cursor.length < 19 || cursor <= '9223372036854775807');

/** What this plan already did for the focus record, from the jobs and action log (jobs-upgrade §9.2). */
export const jobPreviousSchema = z.strictObject({
  jobs: z
    .array(
      z.strictObject({
        id: z.uuid(),
        state: z.enum(['done', 'stopped', 'expired']),
        outcome: z.string().nullable(),
        endedAt: timestamp,
      }),
    )
    .max(5),
  sends: z
    .array(
      z.strictObject({
        at: timestamp,
        operation: z.string(),
        status: actionStatus,
        jobId: z.uuid(),
      }),
    )
    .max(20),
});
export type JobPrevious = z.infer<typeof jobPreviousSchema>;

export const jobRuntimeContextSchema = z.strictObject({
  job: z.strictObject({
    id: z.uuid(),
    goal: z.string(),
    completionCriteria: z.string(),
    input: z.json(),
    focusRecordId: z.uuid().nullable(),
    notes: jsonObject,
    timer: z.strictObject({ at: timestamp, reason: boundedText }).nullable(),
    previous: jobPreviousSchema.nullable(),
    sendAllowedAt: timestamp.nullable(),
  }),
  run: z.strictObject({
    id: z.uuid(),
    now: timestamp,
    timeZone: z.string(),
    finalReason: z.enum(['time_limit', 'run_limit']).nullable(),
  }),
  deliveries: z.array(jobDeliverySchema),
  nextDeliveryCursor: jobDeliveryCursorSchema.nullable().optional(),
  history: z.strictObject({
    items: z.array(
      z.strictObject({
        ...actionMetadata,
        intentKey: z.string(),
        operation: z.string(),
      }),
    ),
    nextCursor: z.string().nullable(),
  }),
});
export type JobRuntimeContext = z.infer<typeof jobRuntimeContextSchema>;

export const jobReadRequestSchema = z.strictObject({
  operation: z.enum([
    'records.get',
    'records.query',
    'records.context',
    'records.timeline',
    'events.content',
    'calendar.get',
    'members',
    'history',
  ]),
  args: jsonObject,
});

/** `retainer.members`: the members to name, or everyone with access when left out. */
export const jobMembersRequestSchema = z.strictObject({
  ids: z.array(z.uuid()).max(100).optional(),
});
/** Who a member field's ID is, for a job. `email` is null for people without access. */
export type JobMember = MemberReference & { email: string | null };

export const jobEffectRequestSchema = z.strictObject({
  intent: jobIntentSchema,
  kind: z.enum(['record_write', 'model', 'tool', 'agent_call', 'call', 'whatsapp', 'page_link']),
  operation: z.string().min(1).max(160),
  input: z.json(),
});
export type JobEffectRequest = z.infer<typeof jobEffectRequestSchema>;

/** The operation a plan's WhatsApp step names, and the agent's tool for it. */
export const JOB_WHATSAPP_OPERATION = 'whatsapp.send';
export const jobWhatsAppRequestSchema = z.strictObject({
  object: z.string().min(1),
  id: z.uuid(),
  template: z.uuid(),
  variables: z.record(z.string().max(64), z.string().max(4096)),
});

/** The operation a plan's call step names, and the agent's tool for it. */
export const JOB_CALL_OPERATION = 'calls.place';
export const jobCallRequestSchema = z.strictObject({
  object: z.string().min(1).describe('The object of the record to call, such as "person".'),
  id: z.uuid().describe('The record to call.'),
  goal: z
    .string()
    .trim()
    .min(1)
    .max(24_000)
    .describe('What the call should achieve, and what the caller needs to know for it.'),
  opening: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .optional()
    .describe(
      'Optional opening instead of the published greeting. Identify the business and ask for the person without disclosing the purpose. Use at most 480 estimated tokens.',
    ),
  number: z
    .string()
    .max(40)
    .optional()
    .describe('Which of the record’s numbers to call. Needed only when it holds several.'),
});

/** The operation a plan's page link step names, and the agent's tool for it. */
export const JOB_PAGE_LINK_OPERATION = 'pages.link';
export const jobPageLinkRequestSchema = createPageLinkSchema
  .pick({ inputs: true, recipient: true, context: true })
  .extend({ page: z.uuid() });

export const jobModelRequestSchema = z.strictObject({
  instructions: boundedText,
  input: z.json().optional(),
  output: agentOutputSchemaSchema,
});

export const jobRunnerArtifactSchema = z.strictObject({
  sdkVersion: z.literal(JOB_SDK_VERSION),
  sourceDigest: digest,
  sdkDigest: digest,
  compiledDigest: digest,
  javascript: z.string().min(1).max(JOB_RUNTIME_LIMITS.compiledBytes),
});
export type JobRunnerArtifact = z.infer<typeof jobRunnerArtifactSchema>;

export const jobInvocationSchema = z.strictObject({
  kind: z.literal('job_plan'),
  protocolVersion: z.literal(1),
  releaseDigest: digest,
  jobId: z.uuid(),
  runId: z.uuid(),
  attempt: z.number().int().positive(),
  deadline: timestamp,
  apiOrigin: z.url({ protocol: /^https?$/ }),
  runToken: z.string().min(1).max(8192),
  artifact: jobRunnerArtifactSchema,
});
export type JobInvocation = z.infer<typeof jobInvocationSchema>;

export const jobSdkDescriptionSchema = z.strictObject({
  objects: z
    .array(
      z.strictObject({
        schema: z.object({
          name: z.string(),
          isEvent: z.boolean(),
          fields: z.array(
            z.object({
              key: z.string(),
              type: z.enum(FIELD_TYPES),
              nullable: z.boolean(),
              required: z.boolean(),
              acceptsNull: z.boolean(),
              options: z.array(z.string()).optional(),
              many: z.boolean().optional(),
              readOnly: z.boolean().optional(),
            }),
          ),
        }),
        get: z.boolean().optional(),
        query: z.boolean().optional(),
        upsert: z.boolean().optional(),
        patch: z.boolean().optional(),
        remember: z.boolean().optional(),
        /** A calendar entry, read with its participants and the records it is about. */
        calendar: z.boolean().optional(),
      }),
    )
    .max(100),
  tools: z
    .array(z.strictObject({ name: z.string(), input: inputSchema, output: inputSchema }))
    .max(20),
  input: inputSchema,
  model: z.boolean(),
  agent: z.boolean().optional(),
  /** `retainer.calendar.get`: availability and meetings, as `get_calendar` reads them. */
  calendar: z.boolean().optional(),
  /** `retainer.members`: present when an approved object has a member field. */
  members: z.boolean().optional(),
  /** `retainer.calls.place`: a voice agent phones a person. */
  calls: z.boolean().optional(),
  whatsapp: z.array(z.uuid()).max(50).optional(),
  /** `retainer.pages.link`: the pages it may make links to. */
  pages: z.array(z.uuid()).max(20).optional(),
});
export type JobSdkDescription = z.infer<typeof jobSdkDescriptionSchema>;

export const JOB_CHECK_SECONDS = 30;
export const JOB_CHECK_OUTPUT_BYTES = 2 * 1024 * 1024;
const jobPreviewOperationSchema = z.strictObject({
  operation: z.string().min(1).max(160),
  disposition: z.enum(['sample_read', 'requires_live_result']),
});
export const jobPreviewEvidenceSchema = z.strictObject({
  status: z.enum(['complete', 'incomplete', 'failed']),
  operations: z.array(jobPreviewOperationSchema).max(100),
  ending: z.enum(['finish', 'wait', 'ask']).optional(),
  code: z.string().max(80).optional(),
});
export type JobPreviewEvidence = z.infer<typeof jobPreviewEvidenceSchema>;

export const jobPreviewSampleSchema = z.strictObject({
  context: jobRuntimeContextSchema,
  record: z.strictObject({ id: z.uuid(), object: z.string(), value: z.json() }).optional(),
  /** The members the sample record holds, as `retainer.members` returns them. */
  members: z
    .array(
      z.strictObject({
        id: z.uuid(),
        name: z.string(),
        status: z.enum(['active', 'disabled', 'left']),
        email: z.string().nullable(),
      }),
    )
    .optional(),
});
export type JobPreviewSample = z.infer<typeof jobPreviewSampleSchema>;

export const jobCheckInvocationSchema = z.strictObject({
  kind: z.literal('job_check'),
  protocolVersion: z.literal(1),
  releaseDigest: digest,
  apiOrigin: jobInvocationSchema.shape.apiOrigin,
  deadline: timestamp,
  source: z.string().min(1).max(JOB_RUNTIME_LIMITS.sourceBytes),
  description: jobSdkDescriptionSchema,
  preview: jobPreviewSampleSchema.optional(),
});
export type JobCheckInvocation = z.infer<typeof jobCheckInvocationSchema>;

export const jobCheckResultSchema = z.strictObject({
  problems: z
    .array(
      z.strictObject({
        part: z.enum(['manifest', 'code']),
        code: z.string(),
        message: z.string(),
        at: z.string().optional(),
      }),
    )
    .max(100),
  artifact: jobRunnerArtifactSchema.optional(),
  preview: jobPreviewEvidenceSchema.optional(),
});

export const jobCheckExecutionResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('succeeded'), output: jobCheckResultSchema }),
  z.strictObject({ status: z.literal('failed'), code: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/) }),
]);
