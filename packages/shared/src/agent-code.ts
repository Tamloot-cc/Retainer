import { z } from 'zod';
import { AGENT_TOOL_NAME, type AgentToolEffect } from './agents.js';
import { JOB_RUNTIME_LIMITS } from './job-runtime.js';
import { type JsonSchemaSubset, jsonSchemaTypeScript } from './job-sdk.js';

/**
 * An agent's code between the server and the sandbox
 * (docs/specs/agents-rebuild-step-2.md §4 to §6): the compiled file, what it
 * exports, and the two things the runner does with it.
 */

/** Raised when compiled code of an earlier release can no longer run, or `ctx` gives it something else. */
export const AGENT_CODE_PROTOCOL = 2 as const;
/** Where the runner reaches the server for one function call. */
export const AGENT_FUNCTION_PREFIX = '/v1/assignments/functions/';
export const AGENT_CODE_LIMITS = {
  sourceBytes: JOB_RUNTIME_LIMITS.sourceBytes,
  compiledBytes: JOB_RUNTIME_LIMITS.compiledBytes,
  /** A function's result as JSON. A hosted invocation answers with at most 64 KiB. */
  resultBytes: 60_000,
  /** A step's request as JSON. */
  stepBytes: 1024 * 1024,
  steps: 200,
  /** How long one function call may run. A run has AGENT_RUN_SECONDS. */
  runSeconds: 300,
  contextSeconds: 20,
  contextChars: 20_000,
  tools: 50,
  routines: 50,
} as const;

/** Cuts text without leaving half an emoji at the end, which Postgres does not store in JSON. */
export const cutText = (text: string, max: number) =>
  text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.iso.datetime({ offset: true });
const functionName = z.string().regex(AGENT_TOOL_NAME);

export const agentManifestSchema = z.strictObject({
  tools: z
    .array(
      z.strictObject({
        name: functionName,
        description: z.string().min(1).max(4000),
        inputSchema: z.record(z.string(), z.json()),
      }),
    )
    .max(AGENT_CODE_LIMITS.tools),
  routines: z.array(functionName).max(AGENT_CODE_LIMITS.routines),
  context: z.boolean(),
});
/** What a code file exports, read by loading it once in the sandbox. */
export type AgentManifest = z.infer<typeof agentManifestSchema>;

export const agentArtifactSchema = z.strictObject({
  protocol: z.literal(AGENT_CODE_PROTOCOL),
  sourceDigest: digest,
  compiledDigest: digest,
  javascript: z.string().min(1).max(AGENT_CODE_LIMITS.compiledBytes),
});
export type AgentArtifact = z.infer<typeof agentArtifactSchema>;

const invocation = {
  protocolVersion: z.literal(1),
  releaseDigest: digest,
  apiOrigin: z.url({ protocol: /^https?$/ }),
  deadline: timestamp,
};
export const agentCheckInvocationSchema = z.strictObject({
  kind: z.literal('agent_check'),
  ...invocation,
  code: z.string().min(1).max(AGENT_CODE_LIMITS.sourceBytes),
  /** The declarations the code is checked against (`agentCodeDeclarations`). */
  types: z.string().min(1).max(JOB_RUNTIME_LIMITS.sourceBytes),
});
export type AgentCheckInvocation = z.infer<typeof agentCheckInvocationSchema>;

export const agentCheckResultSchema = z.strictObject({
  problems: z
    .array(
      z.strictObject({
        code: z.string().max(100),
        message: z.string().max(2000),
        line: z.int().positive().optional(),
        column: z.int().positive().optional(),
      }),
    )
    .max(100),
  artifact: agentArtifactSchema.optional(),
  manifest: agentManifestSchema.optional(),
});
export type AgentCheckResult = z.infer<typeof agentCheckResultSchema>;
const failed = z.strictObject({
  status: z.literal('failed'),
  code: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/),
});
export const agentCheckExecutionResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('succeeded'), output: agentCheckResultSchema }),
  failed,
]);

