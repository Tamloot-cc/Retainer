import type { Actor } from './actor.js';
import type { ObjectCalendar } from './calendars.js';
import type { FieldType, MoneyValue, TextFieldFormat } from './field-types.js';
import type { JobQuestion } from './jobs-api.js';
import type { WorkspaceRole } from './roles.js';
import type {
  CoreRole,
  EventColumn,
  FieldDefinition,
  FieldSettings,
  ObjectClass,
  ObjectDefinition,
  ProfileAlias,
  SchemaChangeStatus,
  SchemaOwner,
  SelectOption,
} from './schema.js';
import { isIdSet, isInverseRelation, isMemberSet } from './schema.js';
export type Scope = 'read' | 'write' | 'schema:write' | 'admin';
export type Session = {
  workspace: { id: string; name: string; slug: string };
  actor: Actor;
  scopes: Scope[];
  /**
   * Whether the credential works for a person, and so has personal memory
   * (`me`): a signed-in person, an app a person connected, or an API key
   * created with "This agent works for me".
   */
  person: boolean;
  /** Present when this deployment can execute Jobs. */
  jobsAvailable?: true;
  /** Present when this deployment can publish calling automations. */
  voiceAvailable?: true;
  /** Present when this deployment runs agents that work by themselves (`RETAINER_AGENTS`). */
  agentsAvailable?: true;
  /** Present when this deployment runs the workspace agent's chat (agent spec §6). */
  agentAvailable?: true;
  /** Pages has an origin, so drafts can be previewed, published and shared. */
  pagesAvailable?: true;
  /** An Admin turned the WhatsApp page on, so members can read the chats. */
  whatsappPage?: true;
};
export type FieldView = Omit<FieldDefinition, 'description' | 'settings'> & {
  description: string | null;
  settings: FieldSettings;
  readOnly: boolean;
  owner: SchemaOwner;
  /**
   * Server behavior depends on the field: it cannot be deleted or reshaped,
   * only renamed, relabeled and described (1.1). Set by Retainer, never by
   * a client.
   */
  isProtected: boolean;
  /** Select option values server code reads; they cannot be removed. */
  protectedOptions?: string[];
  /** An event type's core field: `title` (its label) or `summary`. */
  coreRole?: CoreRole;
  isNullable: boolean;
  isUnique: boolean;
  isFilterable: boolean;
  isSearchable: boolean;
};
export type ObjectView = {
  nameSingular: string;
  namePlural: string;
  labelSingular: string;
  labelPlural: string;
  description: string | null;
  labelField: string | null;
  summaryFields?: string[];
  calendar?: ObjectCalendar | null;
  owner: SchemaOwner;
  /** Server behavior depends on the object: it cannot be deleted (1.1). */
  isProtected: boolean;
  /** `entity` or `event`. Events are created only by logging them (log_event). */
  class: ObjectClass;
  /** Event types only: built-in columns beside the fields, filterable and sortable. */
  eventColumns?: EventColumn[];
  fields: FieldView[];
};
/** References use singular object names and field names in the resulting schema. */
export type WorkspaceBindingsInput = {
  /** `linkedin` is optional: the links field holding each contact's LinkedIn profile. */
  contact: { object: string; emails: string; phones: string; linkedin?: string };
  conversation: { object: string; notes: string };
};

type BindingReference = { id: string; name: string };
export type WorkspaceBindingsView = {
  contact: {
    object: BindingReference;
    label: BindingReference;
    emails: BindingReference;
    phones: BindingReference;
    linkedin?: BindingReference;
  };
  conversation: { object: BindingReference; notes: BindingReference };
};

export const WORKSPACE_BINDING_REQUIREMENTS = {
  contact: {
    object: { class: 'entity', active: true, visible: true },
    label: { types: ['text', 'full_name'], writable: true, nullable: true, unique: false },
    emails: {
      types: ['emails'],
      writable: true,
      nullable: true,
      unique: true,
      normalizedClaims: true,
    },
    phones: { types: ['phones'], writable: true, nullable: true, unique: false },
    linkedin: {
      types: ['links'],
      writable: true,
      nullable: true,
      unique: false,
      optional: true,
    },
    creation: 'Must accept any one of name, email, or phone alone.',
  },
  conversation: {
    object: { class: 'event', active: true, visible: true },
    notes: { types: ['text'], writable: true, nullable: true, unique: false, core: false },
    creation: 'Must accept a title and zero participants with no required business fields.',
  },
} as const;

export const SIMPLE_SIDEBAR_TOOLS = [
  'chat',
  'whatsapp',
  'calendar',
  'dashboards',
  'pages',
  'automations',
  'record',
] as const;
export type SimpleSidebarTool = (typeof SIMPLE_SIDEBAR_TOOLS)[number];
export type SimpleSidebarSelection = { tools: SimpleSidebarTool[]; objectIds: string[] };
export type SimpleSidebarSettings = {
  tools: SimpleSidebarTool[];
  objects: { id: string; name: string; label: string; visible: boolean; required: boolean }[];
};

export type WorkspaceBindingsDiff = {
  from: WorkspaceBindingsInput | null;
  to: WorkspaceBindingsInput;
  affectedVoiceAgents: { id: string; name: string }[];
};

export type SchemaIssue = { path: string; message: string; requirement?: string };

export type SchemaDescription = {
  /** For an agent that works for a person: whether they let it make decisions for them. */
  canActForYourPerson?: { allowed: true; role: 'admin' | 'editor' } | { allowed: false };
  workspace: Session['workspace'] & {
    schemaVersion: number;
    initialized: boolean;
    templates: { name: string; version: number; appliedAt: string }[];
  };
  workspaceBindings: {
    requirements: typeof WORKSPACE_BINDING_REQUIREMENTS;
    current: WorkspaceBindingsView | null;
  };
  objects: ObjectView[];
  /**
   * How to write a value of each field type the objects use
   * (FIELD_VALUE_FORMATS), so an agent gets composite shapes right first time.
   */
  valueFormats: Partial<Record<FieldType, string>>;
  /**
   * Who a member field can hold, when any object has one: at most 100, by
   * name, plus any fixed calendar-blocking members (including former ones).
   * `membersTruncated` when there are more; `list_members` searches them.
   */
  members?: WorkspaceMember[];
  membersTruncated?: true;
  /**
   * What Retainer stores besides records (1.3): facts. Fixed by Retainer and
   * written only through their own tools, never upsert_record.
   */
  builtIns: BuiltInView[];
};
/** A built-in part of every workspace's memory, as describe_schema lists it. */
export type BuiltInView = {
  name: 'fact' | 'comment' | 'memory';
  labelSingular: string;
  labelPlural: string;
  description: string;
  fields: { name: string; type: string; description: string }[];
  /** The MCP tools (and REST routes) that write it. */
  writeWith: string[];
  /** The MCP tools (and REST routes) that read it. */
  readWith: string[];
  /**
   * `memory` only: the memories this credential can name instead of a record
   * ID (personal memory spec 4.4). `workspace` always; `me` when it works
   * for a person.
   */
  profiles?: ProfileAlias[];
};
export type RecordReference = { id: string; object: string; label: string | null };

