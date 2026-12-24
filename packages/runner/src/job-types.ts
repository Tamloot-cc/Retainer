import { type JobSdkDescription, jobFieldTypeScript, jsonSchemaTypeScript } from '@retainer/shared';

export type { JobSdkDescription } from '@retainer/shared';

const sharedTypes = `
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
type JsonObject = { [key: string]: JsonValue };
type RecordId = string;
type MemberId = string;
type Member = { id: MemberId; name: string; email: string | null; status: 'active' | 'disabled' | 'left' };
type FileId = string;
type Money = { amountMicros: number; currency: string };
type Emails = { primary: string | null; additional?: string[] };
type Phones = { primary: { number: string; countryCode?: string } | null; additional?: { number: string; countryCode?: string }[] };
type Links = { primary: { url: string; label?: string } | null; additional?: { url: string; label?: string }[] };
type FullName = { first?: string; last?: string };
type Address = { street1?: string; street2?: string; city?: string; state?: string; postalCode?: string; country?: string };
type Actor = { type: 'user' | 'integration' | 'agent' | 'system'; id: string; name?: string; via?: string };
type Intent = { scope: 'batch' | 'job'; step: string; item: string };
type NextLook = { reason: string } & ({ at: string } | { delayMs: number });
type Ending =
  | { kind: 'wait'; next?: NextLook }
  | { kind: 'ask'; question: string; options?: string[]; next?: NextLook }
  | { kind: 'finish'; outcome: string };
type JobReport = { ending: Ending; endingProof?: string; notes: JsonObject; log: string; changed: boolean };
type Delivery = { id: string; receivedAt: string } & (
  | { kind: 'start'; payload: { receiptId: string; triggerId?: string; focusRecordId?: string; eventId?: string } }
  | { kind: 'reply'; payload: { eventId: string; connectionId: string | null; threadId: string } }
  | { kind: 'event'; payload: { recordId: string; triggerId?: string } }
  | { kind: 'timer'; payload: { at: string; reason: string } }
  | { kind: 'answer'; payload: { questionId: string; text?: string; option?: string } }
  | { kind: 'note'; payload: { author: Actor; text: string } }
  | { kind: 'action_retry'; payload: { actionId: string } }
  | { kind: 'expiry'; payload: { at: string } }
  | { kind: 'whatsapp_failure'; payload: { actionId: string; reason: string } }
  | { kind: 'call'; payload: { conversationId: string; actionId: string | null; direction: 'outbound' | 'inbound'; outcome: 'answered' | 'abandoned' | 'missed' | 'failed' | 'no_answer' | 'busy' | 'voicemail' | 'canceled'; summary: string; eventId: string | null } }
);
type EffectResult<T> =
  | { actionId: string; status: 'done'; result: T }
  | { actionId: string; status: 'failed' | 'unknown'; errorCode?: string };
type HistoryItem = {
  actionId: string;
  intentKey: string;
  operation: string;
  status: 'pending' | 'done' | 'failed' | 'unknown';
  errorCode?: string;
};
type History = { items: HistoryItem[]; nextCursor: string | null };
type RecordFields = { id: string; createdAt: string; updatedAt: string };
type EventFields = RecordFields & { occurredAt: string; participants: string[]; about: string[] };
type CalendarFields = RecordFields & { participants: string[]; about: string[] };
type RecordPage<T> = { records: T[]; count: number; nextCursor: string | null };
type RecordQuery = { filter?: JsonObject; sort?: { field: string; direction?: 'asc' | 'desc' }[]; limit?: number; cursor?: string };
type RecordWrite = { id: string; fields: Record<string, 'applied' | 'pending_review' | 'superseded'> };
type ContextPack = {
  record: { id: string; object: string; label: string | null; fields: JsonObject };
  linkedRecords: JsonObject[];
  facts: JsonObject[];
  recentEvents: JsonObject[];
  upcoming?: JsonObject[];
  omitted: { linkedRecords: number; facts: number; recentEvents: number };
  tokenEstimate: number;
};
type CalendarQuery = { from: string; to: string; members?: string[]; calendars?: string[]; busyOnly?: boolean };
type CalendarInterval = { start: string; end: string };
type CalendarAvailability = { kind: 'member' | 'calendar'; id: string; busy: CalendarInterval[] } & (
  | { coverage: 'complete' }
  | { coverage: 'unknown'; reason: 'missing' | 'not_ready' | 'stale' | 'outside_window' }
);
type CalendarResult = {
  availability: CalendarAvailability[];
  calendars: {
    id: string;
    kind: 'member' | 'resource';
    owner?: string;
    name: string;
    connected: boolean;
    needsReconnect?: true;
    timeZone: string | null;
    freshness: 'fresh' | 'stale' | 'not_ready';
    syncedAt: string | null;
    coveredFrom: string | null;
    coveredTo: string | null;
    busyBlocks?: CalendarInterval[];
    entries?: { id: string; title: string; startsAt: string; endsAt: string; allDay: boolean; timeZone: string | null; status: string; response?: 'accepted' | 'declined' | 'tentative' | 'needs_action' }[];
  }[];
};
type TimelineKind = 'event' | 'field_change' | 'fact' | 'entry';
type TimelineItem = { kind: TimelineKind; at: string } & JsonObject;
type TimelinePage = { items: TimelineItem[]; nextCursor: string | null };
type TimelineQuery = { types?: TimelineKind[]; eventTypes?: string[]; fields?: string[]; from?: string; to?: string; limit?: number; cursor?: string };
type Previous = {
  jobs: { id: string; state: 'done' | 'stopped' | 'expired'; outcome: string | null; endedAt: string }[];
  sends: { at: string; operation: string; status: 'pending' | 'done' | 'failed' | 'unknown'; jobId: string }[];
};
type OutputSchema =
  | { type: 'string' | 'number' | 'integer' | 'boolean' | 'null'; enum?: readonly (string | number)[]; description?: string }
  | { type: 'array'; items: OutputSchema; maxItems?: number; description?: string }
  | { type: 'object'; properties: Readonly<Record<string, OutputSchema>>; required?: readonly string[]; description?: string };
type Output<S> = S extends { type: 'object'; properties: infer P; required?: infer R }
  ? { [K in keyof P as R extends readonly string[] ? K extends R[number] ? K : never : never]: Output<P[K]> }
    & { [K in keyof P as R extends readonly string[] ? K extends R[number] ? never : K : K]?: Output<P[K]> }
  : S extends { type: 'array'; items: infer I } ? Output<I>[]
  : S extends { enum: readonly (infer V)[] } ? V
  : S extends { type: 'null' } ? null
  : S extends { type: 'boolean' } ? boolean
  : S extends { type: 'integer' | 'number' } ? number
  : S extends { type: 'string' } ? string : never;
`;