export const AGENT_FUNCTION_KINDS = ['tool', 'routine', 'context'] as const;
/** What started an assignment: a member or a client acting for one, a trigger, or other work of its agent. */
export const agentStartedBySchema = z.strictObject({
  kind: z.enum(['member', 'trigger', 'assignment']),
  /** The trigger's name. */
  trigger: z.string().nullable(),
});
export type AgentStartedBy = z.infer<typeof agentStartedBySchema>;
/** What every attempt of one call is given, saved when the call first starts (§6.2). */
export const agentFunctionInputsSchema = z.strictObject({
  now: timestamp,
  timeZone: z.string().min(1).max(100),
  /** Seeds `Math.random` and `crypto`. */
  seed: z.string().min(1).max(200),
  assignment: z.strictObject({
    id: z.uuid(),
    goal: z.string(),
    about: z.uuid().nullable(),
    notes: z.string(),
    /** A call saved before this existed has none. */
    startedBy: agentStartedBySchema.nullable().default(null),
    /** Who its conversations are with. A call saved before this existed has none. */
    contacts: z
      .array(
        z.strictObject({
          channel: z.enum(['whatsapp', 'phone']),
          number: z.string(),
          records: z.array(
            z.strictObject({ id: z.uuid(), object: z.string(), label: z.string().nullable() }),
          ),
          total: z.number().int(),
        }),
      )
      .default([]),
  }),
});
export type AgentFunctionInputs = z.infer<typeof agentFunctionInputsSchema>;

export const agentFunctionInvocationSchema = z.strictObject({
  kind: z.literal('agent_function'),
  ...invocation,
  /** The run and the call, so a hosted invocation can be told apart. */
  runId: z.uuid(),
  actionId: z.uuid(),
  token: z.string().min(1).max(8192),
  artifact: agentArtifactSchema,
  call: z.strictObject({
    kind: z.enum(AGENT_FUNCTION_KINDS),
    name: functionName,
    input: z.json(),
  }),
  inputs: agentFunctionInputsSchema,
  /** What `ctx` offers. */
  tools: z.array(z.string().max(200)).max(200),
});
export type AgentFunctionInvocation = z.infer<typeof agentFunctionInvocationSchema>;

export const agentStepRequestSchema = z.strictObject({
  step: z.string().min(1).max(200),
  tool: z.string().min(1).max(200),
  input: z.json(),
});
export type AgentStepRequest = z.infer<typeof agentStepRequestSchema>;
export const agentStepResultSchema = z.union([
  z.strictObject({ status: z.literal('pending') }),
  z.strictObject({ status: z.literal('done'), result: z.json() }),
  z.strictObject({
    status: z.enum(['failed', 'unknown']),
    code: z.string().max(100),
    message: z.string().max(4000),
  }),
]);
export type AgentStepResult = z.infer<typeof agentStepResultSchema>;

/** One operation of `ctx`, as the check types it. */
export type AgentCodeTool = {
  name: string;
  effect: AgentToolEffect;
  inputSchema: Record<string, unknown>;
  /** An extension tool declares what it returns. Retainer's own are typed by name. */
  outputSchema?: JsonSchemaSubset;
};

