import { z } from 'zod';

const ids = z.array(z.uuid()).max(30);
const name = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/);
const _handle = /^(?:r[1-9][0-9]{0,2}|c-[a-f0-9]{24})$/;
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
/** The most members one binding lists for the customer to choose from. */
export const MAX_LISTED_MEMBERS = 20;
export const customerBinding = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('fixed'), value: z.json() }),
  z.strictObject({ source: z.literal('record'), argument: name, field: z.uuid().optional() }),
  z.strictObject({
    source: z.literal('slot'),
    argument: name,
    part: z.enum(['start', 'end', 'member']),
  }),
  z.strictObject({ source: z.literal('caller'), argument: name, type: customerCallerValue }),
  /** For a member field: one of these members, chosen in the conversation by handle. */
  z.strictObject({
    source: z.literal('member'),
    argument: name,
    members: z
      .array(z.uuid())
      .min(1)
      .max(MAX_LISTED_MEMBERS)
      .refine(
        (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
        'List each member once',
      ),
  }),
]);
const bindings = z
  .record(z.string().min(1).max(100), customerBinding)
  .refine((value) => Object.keys(value).length <= 30, 'An action can bind up to 30 inputs');
const baseAction = z.strictObject({
  name,
  description: z.string().trim().min(1).max(1000),
  /**
   * Left out, the agent has this capability wherever it works: calls, chats and
   * its assignments. Versions written before that list the live channels, and
   * keep exactly those.
   */
  channels: z.array(customerChannel).min(1).max(2).optional(),
});
const templateVariables = z.record(
  z.string().regex(/^[1-9][0-9]{0,2}$/),
  z.union([
    z.strictObject({ field: z.uuid(), format: z.enum(['date', 'time']).optional() }),
    z.strictObject({ contactName: z.literal(true) }),
    z.strictObject({ value: z.string().min(1).max(1024) }),
    /** Text the agent supplies, such as the address of a page link it just made. */
    z.strictObject({ argument: name }),
  ]),
);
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
  baseAction
    .extend({
      kind: z.literal('find_times'),
      accountOwner: z.string().min(1).max(100).optional(),
      members: z
        .array(z.strictObject({ member: z.string().min(1).max(100), calendar: z.boolean() }))
        .min(1)
        .max(MAX_LISTED_MEMBERS)
        .refine(
          (list) => new Set(list.map(({ member }) => member.toLowerCase())).size === list.length,
          'List each member once',
        )
        .optional(),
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
    })
    .refine(
      (action) => !!action.accountOwner !== !!action.members,
      'Choose exactly one of accountOwner or members',
    )
    .meta({ oneOf: [{ required: ['accountOwner'] }, { required: ['members'] }] }),
  baseAction.extend({
    kind: z.literal('tool'),
    tool: z.string().min(1).max(200),
    accountOwner: z.string().min(1).max(100).optional(),
    inputs: bindings,
    outputs: z.array(z.string().min(1).max(100)).max(30).default([]),
    example: z.json(),
  }),
  baseAction.extend({
    kind: z.literal('whatsapp_template'),
    template: z.uuid(),
    bookingContact: z.uuid(),
    bookingStatus: z.uuid(),
    confirmedValue: z.string().min(1).max(100),
    consent: z.uuid(),
    optOut: z.uuid().optional(),
    variables: templateVariables,
  }),
  /** The current records of one object linked to the person, with these fields. */
  baseAction.extend({ kind: z.literal('list'), object: z.uuid(), fields: ids.min(1) }),
  /** Save a plain-language fact on a record of this object. */
  baseAction.extend({ kind: z.literal('remember'), object: z.uuid() }),
  /** Dates and summaries of the person's own conversations. */
  baseAction.extend({ kind: z.literal('conversations') }),
  /**
   * Search the public web, with the search tool of the model that runs the
   * conversation. The name is the provider's own.
   */
  baseAction.extend({ kind: z.literal('web_search'), name: z.literal('web_search') }),
  /** Make a personal link to a published page. Making it sends nothing. */
  baseAction.extend({ kind: z.literal('page_link'), page: z.uuid(), inputs: bindings }),
  /** Send a registered WhatsApp template to a record of this object. */
  baseAction.extend({
    kind: z.literal('whatsapp_send'),
    object: z.uuid(),
    template: z.uuid(),
    consent: z.uuid(),
    optOut: z.uuid().optional(),
    variables: templateVariables,
  }),
  baseAction.extend({
    kind: z.literal('end'),
    channels: z.tuple([z.literal('voice')]).optional(),
  }),
]);
export const voiceAgentDefinition = z.strictObject({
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
  /** How the agent writes email in its assignments. */
  email: z.strictObject({ style: z.string().max(1000).default('') }).optional(),
});