/**
 * Whether a member can be assigned now: `disabled` and `left` have no access
 * (member-field spec §4.3). Both keep their name on records.
 */
export type MemberStatus = 'active' | 'disabled' | 'left';
/** A member a response mentions, beside the ID its fields hold. */
export type MemberReference = { id: string; name: string; status: MemberStatus };
/** Shown for an ID with no name left anywhere. */
export const UNKNOWN_MEMBER = 'Unknown member';
/**
 * Someone a member field can hold, as `GET /v1/members` and `list_members`
 * return them. `email` is absent for extension credentials, and `email`,
 * `image` and `role` for people who left.
 */
export type WorkspaceMember = MemberReference & {
  email?: string;
  image?: string | null;
  role?: WorkspaceRole;
  /** The person the credential works for. */
  you?: true;
};
export type MemberPage = { members: WorkspaceMember[]; nextCursor: string | null };
/** `GET /v1/members/:id/assignments`: the live records each member field gives someone. */
export type MemberAssignments = {
  assignments: { object: string; field: string; count: number }[];
};
/** A record someone else assigned to the reader lately (member-field spec §8.5). */
export type AssignedItem = {
  record: RecordReference;
  /** The member field's API name and label. */
  field: { name: string; label: string };
  assignedBy: Actor;
  assignedAt: string;
};
/**
 * `GET /v1/assigned`, and `assigned` in `get_context("me")`: news for the
 * person asking, newest first. `truncated` when there are more than fit.
 */
export type AssignedList = { items: AssignedItem[]; truncated?: true };
/** Members a response mentions, by user ID. */
export type MemberReferences = Record<string, MemberReference>;

export type ExtensionRunFieldStatus = 'applied' | 'pending_review' | 'populated' | 'cleared';

export type ExtensionRunInspection = {
  input: {
    trigger: string;
    record: RecordReference | null;
    operation: string | null;
    changedFields: string[];
  };
  output: {
    fields: { label: string; status: ExtensionRunFieldStatus }[];
  };
  timing: {
    queueMs: number | null;
    latestAttemptMs: number | null;
  };
};
/** The event a claim cites. */
export type SourceReference = {
  id: string;
  /** The event type's API name. */
  type: string;
  title: string | null;
  occurredAt: string;
};
export type AssertionView = {
  id: string;
  recordId: string;
  object: string;
  recordLabel: string | null;
  field: string;
  value: unknown;
  currentValue: unknown;
  status: 'active' | 'superseded' | 'pending_review' | 'rejected' | 'retracted';
  reason: 'outranked' | 'low_confidence' | 'unique_conflict' | null;
  actor: Actor;
  confidence: number;
  /** The event record the claim cites, if any. */
  sourceRecordId: string | null;
  /** One of the values `log_event` wrote when the event was logged (6.2). */
  isInitial: boolean;
  observedAt: string;
  createdAt: string;
  source: SourceReference | null;
  conflictingRecord: RecordReference | null;
  relationReferences?: Record<string, RecordReference>;
  members?: MemberReferences;
  reviewedBy: Actor | null;
  reviewedAt: string | null;
};
export type Provenance = {
  pendingAssertion?: AssertionView | null;
  assertion: AssertionView | null;
  pendingAssertionIds: string[];
};
export type CalendarEntryReference = {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  allDay: boolean;
  timeZone: string | null;
  status: string;
  via: { link: 'participant' | 'about'; through?: string };
};
export type PresentedRecord = {
  id: string;
  object: string;
  label: string | null;
  fields: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  createdBy: Actor;
  updatedBy: Actor;
  provenance?: Record<string, Provenance>;
  relationReferences?: Record<string, RecordReference>;
  /** With `include: ["memberReferences"]`: every member the fields name. */
  members?: MemberReferences;
  /** Event records only: their built-in columns and links. */
  event?: EventDetails;
  calendar?: { participants: Participants; about: string[]; managed: boolean };
  upcoming?: CalendarEntryReference[];
  /** With `include=counts`: what the record's tabs hold, so they open with their numbers. */
  counts?: RecordCounts;
};
/**
 * How many items a record's tabs hold. `linked` is shown on
 * entities and `claims` on events. Activity has no count: gathering a wide
 * rollup fan-out to count it is what the rollup query avoids (1.3).
 */
export type RecordCounts = {
  comments: number;
  facts: number;
  linked: number;
  claims: number;
};
/**
 * A person's remark on a record (C1): plain text, not an event, not an
 * assertion and never evidence. `editedAt` is null until the body changes.
 */
/** The longest comment, in characters. */
export const MAX_COMMENT_LENGTH = 10_000;
export type PresentedComment = {
  id: string;
  /** The record it is on: the survivor, after a merge. */
  record: string;
  body: string;
  author: Actor;
  createdAt: string;
  updatedAt: string;
  editedAt: string | null;
};
/** `GET /v1/records/:id/comments`: newest first, with the record's total. */
export type CommentPage = {
  record: string;
  items: PresentedComment[];
  total: number;
  nextCursor: string | null;
};
export type WriteResponse = {
  id: string;
  created: boolean;
  fields: Record<string, 'applied' | 'pending_review' | 'superseded'>;
  record: PresentedRecord;
};
/** One result per item, in the order passed to `POST /v1/records/upsert`. */
export type UpsertRecordsResponse = {
  results: (
    | WriteResponse
    | { error: { code: string; message: string; details?: Record<string, unknown> } }
  )[];
};
/** How an event is attached to a record (7.1). */
export const EVENT_ATTACHMENTS = ['participant', 'about', 'field'] as const;
export type EventAttachment = (typeof EVENT_ATTACHMENTS)[number];
export type GroupMatch = {
  field: string;
  granularity?: (typeof AGGREGATE_GRANULARITIES)[number];
  values: (string | null)[];
  exclude?: boolean;
};
export type QueryInput = {
  view?: string;
  groupMatch?: GroupMatch;
  search?: string;
  /**
   * Event types only: events directly attached to this record, as a
   * participant, `about` it, or through one of the event's relation fields.
   */
  linked?: { record: string; link?: EventAttachment };
  filter?: Record<string, unknown>;
  sort?: { field: string; direction: 'asc' | 'desc' }[];
  limit?: number;
  cursor?: string;
  include?: string[];
};
export type RecordPage = {
  issues?: string[];
  records: PresentedRecord[];
  nextCursor: string | null;
  relationReferences?: Record<string, RecordReference>;
  members?: MemberReferences;
};
/**
 * The columns every event type shares, which `POST /v1/events/query` filters
 * and sorts by. `type` is a filter only, beside these.
 */