const RESULTS: Record<string, string> = {
  describe_schema: 'SchemaDescription',
  search: 'SearchHits',
  query_records: 'RecordList',
  get_context: 'RecordContext',
  get_timeline: 'Timeline',
  get_event_content: 'EventContent',
  get_calendar: 'Calendar',
  get_record: 'RecordRow',
  aggregate_records:
    '{total:number;values:JsonObject[];groups?:JsonObject[];tooManyGroups?:true;issues?:string[]}',
  list_members:
    "{ members: { id:string; name:string; email?:string; role?:string; status:'active'|'disabled'|'left'; you?:true }[]; nextCursor:string|null }",
  list_views: '{ views: { id:string; name:string; [key:string]:any }[] }',
  get_guide: 'string',
  upsert_records:
    '{ compact?: boolean; results: (Written | { error: { code: string; message: string } })[] }',
  upsert_record: 'Written',
  remember: 'Written',
  log_event: 'Written',
  link_event: 'Written',
  email_send: '{ sent: true; messageId?: string } | Settled',
  email_reply: '{ sent: true; messageId?: string } | Settled',
  whatsapp_send: '{ sent: true; messageId?: string } | Settled',
  whatsapp_template_send: '{ sent: true; messageId?: string } | Settled',
  whatsapp_info: 'WhatsAppInfo',
  history_read: 'HistoryData',
  post_update: '{ updateId: string }',
  notes_update: '{ saved: true }',
  wakeup_set: '{ id: string; at: string }',
  wakeup_cancel: '{ cancelled: true }',
  watch_set: 'JsonObject',
  watch_cancel: '{ cancelled: true }',
  page_link: '{ id: string; url: string }',
  phone_call: '{ saved: true }',
  assignment_start: '{ assignmentId: string; started: boolean }',
};

const quoted = (value: string) => JSON.stringify(value);

/** JSON Schema as TypeScript, for the inputs `ctx` takes. What it cannot say stays `JsonValue`. */
export function inputTypeScript(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== 'object' || depth > 12) return 'JsonValue';
  const s = schema as Record<string, unknown>;
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (Array.isArray(s.enum)) return s.enum.map((value) => JSON.stringify(value)).join(' | ');
  const union = (s.anyOf ?? s.oneOf) as unknown[] | undefined;
  if (Array.isArray(union))
    return union.map((item) => `(${inputTypeScript(item, depth + 1)})`).join(' | ');
  if (Array.isArray(s.type))
    return s.type.map((type) => inputTypeScript({ ...s, type }, depth + 1)).join(' | ');
  switch (s.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array':
      return `(${inputTypeScript(s.items, depth + 1)})[]`;
    case 'object': {
      const properties = Object.entries((s.properties ?? {}) as Record<string, unknown>);
      if (!properties.length) return 'JsonObject';
      const required = new Set(Array.isArray(s.required) ? s.required : []);
      return `{ ${properties
        .map(
          ([key, value]) =>
            `${quoted(key)}${required.has(key) ? '' : '?'}: ${inputTypeScript(value, depth + 1)}`,
        )
        .join('; ')} }`;
    }
    default:
      return 'JsonValue';
  }
}