export type VoiceAgentDefinition = z.infer<typeof voiceAgentDefinition>;
export type CustomerAction = z.infer<typeof customerAction>;

/** The most web searches an agent makes in one request to its model. Anthropic only. */
export const CUSTOMER_WEB_MAX_USES = 5;
export type CustomerChannel = z.infer<typeof customerChannel>;

export const customerTranscript = z
  .array(
    z.strictObject({
      role: z.enum(['customer', 'agent']),
      text: z.string().max(8000),
      at: z.iso.datetime(),
      /** When the line ended, on a call. The gap to the next line is how long the reply took. */
      endedAt: z.iso.datetime().optional(),
      /** The agent chose not to answer this message, and why. */
      noAnswer: z.string().max(500).optional(),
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
  /** The agent read every message and chose to answer none of them. */
  'no_answer_needed',
  ...CUSTOMER_UNANSWERED,
]);
export type CustomerOutcome = z.infer<typeof customerOutcome>;
/**
 * What a call's runtime did beyond the words (spec §10.1): each time the voice
 * model handed work to its backend model, and each action. An action's input
 * and result are kept with the action itself, under the same key.
 */
export const customerTrace = z
  .array(
    z.discriminatedUnion('type', [
      z.strictObject({
        type: z.literal('handoff'),
        id: z.string().min(1).max(250),
        at: z.iso.datetime(),
        endedAt: z.iso.datetime().optional(),
        /** `open`: the call ended before the backend answered. */
        state: z.enum(['completed', 'failed', 'open']),
        /** What the backend model told the voice model. */
        text: z.string().max(4000).default(''),
      }),
      z.strictObject({
        type: z.literal('action'),
        key: z.string().min(1).max(250),
        name: z.string().min(1).max(64),
        /** The hand-off that asked for it. */
        handoff: z.string().min(1).max(250).optional(),
        at: z.iso.datetime(),
        endedAt: z.iso.datetime().optional(),
        outcome: z.enum(['done', 'pending_review', 'refused', 'unknown']),
        /** Saved once the call was over, because the agent promised it and did not save it. */
        afterCall: z.literal(true).optional(),
      }),
    ]),
  )
  .max(300);
export const customerFinish = z.strictObject({
  outcome: customerOutcome,
  summary: z.string().max(1000).default(''),
  transcript: customerTranscript.default([]),
  trace: customerTrace.optional(),
  usage: z
    .strictObject({
      /** Without the tokens read from or written to the prompt cache. */
      inputTokens: z.number().int().min(0).max(1_000_000_000),
      cacheReadTokens: z.number().int().min(0).max(1_000_000_000).optional(),
      /** Written for 5 minutes, the only lifetime the text runtime uses. */
      cacheWriteTokens: z.number().int().min(0).max(1_000_000_000).optional(),
      outputTokens: z.number().int().min(0).max(1_000_000_000),
      webSearches: z.number().int().min(0).max(1_000_000).optional(),
    })
    .optional(),
});

export const customerLineReply = z
  .strictObject({
    status: z.enum(['reply_ready', 'no_answer', 'failed', 'uncertain', 'expired']),
    text: z.string().max(8000).optional(),
    /** With `no_answer`: why the message needed none. */
    reason: z.string().trim().min(1).max(500).optional(),
    usage: customerFinish.shape.usage,
  })
  .refine(({ status, reason }) => status !== 'no_answer' || reason, {
    path: ['reason'],
    message: 'no_answer needs a reason',
  });
/** A file that came with a WhatsApp message, for the runtime to open by the message's ID. */
export type CustomerFile = { messageId: string; type: string };
/** What a claimed message-line job asks of the text runtime (spec §5.4). */
export type CustomerLineJob =
  | {
      task: 'reply';
      message: { id: string; text: string; receivedAt: string; file?: CustomerFile };
    }
  | { task: 'close' };

export type CustomerLineReply = z.infer<typeof customerLineReply>;
export type CustomerTranscript = z.infer<typeof customerTranscript>;
/** The earlier lines a text model reads, each with the file that came with it. */
export type CustomerHistory = Array<CustomerTranscript[number] & { file?: CustomerFile }>;
export type CustomerTrace = z.infer<typeof customerTrace>;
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
        type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
        description?: string;
        pattern?: string;
        maxLength?: number;
        enum?: string[];
        /** `array` only: several listed members. */
        items?: { type: 'string'; enum?: string[] };
        maxItems?: number;
      }
    >;
    required: string[];
    additionalProperties: false;
  };
  effect: 'read' | 'write' | 'send' | 'none';
  end?: true;
  /** Ends a call the agent placed, in silence, because a mailbox or recording answered. */
  voicemail?: true;
  /** Ends a written turn without an answer. */
  noAnswer?: true;
  /** The model's provider runs it: the runtime offers the provider's own search instead. */
  webSearch?: true;
  /** Saves a message for the team: the hand-over action, or another that creates the same object. */
  message?: true;
};
export type CustomerSession = {
  instructions: string;
  /**
   * How many characters at the start of `instructions` are the same for every
   * customer of this agent and channel. The text runtime caches up to there.
   */
  sharedLength: number;
  tools: CustomerTool[];
  /** `outbound`: the agent placed the call, so the person speaks first. */
  opening:
    | { greeting: string; outbound?: true }
    | {
        history: CustomerHistory;
      };
  limits: { deadline: string; silenceSeconds: number; replyLength: number; steps: number };
  model: CustomerModel;
  recording: boolean;
};
/**
 * How a live voice takes turns. The headings and most of the wording are
 * OpenAI's for GPT-Live (developers.openai.com/api/docs/guides/live-prompting).
 */