export const EVENT_QUERY_COLUMNS = [
  'occurredAt',
  'channel',
  'externalId',
  'id',
  'createdAt',
  'updatedAt',
] as const;
export type EventQueryColumn = (typeof EVENT_QUERY_COLUMNS)[number];
/**
 * `POST /v1/events/query` input, and `query_records` with `object: "event"`:
 * events of every visible event type. Filters take only the shared columns
 * and `type` (the event type's API name, with `eq`, `neq` and `in`; not a sort);
 * `search` matches the core title and summary. Newest first by default.
 */
export type EventQueryInput = Omit<QueryInput, 'filter' | 'sort' | 'view' | 'groupMatch'> & {
  filter?: Record<string, unknown>;
  sort?: { field: EventQueryColumn; direction: 'asc' | 'desc' }[];
};
/** An event in a cross-type page: its type's API name, fields, and built-in columns and links. */
export type EventRecord = PresentedRecord & { type: string; event: EventDetails };
/**
 * A page of `POST /v1/events/query`. With `include: ["relationReferences"]`,
 * `relationReferences` labels every record the page names: relation values,
 * participants, candidates and `about` records.
 */
export type EventPage = {
  records: EventRecord[];
  nextCursor: string | null;
  relationReferences?: Record<string, RecordReference>;
  members?: MemberReferences;
};
export type DecisionResult = {
  assertionId: string;
  status: 'accepted' | 'rejected';
  fields?: WriteResponse['fields'];
  record: PresentedRecord;
};
export type UnresolvedParticipant = {
  eventId: string;
  position: number;
  handle: string | null;
  role: string | null;
  occurredAt: string;
  title: string | null;
  deletedRecordIds: string[];
};
export type MergeSuggestion = {
  id: string;
  recordIds: [string, string];
  /** The two records' object and label, for live records only (7.2, rule 3). */
  records: RecordReference[];
  reason: string;
  createdAt: string;
};
/** `POST /v1/records/:id/merge` (4.2). */
export type MergeResult = {
  /** The surviving record. */
  id: string;
  /** The record merged into it; reads of it now return the survivor. */
  mergedId: string;
  /** False when it was already merged into the survivor (idempotent by state). */
  merged: boolean;
  /** Other records whose relations to the merged record now point at the survivor. */
  recomputedRecordIds: string[];
  record: PresentedRecord;
};
/** `GET /v1/records/:id/delete-impact`: the other records a delete would take with it. */
export type DeleteImpact = {
  id: string;
  /** Records deleted through cascading relations, at any depth, counted by object. */
  records: { object: string; count: number }[];
};
/** `POST /v1/records/delete-impact`: the same for several records deleted together. */
export type BulkDeleteImpact = {
  /** The records asked about, after following merges. */
  ids: string[];
  /** Other records the deletes would take with them, counted by object. */
  records: { object: string; count: number }[];
};
/** `POST /v1/review/merges/:id/dismiss`. */
export type MergeSuggestionDecision = {
  id: string;
  status: 'dismissed';
};
export type DeletionRequestStatus = 'pending' | 'approved' | 'declined';
/** An agent's request to delete records, waiting for a person. */
export type DeletionRequest = {
  id: string;
  /** The requested records that are still live. */
  records: RecordReference[];
  reason: string;
  requestedBy: Actor;
  createdAt: string;
};
/** `GET /v1/deletion-requests/:id`. */
export type DeletionRequestDetail = DeletionRequest & {
  status: DeletionRequestStatus;
  /** What else would be deleted with the records, counted by object. */
  related: DeleteImpact['records'];
  /** Identifies exactly what is shown here; approving sends it back. */
  fingerprint: string;
  /** Whether the records, or what goes with them, changed since the request. */
  changed: boolean;
  /** Where a person decides it in the web app. */
  reviewPath: string;
};
/** `POST /v1/deletion-requests/:id/approve` and `/decline`. */
export type DeletionDecision = {
  id: string;
  status: Exclude<DeletionRequestStatus, 'pending'>;
  deletedRecordIds: string[];
};
export type ReviewCollection =
  | 'pendingAssertions'
  | 'unresolvedParticipants'
  | 'mergeSuggestions'
  | 'deletionRequests'
  | 'jobQuestions';
export type ReviewQueue = {
  pendingAssertions: AssertionView[];
  unresolvedParticipants: UnresolvedParticipant[];
  mergeSuggestions: MergeSuggestion[];
  deletionRequests: DeletionRequest[];
  jobQuestions?: JobQuestion[];
  totals: Record<Exclude<ReviewCollection, 'jobQuestions'>, number> & { jobQuestions?: number };
  nextCursors: Record<Exclude<ReviewCollection, 'jobQuestions'>, string | null> & {
    jobQuestions?: string | null;
  };
};
export type Page<T> = { items: T[]; nextCursor: string | null };
/**
 * Where a fact is: a record's ID, or for workspace and personal memory the
 * alias agents use, never the profile's ID (personal memory spec 4.4).
 */
export type FactPlace =
  { record: string; profile?: never } | { profile: ProfileAlias; record?: never };
export type PresentedFact = FactPlace & {
  status?: 'current' | 'retracted' | 'superseded' | 'ended';
  id: string;
  content: string;
  kind: 'stated' | 'inferred';
  validFrom: string;
  validTo: string | null;
  writtenBy: Actor;
  sources: FactSource[];
};
/**
 * An event a fact rests on, with the quote the agent chose. A fact with no
 * sources rests on its author (`writtenBy`).
 */