const SHARED_TYPES = `
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
type JsonObject = { [key: string]: JsonValue };
/** A write or a send that a person, the agent or a receipt settled without the tool's own result. */
type Settled = { settled: true };
/** Field values by the field's API name, as Retainer's tools return them. */
type FieldValues = { [field: string]: any };
type RecordRow = { id: string; object?: string; label?: string | null; fields: FieldValues; [key: string]: any };
type RecordList = { records: RecordRow[]; nextCursor?: string | null; [key: string]: any };
type SchemaDescription = {
  objects: {
    nameSingular: string;
    class: string;
    description: string | null;
    fields: {
      name: string;
      label: string;
      description: string | null;
      type: string;
      settings: { options?: { value: string; label: string; [key: string]: any }[]; [key: string]: any };
      isNullable: boolean;
      readOnly: boolean;
      [key: string]: any;
    }[];
    [key: string]: any;
  }[];
  /** How to write a value of each field type. */
  valueFormats: { [type: string]: string };
  [key: string]: any;
};
type RecordContext = {
  /** Each field is { value, writtenBy, observedAt }. */
  record: { id: string; object: string; label: string | null; fields: { [field: string]: { value: any; observedAt: string } } };
  linkedRecords: { object: string; total: number; items: { id: string; title: string | null; [key: string]: any }[] }[];
  facts: { id: string; content: string; validFrom: string }[];
  recentEvents: { id: string; type: string; occurredAt: string; title: string | null; summary: string | null }[];
  [key: string]: any;
};
/** What get_context returns for the record "workspace" or "me". */
type ProfileContext = {
  profile: 'workspace' | 'me';
  label: string | null;
  facts: { id: string; content: string; validFrom: string }[];
};
type SearchHits = { records: { id: string; [key: string]: any }[]; facts: { id: string; [key: string]: any }[]; events: { id: string; [key: string]: any }[] };
type Timeline = { items: { kind: string; id?: string; at: string; [key: string]: any }[]; nextCursor: string | null };
type EventContent = { parts: { id: string; occurredAt: string; text: string; [key: string]: any }[]; nextAfter: string | null; [key: string]: any };
type Calendar = {
  /** One for each schedule asked for. A time is free only where coverage is "complete" and nothing in busy overlaps it. */
  availability: {
    kind: 'member' | 'calendar';
    id: string;
    coverage: 'complete' | 'unknown';
    reason?: string;
    busy: { start: string; end: string }[];
  }[];
  [key: string]: any;
};
/** member: a person, or a client acting for one. trigger: the trigger of that name. assignment: other work of this agent. */
type StartedBy = { readonly kind: 'member' | 'trigger' | 'assignment'; readonly trigger: string | null };
/** Code reads history as fields. A model reads the same entries as text. */
type HistoryData = {
  items: (
    /** event is start, message, call, wakeup, watch, answer, note, peer or another kind. channel and number say who wrote or called, and teammate is true when a member of the workspace wrote it. whatsapp_failure is a message of yours to number that did not arrive. callId reads what was said on a call, and emailId is the event of an email: get_event_content reads it, and email_reply answers it. truncated says that text is longer than what is here. data is all the event came with, such as the outcome of a call, except the transcript. */
    | { kind: 'event'; at: string; event: string; channel: 'whatsapp' | 'phone' | 'email' | null; direction: 'in' | 'out' | null; number: string | null; teammate: boolean; callId: string | null; emailId: string | null; trigger: string | null; recordId: string | null; text: string | null; truncated: boolean; data: any }
    /** status is done, failed, pending or unknown. result is what the tool returned, or { error }. An input, result or data over 20,000 characters is { truncated: true, text }. */
    | { kind: 'action'; at: string; id: string; tool: string; status: string; input: any; result: any }
    /** number is the person whose WhatsApp chat it is in. from is you for this assignment, them for the other side, and other for anyone else who wrote from this number. null when not known, as in an email thread. status says whether a WhatsApp message from here arrived. */
    | { kind: 'message'; at: string; channel: 'whatsapp' | 'email'; number: string | null; from: 'you' | 'them' | 'other' | null; status: 'sent' | 'failed' | 'uncertain' | null; emailId: string | null; title: string | null; text: string; truncated: boolean }
  )[];
  before: string | null;
};
type WhatsAppTemplate = { id: string; name: string; language: string; body: string; variables: string[]; [key: string]: any };
type WhatsAppInfo = {
  number: string;
  templates: WhatsAppTemplate[];
  /** Only when the call gave "to". */
  chat?: {
    to: string;
    records: { id: string; label: string | null }[];
    freeTextUntil: string | null;
    /** The live assignment that has the chat. about is the record it works on. */
    owner: { assignmentId: string; agent: string; goal: string | null; about: string | null; startedBy: StartedBy | null; you: boolean } | null;
  };
};
type Written = { id: string; [key: string]: any };
type InputSchema =
  | { readonly type: 'string'; readonly enum?: readonly string[]; readonly description?: string; readonly minLength?: number; readonly maxLength?: number; readonly format?: string; readonly pattern?: string }
  | { readonly type: 'number' | 'integer'; readonly description?: string; readonly minimum?: number; readonly maximum?: number }
  | { readonly type: 'boolean'; readonly description?: string }
  | { readonly type: 'array'; readonly items: InputSchema; readonly minItems?: number; readonly maxItems?: number; readonly description?: string }
  | ObjectSchema;
type ObjectSchema = { readonly type: 'object'; readonly properties: { readonly [key: string]: InputSchema }; readonly required?: readonly string[]; readonly additionalProperties?: boolean; readonly description?: string };
type Input<S> =
  S extends { readonly type: 'object'; readonly properties: infer P; readonly required: infer R extends readonly string[] }
    ? { [K in keyof P as K extends R[number] ? K : never]: Input<P[K]> } & { [K in keyof P as K extends R[number] ? never : K]?: Input<P[K]> }
  : S extends { readonly type: 'object'; readonly properties: infer P } ? { [K in keyof P]?: Input<P[K]> }
  : S extends { readonly type: 'array'; readonly items: infer I } ? Input<I>[]
  : S extends { readonly enum: readonly (infer V)[] } ? V
  : S extends { readonly type: 'string' } ? string
  : S extends { readonly type: 'number' | 'integer' } ? number
  : S extends { readonly type: 'boolean' } ? boolean
  : JsonValue;
type OutputSchema =
  | { type: 'string' | 'number' | 'integer' | 'boolean' | 'null'; enum?: readonly (string | number)[]; description?: string }
  | { type: 'array'; items: OutputSchema; maxItems?: number; description?: string }
  | { type: 'object'; properties: Readonly<Record<string, OutputSchema>>; required?: readonly string[]; description?: string };
type RoutineEvent = {
  trigger: string;
  record?: { id: string };
  email?: { eventId: string };
  /** Set when a wait this routine asked for has come due. */
  wakeup?: { reason: string };
  /** When the trigger fired. */
  at: string;
};
type RoutineResult = void | { outcome: string } | { wait: { at: string; reason: string } };
type AgentTool = { readonly description: string; readonly input: ObjectSchema; run: Function };
declare function tool<const S extends ObjectSchema>(definition: {
  description: string;
  input: S;
  run(input: Input<S>, ctx: Ctx): unknown;
}): AgentTool;
declare const crypto: { randomUUID(): string; getRandomValues<T extends Uint8Array | Uint16Array | Uint32Array>(array: T): T };
/** Ends the function. The model reads the message. */
declare function refuse(message: string): never;
`;