/** A set of members reads as `[]` when empty; other optional values read as null. */
const readsNull = (field: { type: string; nullable: boolean; many?: boolean | undefined }) =>
  field.type === 'member' && field.many
    ? false
    : field.nullable || field.type === 'files' || field.type === 'relation';

/** Types include only operations and tool contracts exposed by this version. */
export function jobSdkDeclarations(description: JobSdkDescription): string {
  const aliases: string[] = [];
  const get: string[] = [];
  const evidence: string[] = [];
  const query: string[] = [];
  const upsert: string[] = [];
  const patch: string[] = [];
  const context: string[] = [];
  const timeline: string[] = [];
  const remember: string[] = [];
  const objects = description.objects.toSorted((a, b) =>
    a.schema.name.localeCompare(b.schema.name),
  );
  for (const [index, object] of objects.entries()) {
    const name = JSON.stringify(object.schema.name);
    const record = `JobRecord${index}`;
    const values = `JobValues${index}`;
    const read = object.schema.fields.map(
      (field) =>
        `${JSON.stringify(field.key)}: ${jobFieldTypeScript(field)}${readsNull(field) ? ' | null' : ''}`,
    );
    const write = object.schema.fields
      .filter((field) => !field.readOnly)
      .map(
        (field) =>
          `${JSON.stringify(field.key)}${field.required ? '' : '?'}: ${jobFieldTypeScript(field)}${field.acceptsNull && field.type !== 'json' ? ' | null' : ''}`,
      );
    aliases.push(
      `type ${record} = ${object.schema.isEvent ? 'EventFields' : object.calendar ? 'CalendarFields' : 'RecordFields'} & { ${read.join('; ')} };`,
      `type ${values} = { ${write.join('; ')} };`,
    );
    if (object.get) {
      get.push(`(object: ${name}, id: string): Promise<${record} | null>`);
      context.push(
        `(object: ${name}, id: string, options?: { tokenBudget?: number }): Promise<ContextPack | null>`,
      );
      timeline.push(
        `(object: ${name}, id: string, query?: TimelineQuery): Promise<TimelinePage | null>`,
      );
    }
    if (object.remember && !object.schema.isEvent)
      remember.push(
        `(intent: Intent, object: ${name}, id: string, text: string, source?: string): Promise<EffectResult<{ factId: string }>>`,
      );
    if (object.get && object.schema.isEvent)
      evidence.push(`(object: ${name}, id: string): Promise<string | null>`);
    if (object.query)
      query.push(`(object: ${name}, input?: RecordQuery): Promise<RecordPage<${record}>>`);
    if (object.upsert)
      upsert.push(
        `(intent: Intent, object: ${name}, values: ${values}, source?: string): Promise<EffectResult<RecordWrite>>`,
      );
    if (object.patch)
      patch.push(
        `(intent: Intent, object: ${name}, id: string, values: Partial<${values}>, source?: string): Promise<EffectResult<RecordWrite>>`,
      );
  }
  const calls = description.tools
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map(
      (tool) =>
        `(intent: Intent, name: ${JSON.stringify(tool.name)}, input: ${jsonSchemaTypeScript(tool.input)}): Promise<EffectResult<${jsonSchemaTypeScript(tool.output)}>>`,
    );
  const callable = objects
    .filter((object) => object.get && !object.schema.isEvent)
    .map((object) => JSON.stringify(object.schema.name));
  const messageable = objects
    .filter((object) => object.get && !object.schema.isEvent && !object.calendar)
    .map((object) => JSON.stringify(object.schema.name));
  const methods = Object.entries({
    get,
    query,
    context,
    timeline,
    upsert,
    patch,
    remember,
  }).flatMap(([method, signatures]) =>
    signatures.length ? [`${method}: { ${signatures.join('; ')} };`] : [],
  );
  return `${sharedTypes}
${aliases.join('\n')}
type JobContext = {
  job: { id: string; goal: string; completionCriteria: string; input: ${jsonSchemaTypeScript(description.input)}; focusRecordId: string | null; notes: JsonObject; timer: { at: string; reason: string } | null; previous: Previous | null; sendAllowedAt: string | null };
  run: { id: string; now: string; timeZone: string; finalReason: 'time_limit' | 'run_limit' | null };
  deliveries: Delivery[];
  history: History;
  retainer: {
    records: { ${methods.join('\n')} };
    ${evidence.length ? `events: { content: { ${evidence.join('; ')} } };` : ''}
    ${description.calendar ? 'calendar: { get(query: CalendarQuery): Promise<CalendarResult> };' : ''}
    ${description.members ? 'members(ids?: MemberId[]): Promise<Member[]>;' : ''}
    ${description.whatsapp?.length && messageable.length ? `whatsapp: { send(intent: Intent & { scope: 'job' }, request: { object: ${messageable.join(' | ')}; id: string; template: ${description.whatsapp.map((id) => JSON.stringify(id)).join(' | ')}; variables: Record<string, string> }): Promise<EffectResult<{ status: string; eventId: string | null; reason: string | null }>> };` : ''}
    ${description.calls && callable.length ? `calls: { place(intent: Intent & { scope: 'job' }, request: { object: ${callable.join(' | ')}; id: string; goal: string; opening?: string; number?: string }): Promise<EffectResult<{ conversationId: string }>> };` : ''}
    ${description.pages?.length ? `pages: { link(intent: Intent, request: { page: ${description.pages.map((id) => JSON.stringify(id)).join(' | ')}; inputs?: JsonObject; recipient?: string; context?: string[] }): Promise<EffectResult<{ id: string; url: string; data: JsonObject }>> };` : ''}
    tools: {
      ${calls.length ? `call: { ${calls.join('; ')} };` : ''}
      dispatchRetry(actionId: string): Promise<EffectResult<JsonValue>>;
    };
    ${description.model ? 'model<const S extends OutputSchema>(intent: Intent, request: { instructions: string; input?: JsonValue; output: S }): Promise<EffectResult<Output<S>>>;' : ''}
    ${description.agent ? "agent<const S extends OutputSchema>(intent: Intent & { scope: 'batch' }, request: { instructions: string; input?: JsonValue; includeRunContext?: boolean; output?: S; slots?: Intent[] }): Promise<EffectResult<JobReport & { output?: Output<S> }>>;" : ''}
    history(cursor?: string): Promise<History>;
    validateEnding(ending: Ending): Promise<{ ending: Ending; proof: string }>;
  };
};
`;
}
