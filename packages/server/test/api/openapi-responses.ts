import {
  type AddedLinks,
  AGGREGATE_OPS,
  type AggregateResult,
  type AssertionView,
  type AssignedList,
  type AttachedEventPage,
  accessItemSchema,
  actorSchema,
  automationAccessRequest,
  automationChangeReceipt,
  automationDetail,
  automationPage,
  automationPreviewResult,
  automationStatus,
  type BulkDeleteImpact,
  blockerSchema,
  type CalendarEntryReference,
  type CalendarResult,
  CORE_ROLES,
  type CommentPage,
  type ContextPack,
  calendarResponseSchema,
  customerOutcome,
  type DashboardSummary,
  type DeletedPage,
  type DeletedPageSubmission,
  type DeleteImpact,
  type DeleteRecordResult,
  type DeletionRequest,
  EVENT_COLUMNS,
  type EventContentPage,
  type EventDetails,
  type EventPage,
  type EventRecord,
  type FactPlace,
  FIELD_TYPES,
  type FieldView,
  type JobDraftReview,
  type JobDraftStatus,
  type JobPlanAuthoring,
  type JobPreviewReport,
  jobDraftInput,
  jobDraftReference,
  jobGrantCeilingPresentation,
  jobPlanKind,
  jobPlanVersionInput,
  jobPowerChangeSchema,
  jobPrepareInput,
  jobPreviewEvidenceSchema,
  jobRecordFilter,
  jobStartAt,
  jobState,
  jobTriggerInput,
  type LinkedRecordPage,
  type LogEventResult,
  type MatchedParticipant,
  type MemberAssignments,
  type MemberPage,
  type MemberReference,
  type MergeResult,
  type MergeSuggestion,
  type MergeSuggestionDecision,
  type MoveEventsResult,
  moneyValueSchema,
  OBJECT_CLASSES,
  type ObjectView,
  objectCalendarSchema,
  type PageDetail,
  type PageLink,
  type PagePreview,
  type PageSubmission,
  type PageSubmissionDetail,
  type PageSummary,
  type Participants,
  type PresentedComment,
  type PresentedFact,
  type PresentedRecord,
  type ProfileContextPack,
  type PublishedPage,
  RECALL_REGIONS,
  RECORDING_SOURCES,
  type RecordActivityPage,
  type RecorderIdentityView,
  type RecorderPeopleView,
  type RecordingConfig,
  type RecordingNotes,
  type RecordingNotesPlan,
  type RecordingPartTransfer,
  type RecordingPlayback,
  type RecordingSettings,
  type RecordingTranscriptPage,
  type RecordingTurn,
  type RecordingView,
  type RecordPage,
  type RecordReference,
  type RetractEventResult,
  type ReviewQueue,
  SAVED_VIEW_KINDS,
  SAVED_VIEW_VISIBILITIES,
  type SavedDashboard,
  type SavedItemDeleted,
  type SavedPage,
  type SavedView,
  SCHEMA_CHANGE_STATUSES,
  SCHEMA_OWNERS,
  type SchemaChange,
  type SchemaChangeResult,
  type SchemaDescription,
  type SchemaDiffOperation,
  type SearchResult,
  type Session,
  type SharedPage,
  type StartRecordingResult,
  type TemplateView,
  type TimelineItem,
  type TimelinePage,
  type Undone,
  type UnmatchedParticipant,
  type UnresolvedParticipant,
  type Via,
  type ViewCheckResult,
  type WhatsAppChat,
  type WhatsAppChatMessage,
  type WhatsAppPageState,
  WORKSPACE_BINDING_REQUIREMENTS,
  WORKSPACE_ROLES,
  type WorkspaceMember,
  type WriteResponse,
} from '@retainer/shared';
import { z } from 'zod';
import { fileMetadataSchema, type SignedTransfer } from '../../src/file-storage/contract.js';
import type { ErrorBody } from '../../src/http/response.js';
import {
  fieldDefinitionSchema,
  schemaOperationSchema,
} from '../../src/schema-engine/operations.js';
import { workspaceBindingsInputSchema } from '../../src/schema-engine/service.js';

// Check the shape in both directions. Check keys separately so adding an optional
// field to the API type also requires documenting it here.
type Keys<T> = T extends unknown ? keyof T : never;
function response<T>() {
  return <S extends z.ZodType>(
    schema: S &
      ([z.output<S>] extends [T]
        ? [T] extends [z.output<S>]
          ? [Keys<T>] extends [Keys<z.output<S>>]
            ? [Keys<z.output<S>>] extends [Keys<T>]
              ? unknown
              : never
            : never
          : never
        : never),
  ): S => schema;
}

const text = z.string();
const id = z.uuid();
const timestamp = z.string().meta({ format: 'date-time' });
const values = z.record(text, z.unknown());
const profile = z.enum(['me', 'workspace']);
const factStatus = z.enum(['current', 'retracted', 'superseded', 'ended']);
const workspace = response<Session['workspace']>()(z.object({ id, name: text, slug: text }));
const recordReference = response<RecordReference>()(
  z.object({ id, object: text, label: text.nullable() }),
);
const references = z.record(text, recordReference);
const memberFields = { id, name: text, status: z.enum(['active', 'disabled', 'left']) };
const memberReference = response<MemberReference>()(z.object(memberFields));
const members = z
  .record(text, memberReference)
  .describe('The members the member fields hold, by user ID.');