/** The global types an agent's code is checked against, and the ones a builder is shown. */
export function agentCodeDeclarations(tools: readonly AgentCodeTool[]): string {
  const members = tools
    .toSorted((a, b) => (a.name < b.name ? -1 : 1))
    .map((tool) => {
      const output = tool.outputSchema
        ? `${jsonSchemaTypeScript(tool.outputSchema)}${tool.effect === 'read' ? '' : ' | Settled'}`
        : (RESULTS[tool.name] ?? 'JsonValue');
      const input = inputTypeScript(tool.inputSchema);
      const member = (input: string, output: string) =>
        `  /** ${tool.effect} */\n  ${quoted(tool.name)}(step: string, input: ${input}): Promise<${output}>;`;
      return tool.name === 'get_context'
        ? `${member(`${input} & { record: 'workspace' | 'me' }`, 'ProfileContext')}\n${member(input, output)}`
        : tool.name === 'history_read'
          ? `${member(`${input} & { callId: string }`, '{ callId: string; transcript: string; before: string | null }')}\n${member(input, output)}`
          : member(input, output);
    });
  return `${SHARED_TYPES}
type Ctx = {
  readonly assignment: { readonly id: string; readonly goal: string; readonly about: string | null; readonly notes: string;
    /** What started it. Decide by this and not by the words of the goal, which people change. */
    readonly startedBy: StartedBy | null;
    /** Who its WhatsApp chats and phone calls are with: their number, and the records of any type that have it. At most 100 of them, some of every type: total says how many there are. A number alone does not prove who is there. */
    readonly contacts: readonly { readonly channel: 'whatsapp' | 'phone'; readonly number: string; readonly records: readonly { readonly id: string; readonly object: string; readonly label: string | null }[]; readonly total: number }[] };
  /** When this call first started. It is the same on every attempt. */
  readonly now: string;
  readonly timeZone: string;
${members.join('\n')}
  model<const S extends OutputSchema>(step: string, request: { instructions: string; input?: JsonValue; output: S }): Promise<Input<S>>;
};
`;
}