export type FactSource = { event: string; quote: string | null };
export type UnmatchedReason = 'no_match' | 'phone_only' | 'deleted_record' | 'ambiguous';
export type MatchedParticipant = {
  response?: import('./calendars.js').CalendarResponse;
  /** The participant link's ID, for `DELETE /v1/events/:id/participants/:participantId`. */
  id: string;
  handle: string | null;
  role: string | null;
  recordId: string;
};
export type UnmatchedParticipant = {
  response?: import('./calendars.js').CalendarResponse;
  id: string;
  handle: string | null;
  role: string | null;
  reason: UnmatchedReason;
  candidates?: string[];
};
export type Participant = MatchedParticipant | UnmatchedParticipant;
export type Participants = { matched: MatchedParticipant[]; unmatched: UnmatchedParticipant[] };
/** An event record's built-in columns and links (1.3), beside its fields. */
export type EventDetails = {
  whatsappDelivery?: {
    status: import('./whatsapp-templates.js').WhatsAppDeliveryStatus;
    reason: string | null;
  };
  conversation?: {
    id: string;
    agent: string;
    version: string;
    line: string | null;
    channel: 'voice' | 'text';
    direction: 'inbound' | 'outbound';
    durationMs: number;
    messages: number;
    outcome: import('./voice-agents.js').CustomerFinish['outcome'];
    actions: Array<{
      name: string;
      outcome: import('./voice-agents.js').CustomerActionResult['outcome'];
    }>;
  };
  /**
   * The event has full text beyond its summary (an email's body, a
   * transcript): read it with `GET /v1/events/:id/content` or get_event_content.
   */
  content?: true;
  /**
   * Part of a LinkedIn conversation synced from Companion: deleting it deletes
   * the whole conversation and stops it from syncing again.
   */
  linkedInSync?: true;
  /** Managed evidence is immutable; explicit reads preserve superseded citations. */
  source?: {
    sourceItemId: string;
    revisionId: string;
    current: boolean;
    previousEventId: string | null;
  };
  occurredAt: string;
  /** Null only on an event whose identity `forget` cleared before its removal. */
  channel: string | null;
  externalId: string | null;
  /** The core title and summary, whatever the fields are named. */
  title: string | null;
  summary: string | null;
  /** Who took part. */
  participants: Participants;
  /** Records the event concerns, e.g. a meeting's company or project (1.3). */
  about: string[];
  /**
   * The recording this event was logged from (recording spec §7): play it
   * and read its timed transcript with `/v1/recordings/:id`.
   */
  recording?: {
    id: string;
    durationMs: number | null;
    transcript: 'pending' | 'ready' | 'failed' | 'off';
    notesStatus?: import('./recordings.js').RecordingNotesStatus;
    partial: boolean;
    calendarEntry: string | null;
    audio: boolean;
  };
};
/**
 * How an event is attached to the record whose history lists it (7.1). An
 * event attached in several ways appears once, with this precedence.
 */
export type Via =
  | { kind: 'participant' }
  | { kind: 'about' }
  /** The event's own relation field points at the record (6.3). */
  | { kind: 'field'; field: string }
  /** Rolled up from `record`, which the event is attached to, through `field` (7.2). */
  | { kind: 'rollup'; field: string; record: string };
/** An event in a record's history, as context packs list it. */
export type EventItem = {
  id: string;
  /** The event type's API name. */
  type: string;
  occurredAt: string;
  title: string | null;
  summary: string | null;
  via: Via;
};
/** The kinds of item in a record's timeline (8), in their order at equal times. */
export const TIMELINE_ITEM_KINDS = ['event', 'field_change', 'fact', 'entry'] as const;
export type TimelineItemKind = (typeof TIMELINE_ITEM_KINDS)[number];
/**
 * One item of `GET /v1/records/:id/timeline` (8), newest `at` first. An
 * event is in the record's event history (7.1, 7.2). A field_change is a
 * value asserted for one of the record's fields: `current` says whether it
 * is the value the record holds now, and one that is not may never have
 * been. It carries the asserted value (a set's whole membership), not a
 * diff. A fact is current, superseded or ended; retracted ones are left out.
 */
export type TimelineItem =
  | ({ kind: 'entry'; at: string } & CalendarEntryReference)
  | {
      kind: 'event';
      id: string;
      /** When it happened. */
      at: string;
      /** The event type's API name. */
      type: string;
      title: string | null;
      summary: string | null;
      via: Via;
    }
  | {
      kind: 'field_change';
      /** The assertion's ID. */
      id: string;
      /** When the value was observed. */
      at: string;
      field: string;
      value: unknown;
      status: 'active' | 'superseded';
      /** Whether this is the value the record holds now. */
      current: boolean;
      actor: Actor;
      confidence: number;
      /** The event it cites, if that is live and visible. */
      source: SourceReference | null;
      relationReferences?: Record<string, RecordReference>;
      members?: MemberReferences;
    }
  | {
      kind: 'fact';
      id: string;
      /** When it became true (`validFrom`). */
      at: string;
      content: string;
      factKind: 'stated' | 'inferred';
      status: 'current' | 'superseded' | 'ended';
      validTo: string | null;
      writtenBy: Actor;
      sources: FactSource[];
    };
export type TimelinePage = FactPlace & { items: TimelineItem[]; nextCursor: string | null };
/** An event in `GET /v1/records/:id/events`: the full event and how it is attached. */
export type AttachedEvent = PresentedRecord & { event: EventDetails; via: Via };
/**
 * A page of `GET /v1/records/:id/events`, with a reference for every record
 * its events name (participants, candidates, `about`, rollup sources).
 */
export type AttachedEventPage = Page<AttachedEvent> & {
  /** All available sources on the first unfiltered page. */
  channels?: string[];
  references: Record<string, RecordReference>;
  members?: MemberReferences;
};
/** Record page activity is a view for people. Comments and job reports stay outside evidence. */
export const RECORD_ACTIVITY_KINDS = ['event', 'entry', 'job', 'field_change', 'comment'] as const;
export type RecordActivityKind = (typeof RECORD_ACTIVITY_KINDS)[number];
export type ActivityJob = { id: string; name: string };
export type RecordActivityItem =
  | (Pick<AttachedEvent, 'id' | 'object' | 'event' | 'via'> & {
      kind: 'event';
      at: string;
      job?: ActivityJob;
    })
  | Extract<TimelineItem, { kind: 'field_change' | 'entry' }>
  | { kind: 'comment'; id: string; at: string; body: string; author: Actor }
  | {
      kind: 'job';
      id: string;
      at: string;
      job: ActivityJob;
      state: import('./jobs-api.js').JobState;
      summary: string;
    };
export type RecordActivityPage = Page<RecordActivityItem> &
  Pick<AttachedEventPage, 'channels' | 'references'>;

/** `POST /v1/events` input (6.2). */
export type LogEventInput = {
  /** The event type's API name, e.g. "conversation". */
  type: string;
  /** The source system or account, part of the event's identity, e.g. "gmail". */
  channel: string;
  externalId?: string;
  occurredAt: string;
  title?: string;
  summary?: string;
  /** The event type's other fields, by name; not title or summary. */
  fields?: Record<string, unknown>;
  participants?: { handle?: string; recordId?: string; role?: string }[];
  about?: string[];
};
/**
 * Links added by this write, including existing unmatched participants resolved
 * in place in `participants.matched` (their link IDs stay the same).
 */