const workspaceMember = response<WorkspaceMember>()(
  z.object({
    ...memberFields,
    email: text.optional(),
    image: text.nullable().optional(),
    role: z.enum(WORKSPACE_ROLES).optional(),
    you: z.literal(true).optional(),
  }),
);
const assignedList = response<AssignedList>()(
  z.object({
    items: z.array(
      z.object({
        record: recordReference,
        field: z.object({ name: text, label: text }),
        assignedBy: actorSchema,
        assignedAt: timestamp,
      }),
    ),
    truncated: z.literal(true).optional(),
  }),
);
const sourceReference = z.object({ id, type: text, title: text.nullable(), occurredAt: timestamp });
const assertion = response<AssertionView>()(
  z.object({
    id,
    recordId: id,
    object: text,
    recordLabel: text.nullable(),
    field: text,
    value: z.unknown(),
    currentValue: z.unknown(),
    status: z.enum(['active', 'superseded', 'pending_review', 'rejected', 'retracted']),
    reason: z.enum(['outranked', 'low_confidence', 'unique_conflict']).nullable(),
    actor: actorSchema,
    confidence: z.number(),
    sourceRecordId: id.nullable(),
    isInitial: z.boolean(),
    observedAt: timestamp,
    createdAt: timestamp,
    source: sourceReference.nullable(),
    conflictingRecord: recordReference.nullable(),
    relationReferences: references.optional(),
    members: members.optional(),
    reviewedBy: actorSchema.nullable(),
    reviewedAt: timestamp.nullable(),
  }),
);
const matched = response<MatchedParticipant>()(
  z.object({
    id,
    handle: text.nullable(),
    role: text.nullable(),
    response: calendarResponseSchema.optional(),
    recordId: id,
  }),
);
const unmatched = response<UnmatchedParticipant>()(
  z.object({
    id,
    handle: text.nullable(),
    role: text.nullable(),
    response: calendarResponseSchema.optional(),
    reason: z.enum(['no_match', 'phone_only', 'deleted_record', 'ambiguous']),
    candidates: z.array(id).optional(),
  }),
);
const participants = response<Participants>()(
  z.object({ matched: z.array(matched), unmatched: z.array(unmatched) }),
);
const addedLinks = response<AddedLinks>()(z.object({ participants, about: z.array(id) }));
const recordingNotesStatus = z.enum(['off', 'pending', 'ready', 'failed']);
const recordingNotes = response<RecordingNotes>()(
  z.object({
    status: recordingNotesStatus,
    error: z.enum(['model', 'empty', 'too_long', 'refused', 'write']).optional(),
    text: text.optional(),
    people: z.array(id).optional(),
  }),
);
const recordingOption = z.object({ id, label: text });
const eventDetails = response<EventDetails>()(
  z.object({
    whatsappDelivery: z
      .object({
        status: z.enum(['accepted', 'sent', 'delivered', 'read', 'failed']),
        reason: text.nullable(),
      })
      .optional(),
    occurredAt: timestamp,
    channel: text.nullable(),
    externalId: text.nullable(),
    title: text.nullable(),
    summary: text.nullable(),
    participants,
    about: z.array(id),
    content: z
      .literal(true)
      .optional()
      .describe('Full text is available at GET /v1/events/{id}/content.'),
    linkedInSync: z
      .literal(true)
      .optional()
      .describe(
        'Part of a LinkedIn conversation synced from Companion; deleting it deletes the whole conversation and stops its sync.',
      ),
    source: z
      .object({
        sourceItemId: id,
        revisionId: id,
        current: z.boolean(),
        previousEventId: id.nullable(),
      })
      .optional(),
    conversation: z
      .object({
        id,
        agent: id,
        version: id,
        line: id.nullable(),
        channel: z.enum(['voice', 'text']),
        direction: z.enum(['inbound', 'outbound']),
        durationMs: z.number(),
        messages: z.number(),
        outcome: customerOutcome,
        actions: z.array(
          z.object({
            name: text,
            outcome: z.enum(['done', 'refused', 'pending_review', 'unknown']),
          }),
        ),
      })
      .optional(),
    recording: z
      .object({
        id,
        durationMs: z.number().int().nullable(),
        notesStatus: recordingNotesStatus.optional(),
        transcript: z.enum(['pending', 'ready', 'failed', 'off']),
        partial: z.boolean(),
        calendarEntry: id.nullable(),
        audio: z.boolean().describe('Whether the audio is still stored and can be played.'),
      })
      .optional()
      .describe('Present when the event is a recorded meeting.'),
  }),
);
const recordingOwner = z.object({ id: text, name: text.nullable() });
const recordingTurn = response<RecordingTurn>()(
  z.object({ speaker: text, startMs: z.number().int(), text }),
);
const recordingSpeakers = z
  .record(text, z.union([z.object({ recordId: id }), z.object({ name: text })]))
  .describe('speaker_N to a record or a plain name.');
const recordingPart = z.object({ index: z.number().int(), bytes: z.number().int(), sha256: text });
const recording = response<RecordingView>()(
  z.object({
    id,
    status: z.enum(['open', 'sealed', 'joined', 'failed', 'done', 'discarded']),
    error: z
      .enum([
        'missing_parts',
        'join_failed',
        'provider_failed',
        'transcription_failed',
        'cannot_log',
        'owner_left',
      ])
      .nullable(),
    source: z.enum([...RECORDING_SOURCES, 'call']),
    intake: z.enum(['parts', 'recall']),
    aiNotes: recordingNotes.optional(),
    transcript: z.enum(['pending', 'ready', 'failed', 'off']),
    startedAt: timestamp,
    durationMs: z.number().int().nullable(),
    title: text.nullable(),
    notes: text.describe("The recorder's personal notes, returned to the owner."),
    mediaType: text,
    owner: recordingOwner,
    mine: z.boolean(),
    partial: z.boolean(),
    participants: z.array(
      z.object({ handle: text.optional(), recordId: id.optional(), role: text.optional() }),
    ),
    attendeeNames: z.array(text),
    about: z.array(id),
    meeting: z.object({ url: text.optional(), platform: text.optional() }).nullable(),
    calendarEntry: id.nullable(),
    eventId: id.nullable(),
    audio: z.object({ bytes: z.number().int(), erased: z.boolean() }).nullable(),
    parts: z.array(recordingPart),
    speakers: recordingSpeakers,
    language: text.nullable(),
    createdAt: timestamp,
    actions: z.object({
      finishNow: z.boolean(),
      retry: z.boolean(),
      addWithoutText: z.boolean(),
      discard: z.boolean(),
    }),
  }),
);
const calendarEntry = response<CalendarEntryReference>()(
  z.object({
    id,
    title: text,
    startsAt: timestamp,
    endsAt: timestamp,
    allDay: z.boolean(),
    timeZone: text.nullable(),
    status: text,
    via: z.object({ link: z.enum(['participant', 'about']), through: id.optional() }),
  }),
);
const calendarInterval = z.object({ start: timestamp, end: timestamp });
const calendarAvailabilityKey = {
  kind: z.enum(['member', 'calendar']),
  id: text,
  busy: z.array(calendarInterval),
};
const calendarResult = response<CalendarResult>()(
  z.object({
    objectItems: z
      .array(
        z.object({
          id,
          title: text,
          objectId: id,
          object: text,
          objectLabel: text,
          startsAt: timestamp,
          endsAt: timestamp,
          dates: z.tuple([z.iso.date(), z.iso.date()]).optional(),
          linkedEntryId: id
            .optional()
            .describe(
              'Linked meeting returned in this response, when includeLinkedObjects is true.',
            ),
          assignedMembers: z
            .array(text)
            .optional()
            .describe(
              'Current assigned member IDs, independent of length and linked meetings. Empty when no current member is assigned; omitted for objects without calendar.blocks.',
            ),
          blocks: z.array(text).optional(),
          notBlocking: z.enum(['no_member', 'member_left', 'no_length']).optional(),
        }),
      )
      .optional(),
    members: z.record(text, memberReference).optional(),
    availability: z.array(
      z.discriminatedUnion('coverage', [
        z.object({ ...calendarAvailabilityKey, coverage: z.literal('complete') }),
        z.object({
          ...calendarAvailabilityKey,
          coverage: z.literal('unknown'),
          reason: z.enum(['missing', 'not_ready', 'stale', 'outside_window']),
        }),
      ]),
    ),
    calendars: z.array(
      z.object({
        id,
        kind: z.enum(['member', 'resource']),
        owner: text.optional(),
        name: text,
        connected: z.boolean(),
        needsReconnect: z.literal(true).optional(),
        timeZone: text.nullable(),
        freshness: z.enum(['fresh', 'stale', 'not_ready']),
        syncedAt: timestamp.nullable(),
        coveredFrom: timestamp.nullable(),
        coveredTo: timestamp.nullable(),
        busyBlocks: z.array(calendarInterval).optional(),
        entries: z
          .array(
            calendarEntry.omit({ via: true }).extend({
              response: calendarResponseSchema.optional(),
              conferenceLink: text.nullable().optional(),
              location: text.nullable().optional(),
              participants: z
                .object({
                  matched: z.array(matched.extend({ name: text.optional() })),
                  unmatched: z.array(unmatched.extend({ name: text.optional() })),
                })
                .optional(),
              recordingId: id.optional(),
              eventId: id.optional(),
            }),
          )
          .optional(),
      }),
    ),
  }),
);
const record = response<PresentedRecord>()(
  z.object({
    id,
    object: text,
    label: text.nullable(),
    fields: values.describe('Keys are API field names from the workspace schema.'),
    createdAt: timestamp,
    updatedAt: timestamp,
    createdBy: actorSchema,
    updatedBy: actorSchema,
    provenance: z
      .record(
        text,
        z.object({
          pendingAssertion: assertion.nullable().optional(),
          assertion: assertion.nullable(),
          pendingAssertionIds: z.array(id),
        }),
      )
      .optional(),
    relationReferences: references.optional(),
    members: members.optional(),
    counts: z
      .object({ comments: z.int(), facts: z.int(), linked: z.int(), claims: z.int() })
      .optional(),
    event: eventDetails.optional(),
    calendar: z.object({ participants, about: z.array(id), managed: z.boolean() }).optional(),
    upcoming: z.array(calendarEntry).optional(),
  }),
);
const eventRecord = response<EventRecord>()(record.extend({ type: text, event: eventDetails }));
const page = {
  nextCursor: text.nullable(),
  relationReferences: references.optional(),
  members: members.optional(),
};
const factPlace = z.union([
  z.object({ record: id }).meta({ not: { required: ['profile'] } }),
  z.object({ profile }).meta({ not: { required: ['record'] } }),
]);
const factSource = z.object({ event: id, quote: text.nullable() });
const factFields = {
  id,
  content: text,
  kind: z.enum(['stated', 'inferred']),
  validFrom: timestamp,
  validTo: timestamp.nullable(),
  writtenBy: actorSchema,
  sources: z.array(factSource),
};
const fact = response<PresentedFact>()(
  z.intersection(factPlace, z.object({ ...factFields, status: factStatus.optional() })),
);
const field = response<FieldView>()(
  z.object({
    ...fieldDefinitionSchema.shape,
    description: text.nullable(),
    settings: fieldDefinitionSchema.shape.settings.unwrap().extend({
      relationCardinality: z.enum(['many_to_one', 'many_to_many', 'one_to_many']).optional(),
      isInverse: z.boolean().optional(),
    }),
    readOnly: z.boolean(),
    owner: z.enum(SCHEMA_OWNERS),
    isProtected: z.boolean(),
    protectedOptions: z.array(text).optional(),
    coreRole: z.enum(CORE_ROLES).optional(),
    isNullable: z.boolean(),
    isUnique: z.boolean(),
    isFilterable: z.boolean(),
    isSearchable: z.boolean(),
  }),
);

