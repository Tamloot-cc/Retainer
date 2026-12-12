import { z } from 'zod';

const ids = z.array(z.uuid()).max(30);
const name = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/);
const handle = /^(?:r[1-9][0-9]?|c-[a-f0-9]{24})$/;
export const customerPhone = /^\+[1-9]\d{7,14}$/;
export const customerChannel = z.enum(['voice', 'text']);
export const customerCallerValue = z.enum([
  'string',
  'number',
  'integer',
  'boolean',
  'datetime',
  'date',
  'phone',
  'full_name',
]);
export const customerBinding = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('fixed'), value: z.json() }),
  z.strictObject({ source: z.literal('record'), argument: name, field: z.uuid().optional() }),
  z.strictObject({ source: z.literal('slot'), argument: name, part: z.enum(['start', 'end']) }),
  z.strictObject({ source: z.literal('caller'), argument: name, type: customerCallerValue }),
]);
const bindings = z
  .record(z.string().min(1).max(100), customerBinding)
  .refine((value) => Object.keys(value).length <= 30, 'An action can bind up to 30 inputs');
const baseAction = z.strictObject({
  name,
  description: z.string().trim().min(1).max(1000),
  channels: z.array(customerChannel).min(1).max(2),
});
const hours = z
  .strictObject({
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    start: z.number().int().min(0).max(1439),
    end: z.number().int().min(1).max(1440),
  })
  .refine(({ start, end }) => start < end);
export const customerAction = z.discriminatedUnion('kind', [
  baseAction.extend({ kind: z.literal('read'), object: z.uuid(), fields: ids.min(1) }),
  baseAction.extend({ kind: z.literal('update'), object: z.uuid(), values: bindings }),
  baseAction.extend({ kind: z.literal('create'), object: z.uuid(), values: bindings }),
  baseAction.extend({
    kind: z.literal('find_times'),
    accountOwner: z.string().min(1).max(100),
    timeZone: z.string().max(100),
    hours: z.array(hours).min(1).max(7),
    durationMinutes: z.number().int().min(5).max(480),
    stepMinutes: z.number().int().min(5).max(480),
    noticeMinutes: z
      .number()
      .int()
      .min(0)
      .max(1440 * 31),
    daysAhead: z.number().int().min(1).max(31),
  }),
  baseAction.extend({
    kind: z.literal('tool'),
    tool: z.string().min(1).max(200),
    accountOwner: z.string().min(1).max(100).optional(),
    inputs: bindings,
    outputs: z.array(z.string().min(1).max(100)).max(30).default([]),
    example: z.json(),
  }),
  baseAction.extend({ kind: z.literal('end'), channels: z.tuple([z.literal('voice')]) }),
]);
export const customerAgentDefinition = z.strictObject({
  name: z.string().trim().min(1).max(100),
  language: z.string().trim().min(1).max(100),
  instructions: z.string().trim().min(1).max(8000),
  knowledge: z.string().max(8000).default(''),
  records: z
    .object({
      match: ids.default([]),
      links: ids.default([]),
      brief: ids.default([]),
    })
    .default({ match: [], links: [], brief: [] }),
  actions: z.array(customerAction).max(30).default([]),
  handOver: name.optional(),
  event: z.uuid(),
  voice: z.strictObject({
    greeting: z.string().trim().min(1).max(1000),
    /** How the agent opens a call it placed. A version without one cannot place calls. */
    outboundGreeting: z.string().trim().min(1).max(1000).optional(),
    style: z.string().max(1000).default(''),
    voice: z.string().trim().min(1).max(100).optional(),
    maxSeconds: z.number().int().min(1).max(600).default(600),
    silenceSeconds: z.number().int().min(1).max(60).default(60),
    record: z.boolean().default(true),
  }),
  text: z.strictObject({ style: z.string().max(1000).default('') }).default({ style: '' }),
});

export type CustomerAgentDefinition = z.infer<typeof customerAgentDefinition>;
export type CustomerAction = z.infer<typeof customerAction>;
export type CustomerBinding = z.infer<typeof customerBinding>;
export type CustomerChannel = z.infer<typeof customerChannel>;

export const customerTranscript = z
  .array(
    z.strictObject({
      role: z.enum(['customer', 'agent']),
      text: z.string().max(8000),
      at: z.iso.datetime(),
    }),
  )
  .max(250);
/** How a call an agent placed ended when nobody spoke with it (outbound spec §8). */
/** Twilio's ID for one phone call. */
export const twilioCallSid = z.string().regex(/^CA[a-fA-F0-9]{32}$/);
export const CUSTOMER_UNANSWERED = ['no_answer', 'busy', 'voicemail', 'canceled'] as const;
export const customerOutcome = z.enum([
  'answered',
  'abandoned',
  'missed',
  'failed',
  ...CUSTOMER_UNANSWERED,
]);
export type CustomerOutcome = z.infer<typeof customerOutcome>;
export const customerFinish = z.strictObject({
  outcome: customerOutcome,
  summary: z.string().max(1000).default(''),
  transcript: customerTranscript.default([]),
  usage: z
    .strictObject({
      inputTokens: z.number().int().min(0).max(1_000_000_000),
      outputTokens: z.number().int().min(0).max(1_000_000_000),
    })
    .optional(),
});

export const customerLineReply = z.strictObject({
  status: z.enum(['reply_ready', 'failed', 'uncertain', 'expired']),
  text: z.string().max(8000).optional(),
  usage: customerFinish.shape.usage,
});
/** What a claimed message-line job asks of the text runtime (spec §5.4). */
export type CustomerLineJob =
  | {
      task: 'reply';
      message: { id: string; text: string; attached: boolean; receivedAt: string };
    }
  | { task: 'close' };

export type CustomerLineReply = z.infer<typeof customerLineReply>;
export type CustomerTranscript = z.infer<typeof customerTranscript>;
export type CustomerFinish = z.infer<typeof customerFinish>;
export type CustomerModel = { provider: string; model: string; voice?: string };
export type CustomerTool = {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<
      string,
      {
        type: 'string' | 'number' | 'integer' | 'boolean';
        description?: string;
        pattern?: string;
        maxLength?: number;
      }
    >;
    required: string[];
    additionalProperties: false;
  };
  effect: 'read' | 'write' | 'send' | 'none';
  end?: true;
  /** Ends a call the agent placed, in silence, because a mailbox or recording answered. */
  voicemail?: true;
};
export type CustomerSession = {
  instructions: string;
  tools: CustomerTool[];
  /** `outbound`: the agent placed the call, so the person speaks first. */
  opening: { greeting: string; outbound?: true } | { history: CustomerTranscript };
  limits: { deadline: string; silenceSeconds: number; replyLength: number; steps: number };
  model: CustomerModel;
  recording: boolean;
};
export const customerActionRequest = z.strictObject({
  key: z.string().min(1).max(250),
  input: z
    .record(z.string().max(100), z.json())
    .refine((value) => JSON.stringify(value).length <= 32_000),
});
export type CustomerActionResult = {
  outcome: 'done' | 'pending_review' | 'refused' | 'unknown';
  output?: Record<string, unknown>;
  example?: true;
  reason?: string;
};

export const customerHandlePattern = handle.source;