export type AddedLinks = { participants: Participants; about: string[] };
/** `POST /v1/events` result (6.2); `added` is set when it was logged before. */
export type LogEventResult = {
  id: string;
  type: string;
  created: boolean;
  participants: Participants;
  about: string[];
  added?: AddedLinks;
};
/** How far deleting events reached (6.4). */
export type EventRetraction = {
  /** Field assertions that cited the events and no longer count. */
  retractedAssertions: number;
  /** Records whose field values were recomputed (rule 2.4). */
  recomputedRecordIds: string[];
  /** Facts hidden because a deleted event was their last live source. */
  hiddenFactIds: string[];
};
/** `DELETE /v1/events/:id`. */
export type RetractEventResult = EventRetraction & { id: string; deleted: true };
/**
 * `POST /v1/events/move` (1.3): changes the type of logged events, keeping
 * their IDs, identities, links and the claims that cite them.
 */
export type MoveEventsInput = {
  /** The event type the events have now (API name). */
  from: string;
  /** The event type they move to (API name). */
  to: string;
  /** Only these events of `from` (at most 1000); without it, every live event of `from`. */
  events?: string[];
  /**
   * Source field name to target field name, for fields whose names differ.
   * The rest map by name; title and summary always map to the target's.
   */
  fields?: Record<string, string>;
  /** Source fields whose values may be deleted because the target has no field for them. */
  drop?: string[];
  /**
   * Target field values for moved events that have none for that field,
   * written as if logged with the event, e.g. `{ "medium": "meeting" }`.
   */
  defaults?: Record<string, unknown>;
  /** Check the move and report what it would do, changing nothing. */
  dryRun?: boolean;
};
export type MoveEventsResult = {
  /** The move's entry in the log; null for a dry run or when nothing moved. */
  id: string | null;
  dryRun: boolean;
  from: string;
  to: string;
  /** IDs of the events moved (or that would move), in ID order. */
  eventIds: string[];
  /** How each source field mapped, and how many moved events had claims for it. */
  fields: { from: string; to: string; events: number }[];
  /** Fields listed in `drop`: the events and assertions whose values were deleted. */
  dropped: { field: string; events: number; assertions: number }[];
  /** Defaults written: to how many events each one was. */
  defaults: { field: string; events: number }[];
};
/** `DELETE /v1/records/:id`: the records deleted and, for events, what they retracted. */
export type DeleteRecordResult = Partial<EventRetraction> & {
  id: string;
  deleted: true;
  deletedRecordIds: string[];
};
/** A new object in a schema change's diff, with its label field by API name. */
export type SchemaDiffObject = {
  universalId: string;
  nameSingular: string;
  namePlural: string;
  labelSingular: string;
  labelPlural: string;
  description: string | null;
  labelField: string | null;
  summaryFields?: string[];
  calendar?: ObjectCalendar | null;
  isProtected: boolean;
  class: ObjectClass;
  owner: SchemaOwner;
  /** The label field's label, as the change leaves it. */
  labelFieldLabel: string | null;
};
/** A new field in a schema change's diff, with relation settings by API name. */
export type SchemaDiffField = {
  universalId: string;
  name: string;
  label: string;
  description: string | null;
  type: FieldType;
  settings: FieldSettings;
  isNullable: boolean;
  isUnique: boolean;
  isFilterable: boolean;
  isSearchable: boolean;
  isProtected: boolean;
  coreRole: CoreRole | null;
  owner: SchemaOwner;
};
/**
 * The object a step of a diff touches: its API name, label and class as the
 * change leaves them, found by universal ID on the server, so a client shows
 * the step without matching names to its own copy of the schema.
 */
export type DiffObjectRef = {
  objectId: string;
  object: string;
  objectLabel: string;
  objectClass: ObjectClass;
};
/** The field a step touches, with its label and type as the change leaves them. */
export type DiffFieldRef = DiffObjectRef & {
  fieldId: string;
  field: string;
  fieldLabel: string;
  fieldType: FieldType | null;
};
/** An object a new relation links to, with its labels as the change leaves them. */
export type DiffTargetLabel = { singular: string; plural: string };
/**
 * One step of what a schema change does, as the engine computed it: the net
 * difference between the schema before and after, with objects and fields
 * matched by universal ID (`objectId`, `fieldId`), so a rename is a rename.
 * `from` is the value before the change and `to` the value after. Names
 * and labels (`object`, `objectLabel`, `field`, `fieldLabel`, `fromLabel`,
 * `toLabel`, `targetLabels`) are found by universal ID as the change leaves
 * them: what it creates, renames or relabels, and for any other part its
 * current name and label. `optionLabel` is a removed option's label before
 * the change.
 */
export type SchemaDiffOperation =
  | { kind: 'create_object'; object: SchemaDiffObject }
  | (DiffObjectRef & {
      kind: 'update_object';
      property: 'labelSingular' | 'labelPlural' | 'description';
      from: string | null;
      to: string | null;
    })
  | (DiffObjectRef & {
      kind: 'update_object';
      property: 'summaryFields';
      from: string[];
      to: string[];
    })
  | (DiffObjectRef & {
      kind: 'update_object';
      property: 'calendar';
      from: ObjectCalendar | null;
      to: ObjectCalendar | null;
    })
  | (DiffObjectRef & {
      kind: 'update_object';
      property: 'labelField';
      from: string | null;
      to: string | null;
      fromLabel: string | null;
      toLabel: string | null;
    })
  | (DiffObjectRef & {
      kind: 'rename_object';
      from: { nameSingular: string; namePlural: string };
      to: { nameSingular: string; namePlural: string };
    })
  | (DiffObjectRef & { kind: 'deprecate_object' | 'protect_object' })
  | (DiffObjectRef & {
      kind: 'create_field';
      field: SchemaDiffField;
      /** A new relation's targets, in the order of its settings. */
      targetLabels?: DiffTargetLabel[];
    })
  | (DiffFieldRef & {
      kind: 'update_field';
      property:
        | 'label'
        | 'description'
        | 'isNullable'
        | 'isUnique'
        | 'isFilterable'
        | 'isSearchable'
        | 'rollUpEvents'
        | 'format';
      from: string | boolean | null;
      to: string | boolean | null;
    })
  | (DiffFieldRef & { kind: 'rename_field'; from: string; to: string })
  | (DiffFieldRef & { kind: 'deprecate_field' | 'protect_field' })
  | (DiffFieldRef & { kind: 'add_option'; option: SelectOption })
  | (DiffFieldRef & { kind: 'update_option'; value: string; from: string; to: string })
  | (DiffFieldRef & {
      kind: 'remove_option';
      value: string;
      optionLabel: string;
    });