const objectView = response<ObjectView>()(
  z.object({
    nameSingular: text,
    namePlural: text,
    labelSingular: text,
    labelPlural: text,
    description: text.nullable(),
    labelField: text.nullable(),
    summaryFields: z.array(text).max(3).optional(),
    calendar: objectCalendarSchema.nullable().optional(),
    class: z.enum(OBJECT_CLASSES),
    owner: z.enum(SCHEMA_OWNERS),
    isProtected: z.boolean(),
    fields: z.array(field),
    eventColumns: z.array(z.enum(EVENT_COLUMNS)).optional(),
  }),
);
const aggregateOp = z.enum(AGGREGATE_OPS);
const deleted = { id, deleted: z.literal(true) };
const retraction = z.object({
  retractedAssertions: z.int(),
  recomputedRecordIds: z.array(id),
  hiddenFactIds: z.array(id),
});

const dashboardSummary = response<DashboardSummary>()(
  z.object({
    id,
    name: text,
    visibility: z.enum(['workspace', 'private']),
    position: z.number(),
    chatId: id.nullable(),
    createdBy: actorSchema,
    updatedBy: actorSchema,
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
);

const aggregateValue = z.object({
  field: text,
  as: text.optional(),
  op: aggregateOp,
  value: z.union([z.number(), text, moneyValueSchema, z.null()]),
  mixedCurrencies: z.literal(true).optional(),
});
const via = response<Via>()(
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('participant') }),
    z.object({ kind: z.literal('about') }),
    z.object({ kind: z.literal('field'), field: text }),
    z.object({ kind: z.literal('rollup'), field: text, record: id }),
  ]),
);
const eventItem = z.object({
  id,
  type: text,
  occurredAt: timestamp,
  title: text.nullable(),
  summary: text.nullable(),
  via,
});
const activityJob = z.object({ id, name: text });
const activityEntry = calendarEntry.extend({ kind: z.literal('entry'), at: timestamp });
const activityChange = z.object({
  kind: z.literal('field_change'),
  id,
  at: timestamp,
  field: text,
  value: z.unknown(),
  status: z.enum(['active', 'superseded']),
  current: z.boolean(),
  actor: actorSchema,
  confidence: z.number(),
  source: sourceReference.nullable(),
  relationReferences: references.optional(),
  members: members.optional(),
});
const timelineItem = response<TimelineItem>()(
  z.discriminatedUnion('kind', [
    activityEntry,
    eventItem.omit({ occurredAt: true }).extend({ kind: z.literal('event'), at: timestamp }),
    activityChange,
    z.object({
      kind: z.literal('fact'),
      id,
      at: timestamp,
      content: text,
      factKind: factFields.kind,
      status: z.enum(['current', 'superseded', 'ended']),
      validTo: timestamp.nullable(),
      writtenBy: actorSchema,
      sources: z.array(factSource),
    }),
  ]),
);
const unresolvedParticipant = response<UnresolvedParticipant>()(
  z.object({
    eventId: id,
    position: z.int(),
    handle: text.nullable(),
    role: text.nullable(),
    occurredAt: timestamp,
    title: text.nullable(),
    deletedRecordIds: z.array(id),
  }),
);
const mergeSuggestion = response<MergeSuggestion>()(
  z.object({
    id,
    recordIds: z.tuple([id, id]),
    records: z.array(recordReference),
    reason: text,
    createdAt: timestamp,
  }),
);
const deletionRequest = response<DeletionRequest>()(
  z.object({
    id,
    records: z.array(recordReference),
    reason: text,
    requestedBy: actorSchema,
    createdAt: timestamp,
  }),
);
const reviewCollection = <T extends z.ZodType>(value: T) =>
  z.object({
    pendingAssertions: value,
    unresolvedParticipants: value,
    mergeSuggestions: value,
    deletionRequests: value,
    jobQuestions: value.optional(),
  });
const linkedRecord = z.object({
  id,
  title: text.nullable(),
  object: text,
  via: z.object({ field: text, on: z.enum(['anchor', 'linked']) }),
  selects: values,
});
const contextFact = z.object({
  id,
  content: text,
  validFrom: timestamp,
  writtenBy: actorSchema,
  sources: z.array(id),
});

