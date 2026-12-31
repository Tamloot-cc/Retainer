import { z } from 'zod';
import { actorSchema } from './actor.js';
import { agentOutputSchemaSchema } from './agent-tasks.js';
import { reviewAnswerOptionSchema } from './job-answers.js';
import { customerOutcome } from './voice-agents.js';

export const JOB_SDK_VERSION = 2 as const;
export const AGENT_RUNNER_REGISTRATION_ID = 'dc276a55-8145-4ad8-a366-71c668e539f1';
export const AGENT_RUNNER_FUNCTION_ID = '61f58aa3-87e1-407a-87a8-41a1a7214ca6';
export const AGENT_RUNTIME_LIMITS = {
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

export const jobEffectRequestSchema = z.strictObject({
  intent: jobIntentSchema,
  kind: z.enum(['record_write', 'model', 'tool', 'agent_call', 'call', 'whatsapp', 'page_link']),
  operation: z.string().min(1).max(160),
  input: z.json(),
});
export type JobEffectRequest = z.infer<typeof jobEffectRequestSchema>;

/** The operation a plan's WhatsApp step names, and the agent's tool for it. */
export const JOB_WHATSAPP_OPERATION = 'whatsapp.send';

/** The operation a plan's call step names, and the agent's tool for it. */
export const JOB_CALL_OPERATION = 'calls.place';

/** The operation a plan's page link step names, and the agent's tool for it. */
export const JOB_PAGE_LINK_OPERATION = 'pages.link';

export const jobModelRequestSchema = z.strictObject({
  instructions: boundedText,
  input: z.json().optional(),
  output: agentOutputSchemaSchema,
});

export const AGENT_CHECK_SECONDS = 30;
export const AGENT_CHECK_OUTPUT_BYTES = 2 * 1024 * 1024;