export type SchemaChange = {
  id: string;
  status: SchemaChangeStatus;
  /** What the change does, as the engine computed it when it was proposed or applied. */
  operations: SchemaDiffOperation[];
  request: SchemaOperation[];
  workspaceBindings?: WorkspaceBindingsInput;
  workspaceBindingsDiff?: WorkspaceBindingsDiff;
  issues?: SchemaIssue[];
  isDestructive: boolean;
  template?: string;
  reason: string | null;
  requestedBy: Actor;
  decidedBy: Actor | null;
  appliedVersion: number | null;
  error: string | null;
  createdAt: string;
  decidedAt: string | null;
};
/** Public request operations; the schema engine remains the validator. */
export type SchemaOperation =
  | { op: 'create_object'; object: ObjectDefinition }
  | {
      op: 'update_object';
      object: string;
      labelSingular?: string;
      labelPlural?: string;
      description?: string | null;
      labelField?: string;
      /** Replace the entity header fields in display order. An empty array clears them. */
      summaryFields?: string[];
      calendar?: ObjectCalendar | null;
    }
  | { op: 'rename_object'; object: string; nameSingular: string; namePlural: string }
  | { op: 'delete_object'; object: string }
  | { op: 'create_field'; object: string; field: FieldDefinition }
  | ({
      op: 'update_field';
      object: string;
      field: string;
      description?: string | null;
      rollUpEvents?: boolean;
      format?: TextFieldFormat;
    } & Partial<
      Pick<
        FieldDefinition,
        'label' | 'isNullable' | 'isUnique' | 'isFilterable' | 'isSearchable' | 'type'
      >
    >)
  | { op: 'rename_field'; object: string; field: string; name: string }
  | { op: 'delete_field'; object: string; field: string }
  | { op: 'add_option'; object: string; field: string; option: SelectOption }
  | { op: 'update_option'; object: string; field: string; value: string; label: string }
  | { op: 'remove_option'; object: string; field: string; value: string };
export type SchemaChangeResult = {
  status: SchemaChangeStatus | 'unchanged';
  change: SchemaChange | null;
  schemaVersion: number;
  recordIds?: string[];
};
export type TemplateView = {
  name: string;
  version: number;
  label: string;
  description: string;
  applied: boolean;
  adds: {
    objects: { name: string; fields: string[] }[];
    fields: { object: string; field: string }[];
  };
};
/**
 * `POST /v1/search` input (5.1), in Postgres `websearch_to_tsquery` syntax;
 * every word also matches as a prefix, and accents are ignored.
 */
export type SearchInput = {
  query: string;
  limit?: number;
  /** Include compact identifying details and labels for related records (for search UIs). */
  includeContext?: boolean;
};
export type RecordHit = {
  id: string;
  object: string;
  label: string | null;
  /** `text`: a full-text match. `similar_label`: the fuzzy fallback on the label. */
  match: 'text' | 'similar_label';
  /** Primary email, phone or website, when context was requested. */
  detail?: string;
};
export type FactHit = FactPlace & { id: string; content: string; validFrom: string };
export type EventHit = {
  id: string;
  /** The event type's API name. */
  type: string;
  occurredAt: string;
  title: string | null;
  summary: string | null;
  /** Live records linked to it, as participants or `about`; possibly none or several. */
  records: string[];
  /** "content" when the words matched only the event's full text, not its title or summary. */
  match?: 'content';
};
/** The full text behind an event, oldest part first (1.3). */
export type EventContentPage = {
  /** One part for a standalone event; each message, for a conversation thread. */
  parts: {
    id: string;
    occurredAt: string;
    originalDate: string | null;
    text: string;
    whatsapp?: { direction: 'inbound' | 'outbound'; sender: string; failed: boolean };
  }[];
  /** Pass as `after` for the next page; null on the last page. */
  nextAfter: string | null;
  /**
   * For a recorded meeting: each speaker as the text writes it (`Speaker 1`),
   * with the name a person or agent set (recording spec §8.2).
   */
  speakers?: {
    speaker: string;
    label: string;
    name: string | null;
    recordId: string | null;
  }[];
};
/** Each list is ranked on its own; scores are not comparable across lists. */
export type SearchResult = {
  records: RecordHit[];
  facts: FactHit[];
  events: EventHit[];
  /** Visible records named by facts and events; included only when context was requested. */
  references?: Record<string, RecordReference>;
};
/** `GET /v1/records/:id/context` input (6.2). */
export type ContextInput = { tokenBudget?: number };
/** A current field value with who wrote it and when it was true at the source. */
export type ContextField = { value: unknown; writtenBy: Actor; observedAt: string };
export type LinkedRecord = {
  id: string;
  title: string | null;
  object: string;
  /** The relation field's API name and which record owns it. */
  via: { field: string; on: 'anchor' | 'linked' };
  selects: Record<string, unknown>;
};
export type LinkedRecordPage = {
  items: LinkedRecord[];
  nextCursor: string | null;
  /** Counts by object API name, across all pages for the selected filter. */
  totals: Record<string, number>;
};
export type LinkedRecordGroup = {
  object: string;
  total: number;
  items: Omit<LinkedRecord, 'object'>[];
};
export type ContextFact = {
  id: string;
  content: string;
  validFrom: string;
  writtenBy: Actor;
  /** Live events the fact rests on; none when it rests on its author. */
  sources: string[];
};
export type ContextPack = {
  upcoming?: CalendarEntryReference[];
  record: {
    id: string;
    object: string;
    label: string | null;
    fields: Record<string, ContextField>;
  };
  linkedRecords: LinkedRecordGroup[];
  facts: ContextFact[];
  /** Events attached to the record, newest first, each with how (`via`). */
  recentEvents: EventItem[];
  /** Every member the record's fields name. */
  members?: MemberReferences;
  /** Items of each section left out to fit the budget. */
  omitted: { linkedRecords: number; facts: number; recentEvents: number };
  tokenEstimate: number;
};
/**
 * `get_context("workspace")` and `get_context("me")` (personal memory spec
 * 4.4): a profile's current facts, newest first, fitted to the budget. `me`
 * adds what others assigned to the person lately (member-field spec §8.5).
 */
export type ProfileContextPack = {
  profile: ProfileAlias;
  /** The workspace's name, or the person's. */
  label: string | null;
  facts: ContextFact[];
  /** `me` only, when something was assigned. */
  assigned?: AssignedList;
  omitted: { facts: number };
  tokenEstimate: number;
};
/**
 * `GET /v1/agent-briefing` (agent view spec §7): what Retainer tells every
 * agent that connects. The instructions the MCP server announces, its tools as
 * `tools/list` returns them for this caller, and the guides `get_guide` serves.
 */
export type AgentBriefing = {
  instructions: string;
  tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
  guides: { name: string; description: string; markdown: string }[];
};
/** `POST /v1/records/:id/merge` input (4.2). */
export type MergeInput = {
  /** The record merged into the one in the path; it is soft-deleted. */
  recordId: string;
  /** Values the survivor should end with, by field name. */
  values?: Record<string, unknown>;
};
/**
 * What a list footer can compute over the records a filter matches. Counts
 * and percentages work on every field a record holds; the rest depend on the
 * type (`aggregateOps`).
 */