const diffObject = z.object({
  objectId: id,
  object: text,
  objectLabel: text,
  objectClass: z.enum(OBJECT_CLASSES),
});
const diffField = diffObject.extend({
  fieldId: id,
  field: text,
  fieldLabel: text,
  fieldType: z.enum(FIELD_TYPES).nullable(),
});
const objectNames = z.object({ nameSingular: text, namePlural: text });
const diffSchema = response<SchemaDiffOperation>()(
  z.union([
    z.object({
      kind: z.literal('create_object'),
      object: objectView.omit({ fields: true, eventColumns: true }).extend({
        universalId: id,
        labelFieldLabel: text.nullable(),
      }),
    }),
    diffObject.extend({
      kind: z.literal('update_object'),
      property: z.enum(['labelSingular', 'labelPlural', 'description']),
      from: text.nullable(),
      to: text.nullable(),
    }),
    diffObject.extend({
      kind: z.literal('update_object'),
      property: z.literal('labelField'),
      from: text.nullable(),
      to: text.nullable(),
      fromLabel: text.nullable(),
      toLabel: text.nullable(),
    }),
    diffObject.extend({
      kind: z.literal('update_object'),
      property: z.literal('summaryFields'),
      from: z.array(text).max(3),
      to: z.array(text).max(3),
    }),
    diffObject.extend({
      kind: z.literal('update_object'),
      property: z.literal('calendar'),
      from: objectCalendarSchema.nullable(),
      to: objectCalendarSchema.nullable(),
    }),
    diffObject.extend({ kind: z.literal('rename_object'), from: objectNames, to: objectNames }),
    diffObject.extend({ kind: z.enum(['deprecate_object', 'protect_object']) }),
    diffObject.extend({
      kind: z.literal('create_field'),
      field: field.omit({ readOnly: true, protectedOptions: true }).extend({
        universalId: id,
        coreRole: z.enum(CORE_ROLES).nullable(),
      }),
      targetLabels: z.array(z.object({ singular: text, plural: text })).optional(),
    }),
    diffField.extend({
      kind: z.literal('update_field'),
      property: z.enum([
        'label',
        'description',
        'isNullable',
        'isUnique',
        'isFilterable',
        'isSearchable',
        'rollUpEvents',
        'format',
      ]),
      from: z.union([text, z.boolean(), z.null()]),
      to: z.union([text, z.boolean(), z.null()]),
    }),
    diffField.extend({ kind: z.literal('rename_field'), from: text, to: text }),
    diffField.extend({ kind: z.enum(['deprecate_field', 'protect_field']) }),
    diffField.extend({
      kind: z.literal('add_option'),
      option: z.object({ value: text, label: text }),
    }),
    diffField.extend({ kind: z.literal('update_option'), value: text, from: text, to: text }),
    diffField.extend({ kind: z.literal('remove_option'), value: text, optionLabel: text }),
  ]),
);
// History preserves the request accepted by the schema engine, including its operation variants.
type StoredSchemaChange = Omit<SchemaChange, 'request'> & {
  request: z.output<typeof schemaOperationSchema>[];
};
const schemaChange = response<StoredSchemaChange>()(
  z.object({
    id,
    status: z.enum(SCHEMA_CHANGE_STATUSES),
    operations: z.array(diffSchema),
    request: z.array(schemaOperationSchema),
    workspaceBindings: workspaceBindingsInputSchema.optional(),
    workspaceBindingsDiff: z
      .object({
        from: workspaceBindingsInputSchema.nullable(),
        to: workspaceBindingsInputSchema,
        affectedVoiceAgents: z.array(z.object({ id, name: text })),
      })
      .optional(),
    issues: z
      .array(z.object({ path: text, message: text, requirement: text.optional() }))
      .optional(),
    isDestructive: z.boolean(),
    template: text.optional(),
    reason: text.nullable(),
    requestedBy: actorSchema,
    decidedBy: actorSchema.nullable(),
    appliedVersion: z.int().nullable(),
    error: text.nullable(),
    createdAt: timestamp,
    decidedAt: timestamp.nullable(),
  }),
);

const comment = response<PresentedComment>()(
  z.object({
    id,
    record: id,
    body: text,
    author: actorSchema,
    createdAt: timestamp,
    updatedAt: timestamp,
    editedAt: timestamp.nullable(),
  }),
);

/** How to take a change back: `POST /v1/undo/{id}`. */
const undoReference = z.object({ id });
const savedView = response<SavedView>()(
  z.object({
    id,
    object: text,
    name: text,
    description: text.nullable().optional(),
    search: text.nullable().optional(),
    granularity: z.enum(['day', 'week', 'month', 'quarter', 'year']).nullable().optional(),
    groupOrder: z.enum(['default', 'asc', 'desc']).nullable().optional(),
    hideEmptyGroups: z.boolean().nullable().optional(),
    kind: z.enum(SAVED_VIEW_KINDS),
    visibility: z.enum(SAVED_VIEW_VISIBILITIES),
    position: z.number(),
    filter: values.nullable(),
    sort: z.array(z.object({ field: text, direction: z.enum(['asc', 'desc']) })).nullable(),
    columns: z
      .object({
        order: z.array(text),
        widths: z.record(text, z.int()).optional(),
        aggregates: z.record(text, aggregateOp).optional(),
      })
      .nullable(),
    groupBy: text.nullable(),
    groupAggregate: z.object({ field: text, op: aggregateOp }).nullable(),
    hiddenGroups: z.array(text.nullable()),
    dateField: text.nullable(),
    createdBy: actorSchema,
    updatedBy: actorSchema,
    createdAt: timestamp,
    updatedAt: timestamp,
    issues: z.array(text),
    members: members.optional(),
    undo: undoReference.optional(),
  }),
);
const aggregateGroup = z.object({
  value: text.nullable(),
  overflow: z.literal(true).optional(),
  match: z
    .object({
      field: text,
      values: z.array(text.nullable()),
      granularity: z.enum(['day', 'week', 'month', 'quarter', 'year']).optional(),
      exclude: z.boolean().optional(),
    })
    .optional(),
  label: text,
  memberStatus: memberFields.status.optional(),
  total: z.int(),
  values: z.array(aggregateValue),
});

const jobDraftStatus = response<JobDraftStatus>()(
  jobDraftReference.extend({
    state: z.enum(['pending', 'superseded', 'withdrawn', 'approved', 'started']),
    successor: jobDraftReference.optional(),
    startAt: jobStartAt.optional(),
  }),
);
const jobVersion = jobPlanVersionInput.extend({
  grantCeiling: jobGrantCeilingPresentation,
  id,
  planId: id,
  number: z.int(),
  description: text.nullable(),
  validation: jobDraftReference.shape.validation,
  permissions: z.array(text),
  access: z.array(accessItemSchema),
  approvalDigest: text,
  reviewDraftId: id.optional(),
  consent: z
    .object({
      bindingDigest: text,
      member: text,
      accounts: z.array(text),
      granted: z.boolean(),
      canGrant: z.boolean(),
    })
    .optional(),
  approvedAt: timestamp.nullable(),
  approvedBy: text.nullable().optional(),
  note: text.nullable().optional(),
  withdrawnAt: timestamp.nullable(),
});
const pageDeletion = z.object({
  deletedAt: timestamp,
  deletedBy: actorSchema,
  restoreBy: timestamp,
});
const pageReference = z.object({ id, title: text });
const pageRecord = z.object({
  id,
  record: recordReference.nullable().describe('Where the record is now, or null when it is gone.'),
});
const pageLink = response<PageLink>()(
  z.object({
    id,
    page: pageReference,
    record: pageRecord.nullable().describe('The record it shows, or null for everyone.'),
    status: z.enum(['active', 'paused', 'stopped']),
    createdBy: actorSchema,
    createdAt: timestamp,
    lastAnswerAt: timestamp
      .nullable()
      .describe('When the last answer came through it. Deleted answers do not count.'),
    stoppedAt: timestamp.nullable(),
    stoppedBy: actorSchema.nullable(),
  }),
);
const pageFields = {
  object: text.nullable().describe('The object whose record fills it, or null for everyone.'),
  fields: z.array(text).describe('The fields a visitor may see.'),
  dataNames: z
    .record(z.string(), text)
    .optional()
    .describe('Names in window.retainer.data of fields that were renamed since.'),
};
const pageFiles = z
  .array(z.object({ name: text, file: id, bytes: z.int(), sha256: text }))
  .describe('The files beside the page.');