const turnTaking = [
  'Backchannel policy: Use few backchannels. Acknowledge naturally without competing with the main response.',
  [
    'Interruption policy:',
    '- When the other person interrupts, stop speaking immediately, even in the middle of a sentence.',
    "- Listen until they finish. If they pause, don't resume your explanation or start answering early.",
    "- Respond to their latest request. Don't resume an answer they've replaced.",
    '- After you finish a reply or ask a question, they have the next turn. Give them time to answer. Silence alone is not a reason to follow up, repeat yourself or say goodbye.',
    '- Do not wait for them when the backend returns a result you owe them, or when you are told to speak.',
  ].join('\n'),
];

// Admission and the voice runtime must count and send the same instructions.
export function liveInstructions(session: Pick<CustomerSession, 'instructions' | 'tools'>) {
  const end = session.tools.find((tool) => tool.end)?.name;
  const voicemail = session.tools.find((tool) => tool.voicemail)?.name;
  const ending = [
    'Ending the call:',
    '- The call is over only when the other person says goodbye, asks to stop, or makes clear that they need nothing else, or when your instructions tell you to end it.',
    '- Finishing your task does not end the call. Neither does a pause, or a short reaction such as "nice", "thanks" or "OK, got it": they may still be talking.',
    '- If they ask for something in the same turn as a closing phrase, answer it first.',
    `- Then say one short goodbye, once${end ? `, and delegate ${end} in that same turn` : ''}.`,
  ];
  // The model only speaks and listens, so it must know what to hand over, and when.
  const delegation = session.tools.length > 0 && [
    'Delegation policy:',
    'Backend tools:',
    ...session.tools.map(({ name, description }) => `- ${name}: ${description}`),
    'Delegate to the backend only to run one of these.',
    'Never delegate to think or to look up what you already know. When you delegate, you may say a few words such as "one moment, I\'m checking" in that same turn. Only then: never say it when you are thinking or answering from what you know.',
    'Only an action changes anything. The moment the other person agrees to something an action does, delegate that action, and say it was saved, confirmed, booked or passed on only after it returned done in this call. For pending_review, say only that it was sent for review.',
    voicemail &&
      `If what you hear is a mailbox, a recording, an automatic announcement or a beep, nobody is there: do not speak at all, not even a greeting or a goodbye, and delegate ${voicemail} at once.`,
  ];
  return [
    session.instructions,
    ...turnTaking,
    ending.join('\n'),
    delegation ? delegation.filter(Boolean).join('\n') : undefined,
  ]
    .filter(Boolean)
    .join('\n\n');
}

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
  code?: 'slot_unavailable';
};