export const AGGREGATE_OPS = [
  'countEmpty',
  'countNotEmpty',
  'percentEmpty',
  'percentNotEmpty',
  'countUnique',
  'sum',
  'avg',
  'min',
  'max',
] as const;
export type AggregateOp = (typeof AGGREGATE_OPS)[number];
const EMPTINESS: AggregateOp[] = ['countEmpty', 'countNotEmpty', 'percentEmpty', 'percentNotEmpty'];
/**
 * The aggregates a field supports: none for an inverse relation, only
 * emptiness for a set of records or members (it has no single value to compare).
 */
export function aggregateOps(field: {
  type: FieldType;
  settings: { relationCardinality?: string; isInverse?: boolean; multiple?: boolean };
}): AggregateOp[] {
  if (isInverseRelation(field)) return [];
  const ops = [...EMPTINESS];
  if (isIdSet(field)) return ops;
  // Count distinct stored values, including both the amount and currency for money.
  if (['relation', 'member'].includes(field.type) || SORTABLE_TYPES.includes(field.type))
    ops.push('countUnique');
  if (field.type === 'number' || field.type === 'money') ops.push('sum', 'avg');
  // The ordered types, which take `gt` and `lt` filters.
  if (FILTER_OPERATORS[field.type].includes('gt')) ops.push('min', 'max');
  return ops;
}
/** How a date grouping buckets its periods. */
export const AGGREGATE_GRANULARITIES = ['day', 'week', 'month', 'quarter', 'year'] as const;
/** An extension's events hold its registration ID as their channel, after this. */
export const EXTENSION_CHANNEL_PREFIX = 'source:';
/** The label of an extension's channel group when nothing names the extension. */
export const UNNAMED_EXTENSION = 'Integration';
/** The most groups one grouped aggregate returns. */
export const AGGREGATE_MAX_GROUPS = 200;
export const AGGREGATE_MAX_MEASURES = 50;
/** `POST /v1/objects/:object/aggregate`. */
export type AggregateInput = {
  view?: string;
  viewGroups?: { hidden?: (string | null)[] };
  search?: string;
  filter?: Record<string, unknown>;
  aggregates?: { field: string; op: AggregateOp; as?: string }[];
  groupBy?: string;
  granularity?: (typeof AGGREGATE_GRANULARITIES)[number];
  limit?: number;
};
export type AggregateValue = {
  as?: string;
  field: string;
  op: AggregateOp;
  /**
   * A count; a percentage from 0 to 100; a number; a `money` value; or a date
   * or date-time string for `min` and `max` of dates. Null when there is
   * nothing to compute over, or for money in more than one currency.
   */
  value: number | string | MoneyValue | null;
  /** Money values in several currencies are not added up. */
  mixedCurrencies?: true;
};
/** One option's share of a grouped aggregate; `value` is null for records with no value. */
export type AggregateGroup = {
  overflow?: true;
  /** Grouped by a member field: whether the group's member can be assigned now. */
  memberStatus?: MemberStatus;
  match?: GroupMatch;
  value: string | null;
  label: string;
  total: number;
  values: AggregateValue[];
};
export type AggregateResult = {
  issues?: string[];
  total: number;
  values: AggregateValue[];
  /** With `groupBy`: a bounded list of groups. */
  groups?: AggregateGroup[];
  tooManyGroups?: true;
};

// ---------------------------------------------------------------------------
// Saved views (ARCHITECTURE.md 1.4): a table, board or calendar over one
// object. Display settings only; fields are named as in the schema.
// ---------------------------------------------------------------------------

export const SAVED_VIEW_KINDS = ['table', 'board', 'calendar'] as const;
export type SavedViewKind = (typeof SAVED_VIEW_KINDS)[number];
export const SAVED_VIEW_VISIBILITIES = ['workspace', 'private'] as const;
export type SavedViewVisibility = (typeof SAVED_VIEW_VISIBILITIES)[number];

type KindFieldCandidate = { type: FieldType; isFilterable: boolean };
/** A board groups by a filterable single select; its options are the columns. */
export const canGroupBy = (field: KindFieldCandidate) =>
  field.type === 'select' && field.isFilterable;
/** A calendar places records by a filterable date or date-time. */
export const canPlaceBy = (field: KindFieldCandidate) =>
  (field.type === 'date' || field.type === 'date_time') && field.isFilterable;
/** Records also group by a filterable single relation; each related record is a group. */
export const canGroupByRelation = (
  field: KindFieldCandidate & {
    settings: { relationCardinality?: string; isInverse?: boolean };
  },
) =>
  field.type === 'relation' &&
  field.isFilterable &&
  field.settings.relationCardinality === 'many_to_one' &&
  !isInverseRelation(field);

/** Records also group by a filterable field with one member; the members are the groups. */
export const canGroupByMember = (
  field: KindFieldCandidate & { settings: { multiple?: boolean } },
) => field.type === 'member' && field.isFilterable && !isMemberSet(field);

export type ViewColumns = {
  /** Visible fields after the label field, in order. */
  order: string[];
  widths?: Record<string, number>;
  /** Each column's footer calculation. */
  aggregates?: Record<string, AggregateOp>;
};
export type ViewSort = { field: string; direction: 'asc' | 'desc' };
/** What a view shows; every key is optional and `null` clears it on update. */
export type ViewConfig = {
  search?: string | null;
  granularity?: (typeof AGGREGATE_GRANULARITIES)[number] | null;
  groupOrder?: 'default' | 'asc' | 'desc' | null;
  hideEmptyGroups?: boolean | null;
  filter?: Record<string, unknown> | null;
  sort?: ViewSort[] | null;
  columns?: ViewColumns | null;
  /** Board: the `select` field whose options are the columns. */
  groupBy?: string | null;
  /** Board: option values whose columns are hidden; `null` is "no value". */
  hiddenGroups?: (string | null)[] | null;
  /** Board: shown in each column's header. */
  groupAggregate?: { field: string; op: AggregateOp } | null;
  /** Calendar: the `date` or `date_time` field records are placed by. */
  dateField?: string | null;
};
export type SavedView = Pick<
  ViewConfig,
  'search' | 'granularity' | 'groupOrder' | 'hideEmptyGroups'
> & {
  description?: string | null;
  id: string;
  object: string;
  name: string;
  kind: SavedViewKind;
  visibility: SavedViewVisibility;
  position: number;
  filter: Record<string, unknown> | null;
  sort: ViewSort[] | null;
  columns: ViewColumns | null;
  groupBy: string | null;
  hiddenGroups: (string | null)[];
  groupAggregate: { field: string; op: AggregateOp } | null;
  dateField: string | null;
  createdBy: Actor;
  updatedBy: Actor;
  createdAt: string;
  updatedAt: string;
  /** References to fields that are no longer active, dropped from what is returned. */
  issues: string[];
  /** The members its filter and hidden groups name. */
  members?: MemberReferences;
  /** Right after a change: how to take it back. */
  undo?: { id: string };
};