const pageSummary = response<PageSummary>()(
  z.object({
    id,
    title: text,
    state: z.enum(['draft', 'published', 'unpublished']),
    revision: z.int().describe('The draft revision. Send it back to save or publish.'),
    version: z.int().nullable().describe('The version every link shows, or null before a publish.'),
    unpublishedChanges: z.boolean().describe('The draft is newer than what links show.'),
    linkCount: z.int().describe('Links that have not been stopped.'),
    submissionCount: z.int().describe('Answers received, without deleted ones.'),
    ...pageFields,
    files: pageFiles,
    createdBy: actorSchema,
    updatedBy: actorSchema,
    createdAt: timestamp,
    updatedAt: timestamp,
    deleted: pageDeletion.optional(),
    link: pageLink.nullable().optional().describe('Its open link for the record asked about.'),
  }),
);
const pageDetail = response<PageDetail>()(
  pageSummary.extend({
    versions: z.array(
      z.object({
        version: z.int(),
        title: text,
        revision: z.int(),
        publishedBy: actorSchema,
        object: z.string().nullable(),
        publishedAt: timestamp,
      }),
    ),
    versionCount: z.int(),
    openInRetainer: text.optional(),
    source: z
      .object({
        title: text,
        html: text,
        ...pageFields,
        files: pageFiles,
        offset: z.int(),
        nextOffset: z.int().nullable().describe('Where the next part starts, or null at the end.'),
        length: z.int(),
        revision: z.int(),
        version: z.int().nullable(),
      })
      .optional(),
  }),
);
const whatsAppMessage = response<WhatsAppChatMessage>()(
  z.object({
    id,
    direction: z.enum(['in', 'out']).describe('in is from the contact, out from the workspace.'),
    author: actorSchema.nullable().describe('Who sent it, or null for the contact.'),
    kind: z.enum(['text', 'template', 'attachment']),
    text: text.nullable(),
    buttons: z.array(text).describe('The labels of a template’s buttons.'),
    attachment: z
      .object({ type: text.nullable() })
      .nullable()
      .describe('The file’s MIME type. The file itself is not kept.'),
    status: z
      .enum(['sent', 'failed', 'uncertain'])
      .nullable()
      .describe('What was sent, not what arrived. Null for a received message.'),
    sentAt: timestamp,
  }),
);
const whatsAppChat = response<WhatsAppChat>()(
  z.object({
    id,
    number: text.describe('The workspace’s number.'),
    contact: z.object({
      phone: text.nullable().describe('Null when the person hides their number.'),
      name: text.nullable().describe('The name on their WhatsApp profile.'),
    }),
    records: z.array(recordReference).describe('Every record with the contact’s number.'),
    lastMessage: whatsAppMessage.nullable(),
    lastMessageAt: timestamp,
    unsavedMessages: z.int().describe('About how many messages came too fast to save.'),
  }),
);
const pageWarnings = { warnings: z.array(text).describe('What will not work once served.') };
const pageAnswers = z
  .array(z.object({ name: text, value: text }))
  .describe('Untrusted text a visitor typed.');
const pageSubmission = response<PageSubmission>()(
  z.object({
    id,
    page: pageReference,
    version: z.int(),
    link: z.object({ id }),
    record: pageRecord.nullable().describe('The record the link shows.'),
    respondentVerified: z.literal(false),
    receivedAt: timestamp,
    answerCount: z.int(),
    preview: pageAnswers,
    deleted: pageDeletion.optional(),
  }),
);
const pagePreview = response<PagePreview>()(
  z.object({
    url: text,
    expiresAt: timestamp,
    revision: z.int(),
    version: z.int().nullable(),
    record: recordReference.nullable(),
    data: values,
    empty: z.array(text).describe('Listed fields this record has no value for.'),
  }),
);
const pageRemoval = { ...pageDeletion.shape, id, undo: text };