export type SavedItemDeleted = { id: string; deleted: true; undo: { id: string } };
export type ViewCheckResult =
  | { ok: false; problems: { path: string; message: string }[] }
  | { ok: true; problems: []; count: number; groups?: AggregateGroup[]; preview: SavedView };

/**
 * A member field's groups are every current member, viewers and the
 * organization's admins included, so empty ones start hidden (member-field
 * spec §7.2). Applies while a view's `hideEmptyGroups` is unset.
 */
export const hidesEmptyGroupsByDefault = (field: { type: FieldType } | undefined) =>
  field?.type === 'member';

export function displayViewGroups(
  groups: AggregateGroup[],
  view: Pick<SavedView, 'groupBy' | 'groupOrder' | 'hideEmptyGroups' | 'hiddenGroups'> & {
    kind?: SavedViewKind;
  },
  field?: Pick<FieldView, 'type' | 'label' | 'settings' | 'isNullable'>,
): AggregateGroup[] {
  const byValue = new Map(
    groups.filter((group) => !group.overflow).map((group) => [group.value, group]),
  );
  const emptyLabel =
    field?.type === 'member' ? 'No one' : field ? `No ${field.label.toLowerCase()}` : 'No value';
  const hideEmpty = view.hideEmptyGroups ?? hidesEmptyGroupsByDefault(field);
  const selected =
    field?.type === 'select'
      ? [
          ...(field.settings.options ?? []).map(
            ({ label, value }) => byValue.get(value) ?? { value, label, total: 0, values: [] },
          ),
          ...(field.isNullable
            ? [byValue.get(null) ?? { value: null, label: emptyLabel, total: 0, values: [] }]
            : []),
        ]
      : [...byValue.values()];
  if (
    (field?.type === 'relation' || field?.type === 'member') &&
    view.kind === 'board' &&
    field.isNullable &&
    !byValue.has(null) &&
    view.groupBy
  )
    selected.push({
      value: null,
      label: emptyLabel,
      total: 0,
      values: [],
      match: { field: view.groupBy, values: [null] },
    });
  const visible = selected
    .filter((group) => !view.hiddenGroups.includes(group.value) && (!hideEmpty || group.total > 0))
    .map((group) => (group.value === null ? { ...group, label: emptyLabel } : group));
  const date = !field || field.type === 'date' || field.type === 'date_time';
  if (date || field?.type === 'relation' || (view.groupOrder && view.groupOrder !== 'default')) {
    const direction = view.groupOrder === 'desc' ? -1 : 1;
    visible.sort((a, b) => {
      if (a.value === null || b.value === null)
        return a.value === b.value ? 0 : a.value === null ? 1 : -1;
      if (!date && (!view.groupOrder || view.groupOrder === 'default')) return 0;
      return direction * (date ? a.value.localeCompare(b.value) : a.label.localeCompare(b.label));
    });
  }
  return [...visible, ...groups.filter((group) => group.overflow)];
}

/** `POST /v1/objects/:object/views`. */
export type CreateViewInput = ViewConfig & {
  description?: string | null;
  name: string;
  kind: SavedViewKind;
  visibility?: SavedViewVisibility;
  position?: number;
};
/** `PATCH /v1/views/:id`: only the keys given change. */
export type UpdateViewInput = ViewConfig & {
  description?: string | null;
  expectedUpdatedAt?: string;
  name?: string;
  kind?: SavedViewKind;
  visibility?: SavedViewVisibility;
  position?: number;
};

export const SORTABLE_TYPES: readonly FieldType[] = [
  'text',
  'number',
  'money',
  'boolean',
  'date',
  'date_time',
  'select',
];
export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'in'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'isNull'
  | 'containsAny'
  | 'containsAll'
  | 'isEmpty'
  | 'within';
export const FILTER_OPERATORS: Record<FieldType, readonly FilterOperator[]> = {
  text: ['eq', 'neq', 'in', 'contains'],
  number: ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte'],
  boolean: ['eq', 'neq'],
  date: ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'within'],
  date_time: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'within'],
  select: ['eq', 'neq', 'in'],
  multi_select: ['contains'],
  money: ['gt', 'gte', 'lt', 'lte'],
  emails: ['eq'],
  phones: ['eq'],
  links: ['eq'],
  full_name: ['contains'],
  address: ['contains'],
  relation: ['eq', 'in'],
  member: ['eq', 'neq', 'in'],
  json: [],
  files: [],
};
/**
 * Filters on a set of records or members: whether it holds any or all of
 * some IDs, or is empty. Sets have no order, so no comparisons.
 */
const COLLECTION_FILTER_OPERATORS: readonly FilterOperator[] = [
  'containsAny',
  'containsAll',
  'isEmpty',
];
/** The filter operators a field takes, including `isNull` where it applies. */
export function filterOperatorsFor(field: {
  type: FieldType;
  settings: { relationCardinality?: string; multiple?: boolean };
}): readonly FilterOperator[] {
  if (isIdSet(field)) {
    return COLLECTION_FILTER_OPERATORS;
  }
  return [...FILTER_OPERATORS[field.type], 'isNull'];
}

/** File bytes use signed transfers; only immutable ready IDs enter field values. */
export type FileUploadInput = {
  name: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  sourceItemId?: string;
};
export type FileTransfer = { url: string; headers: Record<string, string>; expiresAt: string };
export type FileView = Omit<FileUploadInput, 'sourceItemId'> & { id: string };

/** Human-facing workspace catch-up feed. Times are when activity was added. */
export type WorkspaceFeedInput = {
  mode?: 'all' | 'events' | 'records' | 'facts';
  types?: string[];
  query?: string;
  channel?: string;
  linked?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
};
export type WorkspaceFeedItem = {
  id: string;
  kind: 'event' | 'record_created' | 'record_updated' | 'fact';
  at: string;
  actor: Actor;
  /** The record the item is about; for a fact, the record it was remembered about. */
  record: PresentedRecord;
  /** Assertions from one transaction and source, not before/after diffs. */
  changes: Extract<TimelineItem, { kind: 'field_change' }>[];
  /** A `fact` item: what was remembered, and the live events it cites (none when it rests on `actor`). */
  fact?: FeedFact;
  /** A writable person can retract all of the assertions on this update card. */
  canRevert?: true;
};
/** A current fact on Home, with each live event it cites and the quote taken from it. */
export type FeedFact = {
  id: string;
  content: string;
  sources: (SourceReference & { quote: string | null })[];
};
export type WorkspaceFeedPage = {
  items: WorkspaceFeedItem[];
  references: Record<string, RecordReference>;
  members?: MemberReferences;
  nextCursor: string | null;
};