const responses = {
  AutomationPage: automationPage,
  AutomationAccessRequests: z.object({ items: z.array(automationAccessRequest) }),
  AutomationChangeReceipt: automationChangeReceipt,
  AutomationDetail: automationDetail,
  AutomationStatus: automationStatus,
  Undone: response<Undone>()(
    z.object({
      undone: z.literal(true),
      kind: z.enum(['automation', 'view', 'dashboard']),
      id,
      summary: text,
    }),
  ),
  SavedItemDeleted: response<SavedItemDeleted>()(
    z.object({ id, deleted: z.literal(true), undo: undoReference }),
  ),
  AutomationPreviewResult: automationPreviewResult,
  AutomationCapabilities: z.object({
    authoring: z.object({ available: z.boolean(), write: z.boolean(), reason: text.optional() }),
    jobs: z.looseObject({ timeZone: text }).nullable(),
    voice: z.looseObject({ phone: z.boolean(), web: z.boolean(), text: z.boolean() }).nullable(),
  }),
  JobPlanVersionInput: jobPlanVersionInput,
  JobProposedTrigger: jobDraftInput.options[1].shape.triggers.unwrap().element,
  JobPlanAuthoring: response<JobPlanAuthoring>()(
    z.object({
      planId: id,
      activeVersionId: id.nullable(),
      versionId: id,
      definition: jobPlanVersionInput,
    }),
  ),
  JobDraftReference: jobDraftReference,
  JobDraftStatus: jobDraftStatus,
  JobDraftReview: response<JobDraftReview>()(
    jobDraftStatus.extend({
      kind: jobPlanKind,
      version: jobVersion,
      baseVersionId: id.nullable(),
      activeVersionId: id.nullable(),
      stale: z.boolean(),
      member: z.object({ id, name: text }),
      accounts: z.array(text),
      start: z
        .object({ requestId: id, input: jobPrepareInput, focusLabel: text.nullable() })
        .nullable(),
      startedJobId: id.nullable(),
      triggers: z.array(
        jobTriggerInput.omit({ expectedVersionId: true }).extend({
          id,
          status: z.enum(['enabled', 'disabled', 'blocked']),
          sourceLabel: text.optional(),
        }),
      ),
      proposals: z.array(
        z.object({
          index: z.int(),
          input: jobDraftInput.options[1].shape.triggers.unwrap().element,
          triggerId: id.nullable(),
        }),
      ),
      canStart: z.boolean(),
      canApprove: z.boolean(),
      canActivate: z.boolean(),
      canPreview: z.boolean(),
      canDecline: z.boolean(),
      canUndo: z.boolean(),
      liveJobs: z.int().optional(),
      publisherBlocker: blockerSchema.optional(),
      separateDecisions: z.boolean().optional(),
      reusableConsent: z.boolean().optional(),
      automationRequestId: id.optional(),
      newPower: z.array(jobPowerChangeSchema).optional(),
      consentRequest: z.enum(['requested', 'declined']).nullable().optional(),
      routing: z
        .object({
          kind: z.enum(['preserve', 'replace']),
          pending: z.enum(['drain', 'discard']).optional(),
          work: z.object({
            captured: z.int(),
            sweeps: z.int(),
            lateCalls: z.int(),
            unread: z.boolean(),
          }),
        })
        .optional(),
    }),
  ),
  JobPreviewReport: response<JobPreviewReport>()(
    z.object({
      id,
      planId: id,
      versionId: id,
      name: text,
      goal: text,
      completionCriteria: text,
      focusRecordId: id.nullable(),
      permissions: z.array(text),
      status: z.enum(['queued', 'running', 'complete', 'incomplete', 'failed']),
      evidence: jobPreviewEvidenceSchema.nullable(),
      problems: z.array(text),
    }),
  ),
  Workspace: workspace,
  Actor: actorSchema,
  Session: response<Session>()(
    z.object({
      workspace,
      actor: actorSchema,
      scopes: z.array(z.enum(['read', 'write', 'schema:write', 'admin'])),
      person: z.boolean(),
      jobsAvailable: z.literal(true).optional(),
      voiceAvailable: z.literal(true).optional(),
      agentsAvailable: z.literal(true).optional(),
      agentAvailable: z.literal(true).optional(),
      pagesAvailable: z.literal(true).optional(),
      whatsappPage: z.literal(true).optional(),
    }),
  ),
  Error: response<ErrorBody>()(
    z.object({
      error: z.object({ code: text, message: text, details: values.optional() }),
    }),
  ),
  Record: record,
  RecordReference: recordReference,
  RecordPage: response<RecordPage>()(
    z.object({ ...page, records: z.array(record), issues: z.array(text).optional() }),
  ),
  WriteResult: response<WriteResponse>()(
    z.object({
      id,
      created: z.boolean(),
      fields: z.record(text, z.enum(['applied', 'pending_review', 'superseded'])),
      record,
    }),
  ),
  MergeResult: response<MergeResult>()(
    z.object({
      id,
      mergedId: id,
      merged: z.boolean(),
      recomputedRecordIds: z.array(id),
      record,
    }),
  ),
  EventPage: response<EventPage>()(z.object({ ...page, records: z.array(eventRecord) })),
  EventRecord: eventRecord,
  EventRead: response<PresentedRecord & { event: EventDetails }>()(
    record.extend({ event: eventDetails }),
  ),
  EventDetails: eventDetails,
  Participants: participants,
  AddedLinks: addedLinks,
  LoggedEvent: response<LogEventResult>()(
    z.object({
      id,
      type: text,
      created: z.boolean(),
      participants,
      about: z.array(id),
      added: addedLinks.optional(),
    }),
  ),
  SchemaDiffOperation: diffSchema,
  SchemaOperation: schemaOperationSchema,
  SchemaChange: schemaChange,
  SchemaChangeResult: response<
    Omit<SchemaChangeResult, 'change'> & { change: StoredSchemaChange | null }
  >()(
    z.object({
      status: z.enum([...SCHEMA_CHANGE_STATUSES, 'unchanged']),
      change: schemaChange.nullable(),
      schemaVersion: z.int(),
      recordIds: z.array(id).optional(),
    }),
  ),
  SchemaDescription: response<SchemaDescription>()(
    z.object({
      canActForYourPerson: z
        .union([
          z.object({ allowed: z.literal(true), role: z.enum(['admin', 'editor']) }),
          z.object({ allowed: z.literal(false) }),
        ])
        .optional(),
      workspace: workspace.extend({
        schemaVersion: z.int(),
        initialized: z.boolean(),
        templates: z.array(z.object({ name: text, version: z.int(), appliedAt: timestamp })),
      }),
      workspaceBindings: z.object({
        requirements: z.object({
          contact: z.object({
            object: z.object({
              class: z.literal('entity'),
              active: z.literal(true),
              visible: z.literal(true),
            }),
            label: z.object({
              types: z.tuple([z.literal('text'), z.literal('full_name')]).readonly(),
              writable: z.literal(true),
              nullable: z.literal(true),
              unique: z.literal(false),
            }),
            emails: z.object({
              types: z.tuple([z.literal('emails')]).readonly(),
              writable: z.literal(true),
              nullable: z.literal(true),
              unique: z.literal(true),
              normalizedClaims: z.literal(true),
            }),
            phones: z.object({
              types: z.tuple([z.literal('phones')]).readonly(),
              writable: z.literal(true),
              nullable: z.literal(true),
              unique: z.literal(false),
            }),
            linkedin: z.object({
              types: z.tuple([z.literal('links')]).readonly(),
              writable: z.literal(true),
              nullable: z.literal(true),
              unique: z.literal(false),
              optional: z.literal(true),
            }),
            creation: z.literal(WORKSPACE_BINDING_REQUIREMENTS.contact.creation),
          }),
          conversation: z.object({
            object: z.object({
              class: z.literal('event'),
              active: z.literal(true),
              visible: z.literal(true),
            }),
            notes: z.object({
              types: z.tuple([z.literal('text')]).readonly(),
              writable: z.literal(true),
              nullable: z.literal(true),
              unique: z.literal(false),
              core: z.literal(false),
            }),
            creation: z.literal(WORKSPACE_BINDING_REQUIREMENTS.conversation.creation),
          }),
        }),
        current: z
          .object({
            contact: z.object({
              object: z.object({ id, name: text }),
              label: z.object({ id, name: text }),
              emails: z.object({ id, name: text }),
              phones: z.object({ id, name: text }),
              linkedin: z.object({ id, name: text }).optional(),
            }),
            conversation: z.object({
              object: z.object({ id, name: text }),
              notes: z.object({ id, name: text }),
            }),
          })
          .nullable(),
      }),
      objects: z.array(objectView),
      valueFormats: z.partialRecord(z.enum(FIELD_TYPES), text),
      members: z.array(workspaceMember).optional(),
      membersTruncated: z.literal(true).optional(),
      builtIns: z.array(
        z.object({
          name: z.enum(['fact', 'comment', 'memory']),
          labelSingular: text,
          labelPlural: text,
          description: text,
          fields: z.array(z.object({ name: text, type: text, description: text })),
          writeWith: z.array(text),
          readWith: z.array(text),
          profiles: z.array(profile).optional(),
        }),
      ),
    }),
  ),
  MemberPage: response<MemberPage>()(
    z.object({ members: z.array(workspaceMember), nextCursor: text.nullable() }),
  ),
  MemberAssignments: response<MemberAssignments>()(
    z.object({
      assignments: z.array(z.object({ object: text, field: text, count: z.int() })),
    }),
  ),
  AssignedList: assignedList,
  Fact: fact,
  FactsPage: response<FactPlace & { facts: PresentedFact[]; nextCursor: string | null }>()(
    z.intersection(factPlace, z.object({ facts: z.array(fact), nextCursor: text.nullable() })),
  ),
  HistoricalFact: response<PresentedFact & { status: NonNullable<PresentedFact['status']> }>()(
    z.intersection(fact, z.object({ status: factStatus })),
  ),

  Comment: comment,
  CommentPage: response<CommentPage>()(
    z.object({
      record: id,
      items: z.array(comment),
      total: z.int(),
      nextCursor: text.nullable(),
    }),
  ),
  DeleteRecord: response<DeleteRecordResult>()(
    retraction.partial().extend({ ...deleted, deletedRecordIds: z.array(id) }),
  ),
  RetractEvent: response<RetractEventResult>()(retraction.extend(deleted)),
  SavedView: savedView,
  ViewCheckResult: response<ViewCheckResult>()(
    z.union([
      z.object({
        ok: z.literal(false),
        problems: z.array(z.object({ path: text, message: text })),
      }),
      z.object({
        ok: z.literal(true),
        problems: z.tuple([]),
        count: z.int(),
        groups: z.array(aggregateGroup).optional(),
        preview: savedView.extend({ id: text }),
      }),
    ]),
  ),
  Assertion: assertion,
  DashboardSummary: dashboardSummary,
  SavedDashboard: response<SavedDashboard>()(
    dashboardSummary.extend({
      program: text,
      issues: z.array(z.object({ statement: text, message: text })),
      undo: undoReference.optional(),
    }),
  ),
  WhatsAppChat: whatsAppChat,
  WhatsAppChatMessage: whatsAppMessage,
  WhatsAppPageState: response<WhatsAppPageState>()(
    z.object({
      on: z.boolean(),
      numbers: z.array(
        z.object({
          number: text,
          connected: z.boolean().describe('False once the number left the workspace.'),
        }),
      ),
      changedBy: actorSchema.nullable(),
      changedAt: timestamp.nullable(),
    }),
  ),
  PageSummary: pageSummary,
  PageDetail: pageDetail,
  SavedPage: response<SavedPage>()(
    pageSummary.extend({
      ...pageWarnings,
      openInRetainer: text.optional(),
      preview: pagePreview.nullable(),
    }),
  ),
  PublishedPage: response<PublishedPage>()(
    pageSummary.extend({
      ...pageWarnings,
      openInRetainer: text.optional(),
      linkCount: z.int().describe('Links that now show this version.'),
    }),
  ),
  PagePreview: pagePreview,
  DeletedPage: response<DeletedPage>()(
    z.object({
      ...pageRemoval,
      affected: z.object({ links: z.int(), submissions: z.int() }),
    }),
  ),
  PageLink: pageLink,
  SharedPage: response<SharedPage>()(
    pageLink.extend({
      url: text.describe('It stays the same for this page and record.'),
      data: values,
      empty: z.array(text),
      unpublishedChanges: z.boolean(),
    }),
  ),
  PageSubmission: pageSubmission,
  PageSubmissionDetail: response<PageSubmissionDetail>()(
    pageSubmission.omit({ preview: true }).extend({ answers: pageAnswers, data: values }),
  ),
  DeletedPageSubmission: response<DeletedPageSubmission>()(z.object(pageRemoval)),
  AggregateResult: response<AggregateResult>()(
    z.object({
      total: z.int(),
      issues: z.array(text).optional(),
      values: z.array(aggregateValue),
      tooManyGroups: z.literal(true).optional(),
      groups: z.array(aggregateGroup).optional(),
    }),
  ),
  RecordActivityPage: response<RecordActivityPage>()(
    z.object({
      items: z.array(
        z.discriminatedUnion('kind', [
          z.object({
            id,
            object: text,
            kind: z.literal('event'),
            at: timestamp,
            event: eventDetails,
            via,
            job: activityJob.optional(),
          }),
          activityEntry,
          activityChange,
          z.object({
            kind: z.literal('job'),
            id,
            at: timestamp,
            job: activityJob,
            summary: text,
            state: jobState,
          }),
          z.object({
            kind: z.literal('comment'),
            id,
            at: timestamp,
            author: actorSchema,
            body: text,
          }),
        ]),
      ),
      channels: z.array(text).optional(),
      nextCursor: text.nullable(),
      references,
    }),
  ),
  AttachedEventPage: response<AttachedEventPage>()(
    z.object({
      items: z.array(record.extend({ event: eventDetails, via })),
      channels: z.array(text).optional(),
      nextCursor: text.nullable(),
      references,
      members: members.optional(),
    }),
  ),
  EventContentPage: response<EventContentPage>()(
    z.object({
      parts: z.array(z.object({ id, occurredAt: timestamp, originalDate: text.nullable(), text })),
      nextAfter: text.nullable(),
      speakers: z
        .array(
          z.object({
            speaker: text,
            label: text,
            name: text.nullable(),
            recordId: id.nullable(),
          }),
        )
        .optional()
        .describe("For a recorded meeting: who each speaker label is, when it's known."),
    }),
  ),
  TimelineItem: timelineItem,
  TimelinePage: response<TimelinePage>()(
    z.intersection(
      factPlace,
      z.object({ items: z.array(timelineItem), nextCursor: text.nullable() }),
    ),
  ),
  MergeSuggestion: mergeSuggestion,
  UnresolvedParticipant: unresolvedParticipant,
  ReviewQueue: response<ReviewQueue>()(
    z.object({
      pendingAssertions: z.array(assertion),
      unresolvedParticipants: z.array(unresolvedParticipant),
      mergeSuggestions: z.array(mergeSuggestion),
      deletionRequests: z.array(deletionRequest),
      jobQuestions: z
        .array(
          z.object({
            id,
            job: z.object({ id, name: text, description: text.nullable(), goal: text }).nullable(),
            record: z.object({ id, label: text.nullable() }).nullable(),
            question: text,
            options: z.array(text),
            createdAt: timestamp,
          }),
        )
        .optional(),
      totals: reviewCollection(z.int()),
      nextCursors: reviewCollection(text.nullable()),
    }),
  ),
  LinkedRecordPage: response<LinkedRecordPage>()(
    z.object({
      items: z.array(linkedRecord),
      nextCursor: text.nullable(),
      totals: z.record(text, z.int()),
    }),
  ),
  CalendarResult: calendarResult,
  RecordCalendarPage: z.object({ items: z.array(calendarEntry), nextCursor: text.nullable() }),
  ContextPack: response<ContextPack>()(
    z.object({
      record: record.pick({ id: true, object: true, label: true }).extend({
        fields: z.record(
          text,
          z.object({ value: z.unknown(), writtenBy: actorSchema, observedAt: timestamp }),
        ),
      }),
      linkedRecords: z.array(
        z.object({
          object: text,
          total: z.int(),
          items: z.array(linkedRecord.omit({ object: true })),
        }),
      ),
      facts: z.array(contextFact),
      recentEvents: z.array(eventItem),
      upcoming: z.array(calendarEntry).optional(),
      members: members.optional(),
      omitted: z.object({ linkedRecords: z.int(), facts: z.int(), recentEvents: z.int() }),
      tokenEstimate: z.int(),
    }),
  ),
  ProfileContextPack: response<ProfileContextPack>()(
    z.object({
      profile,
      label: text.nullable(),
      assigned: assignedList.optional(),
      facts: z.array(contextFact),
      omitted: z.object({ facts: z.int() }),
      tokenEstimate: z.int(),
    }),
  ),
  SearchResult: response<SearchResult>()(
    z.object({
      records: z.array(
        recordReference.extend({
          match: z.enum(['text', 'similar_label']),
          detail: text.optional(),
        }),
      ),
      facts: z.array(
        z.intersection(factPlace, z.object({ id, content: text, validFrom: timestamp })),
      ),
      events: z.array(
        eventItem.omit({ via: true }).extend({
          records: z.array(id),
          match: z.literal('content').optional(),
        }),
      ),
      references: references.optional(),
    }),
  ),
  DeleteImpact: response<DeleteImpact>()(
    z.object({
      id,
      records: z.array(z.object({ object: text, count: z.int() })),
    }),
  ),
  BulkDeleteImpact: response<BulkDeleteImpact>()(
    z.object({
      ids: z.array(id),
      records: z.array(z.object({ object: text, count: z.int() })),
    }),
  ),
  MergeSuggestionDecision: response<MergeSuggestionDecision>()(
    z.object({
      id,
      status: z.literal('dismissed'),
    }),
  ),
  MoveEventsResult: response<MoveEventsResult>()(
    z.object({
      id: id.nullable(),
      dryRun: z.boolean(),
      from: text,
      to: text,
      eventIds: z.array(id),
      fields: z.array(z.object({ from: text, to: text, events: z.int() })),
      dropped: z.array(z.object({ field: text, events: z.int(), assertions: z.int() })),
      defaults: z.array(z.object({ field: text, events: z.int() })),
    }),
  ),
  TemplateView: response<TemplateView>()(
    z.object({
      name: text,
      version: z.int(),
      label: text,
      description: text,
      applied: z.boolean(),
      adds: z.object({
        objects: z.array(z.object({ name: text, fields: z.array(text) })),
        fields: z.array(z.object({ object: text, field: text })),
      }),
    }),
  ),
  // File responses extend this component with the file ID and state.
  FileMetadata: z.object(fileMetadataSchema.shape),
  FileTransfer: response<SignedTransfer>()(
    z.object({ url: text, headers: z.record(text, text), expiresAt: timestamp }),
  ),
  RecorderIdentity: response<RecorderIdentityView>()(
    z.object({
      workspace: z.object({ id, name: text, slug: text }),
      googleCalendarInstallationId: id.optional(),
      person: z.object({ id, name: text }),
      canRecord: z.boolean(),
      linkedinSyncMode: z.literal('thread-snapshot').optional(),
      canSyncLinkedIn: z.boolean().optional(),
    }),
  ),
  RecorderPeople: response<RecorderPeopleView>()(
    z.object({
      people: z.array(
        z.object({
          id,
          name: text.nullable(),
          email: text.nullable().describe('One unique email of the record, if it has one.'),
        }),
      ),
    }),
  ),
  Recording: recording,
  RecordingPage: z.object({ recordings: z.array(recording), nextBefore: id.nullable() }),
  StartRecordingResult: response<StartRecordingResult>()(
    z.object({
      recording,
      created: z.boolean(),
      uploadToken: text.optional().describe('Recall SDK token while the upload is pending.'),
      alsoRecording: z
        .array(
          z.object({
            id,
            owner: recordingOwner,
            mine: z.boolean(),
            source: z.enum([...RECORDING_SOURCES, 'call']),
            startedAt: timestamp,
          }),
        )
        .describe('Other recordings of the same meeting already running: say so to the person.'),
    }),
  ),
  RecordingPartTransfer: response<RecordingPartTransfer>()(
    z.object({
      index: z.number().int(),
      url: text,
      headers: z.record(text, text),
      expiresAt: timestamp,
    }),
  ),
  RecordingPlayback: response<RecordingPlayback>()(
    z.object({
      url: text,
      expiresAt: timestamp,
      mediaType: text,
      durationMs: z.number().int().nullable().describe('The length saved with the recording.'),
    }),
  ),
  RecordingTranscriptPage: response<RecordingTranscriptPage>()(
    z.object({
      turns: z.array(recordingTurn),
      speakers: recordingSpeakers,
      nextAfter: z.number().int().nullable(),
    }),
  ),
  RecordingConfig: response<RecordingConfig>()(
    z.object({
      available: z.boolean().describe('False when the server has no file storage.'),
      enabled: z.boolean(),
      transcription: z.boolean(),
      limits: z.object({
        partBytes: z.number().int(),
        parts: z.number().int(),
        bytes: z.number().int(),
        durationMs: z.number().int(),
      }),
      liveMediaTypes: z.array(text).readonly(),
      uploadMediaTypes: z.array(text).readonly(),
      intakes: z.array(z.enum(['parts', 'recall'])),
      recallRegion: z.enum(RECALL_REGIONS).nullable(),
      liveText: z.boolean(),
      minimumClientVersion: text,
    }),
  ),
  RecordingNotes: recordingNotes,
  RecordingNotesPlan: response<RecordingNotesPlan>()(
    z.object({
      fields: z.array(
        z.object({
          typeId: id,
          label: text,
          field: id.nullable(),
          fieldLabel: text.nullable(),
          workspaceBinding: z.boolean(),
          options: z.array(recordingOption),
        }),
      ),
      contact: z.object({ label: text, companies: z.array(recordingOption) }).nullable(),
    }),
  ),
  RecordingSettings: response<RecordingSettings>()(
    z.object({
      notes: z
        .object({
          enabled: z.boolean(),
          fields: z.record(text, id),
          createGuests: z.boolean(),
          guestCompany: id.nullable(),
          contact: z.object({ id, label: text }).nullable(),
          instructions: text.nullable(),
          problems: z.array(text),
        })
        .optional(),
      enabled: z.boolean(),
      eventType: z.object({ id, name: text, label: text }).nullable(),
      eventTypeProblem: z.enum(['missing', 'required_fields']).nullable(),
      keepAudioDays: z.union([z.literal(30), z.literal(90)]).nullable(),
      transcription: z.boolean(),
      provider: text.nullable(),
    }),
  ),
};

export function buildResponseSchemas() {
  const names = new Map<z.core.$ZodType, string>(
    Object.entries(responses).map(([name, validator]) => [validator, name]),
  );
  return Object.fromEntries(
    Object.entries(responses).map(([name, validator]) => {
      const { $schema: _, ...schema } = z.toJSONSchema(validator, {
        io: 'input',
        unrepresentable: 'any',
        override({ zodSchema, jsonSchema }) {
          if (
            zodSchema === jobPrepareInput.shape.input ||
            zodSchema === jobPlanVersionInput.shape.inputSchema ||
            zodSchema === jobRecordFilter
          )
            jsonSchema.additionalProperties = true;
          const component = names.get(zodSchema);
          if (!component || zodSchema === validator) return;
          for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
          jsonSchema.$ref = `#/components/schemas/${component}`;
        },
      });
      // The Jobs JSON maps use unrestricted JSON values instead of local recursive references.
      if (name.startsWith('Job') || name.startsWith('Automation')) delete schema.$defs;
      return [name, schema];
    }),
  );
}
