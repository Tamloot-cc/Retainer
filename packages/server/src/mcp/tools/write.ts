import type { McpServer } from '@modelcontextprotocol/server';
import {
  nameSpeakersSchema,
  PROFILE_ALIASES,
  sourceEventCorrectionFields,
  sourceEventCorrectionSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../../caller.js';
import type { Sql } from '../../db/client.js';
import { invalid } from '../../errors.js';
import {
  upsertRecordInput,
  upsertRecords,
  upsertRecordsInput,
  writeRecord,
} from '../../http/record-upserts.js';
import { zodError } from '../../http/request.js';
import {
  addLinksInputSchema,
  MAX_PARTICIPANTS,
  participantInputSchema,
} from '../../memory/event-links.js';
import { logEventInputSchema } from '../../memory/events.js';
import { rememberInputSchema } from '../../memory/facts.js';
import { moveEventsInputSchema } from '../../memory/move.js';
import { addEventLinksFor, logEventFor, moveEventsFor, remember } from '../../memory/service.js';
import { nameEventSpeakers } from '../../recordings/service.js';
import { decideAssertion, dismissSuggestion } from '../../records/service.js';
import { requestSchemaChange, schemaChangeRequestSchema } from '../../schema-engine/service.js';
import { correctSourceEvent } from '../../sources/corrections.js';
import { run } from '../shared.js';

const syncedEventsReadOnly =
  'Synced events are read-only here. Ask a workspace admin to use Correct synced event in the web app ' +
  'to change their title or summary.';

/** Who took part in an event and what it is about, as `log_event` and `link_event` take them. */
const linkInputs = {
  participants: z
    .array(
      z.strictObject({
        handle: participantInputSchema.shape.handle.describe('An email address or phone number.'),
        recordId: participantInputSchema.shape.recordId.describe(
          'The record of this participant, when you know it. Needed to link a participant ' +
            'known only by phone.',
        ),
        role: participantInputSchema.shape.role.describe(
          'The part they played, in your words, e.g. "customer", "from", "attendee".',
        ),
      }),
    )
    .max(MAX_PARTICIPANTS)
    .default([])
    .describe(
      'Who took part (people only); each needs a handle, a recordId, or both. Records the ' +
        'event concerns, such as a company or project, go in about.',
    ),
  about: logEventInputSchema.shape.about.describe(
    'IDs of the entities the event is about: the company, project, deal or tasks it ' +
      "concerns. It then shows in those records' get_context and query_records with linked. " +
      'Unknown or deleted IDs fail the call, and an event fails with invalid_link: an event ' +
      'is not linked to another event.',
  ),
};

const logEventInput = z.strictObject({
  ...logEventInputSchema.shape,
  type: logEventInputSchema.shape.type.describe(
    "The event type's API name. For meetings, calls, emails and chats, use the conversation " +
      'event type in describe_schema (workspaceBindings.current.conversation.object.name) when bound. With no binding, use ' +
      'the applicable existing type. describe_schema lists them as objects of class "event".',
  ),
  channel: logEventInputSchema.shape.channel.describe(
    'The source system or account the event came from, e.g. "gmail", "zoom", "tamloot", ' +
      '"whatsapp-business". Part of its identity and fixed once logged: use a distinct channel ' +
      'per source account when their external IDs could overlap. What kind of conversation it ' +
      'was is the medium field, not the channel.',
  ),
  externalId: logEventInputSchema.shape.externalId.describe(
    "The source's own ID (message, thread, meeting or call ID). Logging it again with the " +
      'same input returns the same event; without it, retries log duplicates.',
  ),
  occurredAt: logEventInputSchema.shape.occurredAt.describe(
    'When it happened, ISO 8601 with a UTC offset, e.g. "2026-10-29T14:00:00+02:00".',
  ),
  title: logEventInputSchema.shape.title.describe('A short title.'),
  summary: logEventInputSchema.shape.summary.describe(
    'Your own short summary. Not a transcript or message body: store only what the ' +
      'workspace should keep.',
  ),
  fields: logEventInputSchema.shape.fields.describe(
    'The event type\'s other fields by name, e.g. { "medium": "call" } for a conversation, ' +
      'or { "deal": "<record id>" } for a type with a deal relation. Title and summary go at ' +
      'the top level, not here.',
  ),
  ...linkInputs,
});

const linkEventInput = z.strictObject({
  event: z.uuid().describe('The event ID.'),
  ...linkInputs,
});

const rememberInput = z.strictObject({
  record: z
    .union([z.uuid(), z.enum(PROFILE_ALIASES)])
    .describe(
      'The record the fact is about; or "workspace" for how the business works, shared by ' +
        'everyone; or "me" for the person you work for (preferences, style, goals), private to ' +
        "them. Customer knowledge always goes on the customer's record.",
    ),
  ...rememberInputSchema.shape,
  text: rememberInputSchema.shape.text.describe(
    'One plain-language fact, e.g. "Legal review at Acme usually takes two weeks."',
  ),
  source: rememberInputSchema.shape.source.describe(
    'The event id (from log_event) the fact comes from; the fact is valid from that ' +
      "event's date. Without it, the fact rests on you as its author, valid from now.",
  ),
  quote: rememberInputSchema.shape.quote.describe(
    'Optional short quote from the source that supports the fact. Needs source.',
  ),
  supersedes: rememberInputSchema.shape.supersedes.describe(
    'The ID of a current fact this one replaces; it stays in history. On the same record ' +
      'it corrects that fact. On another record (or memory) it moves it: pass the same text ' +
      'and no source or quote, and its evidence is copied. Not a fact a person wrote, and ' +
      'not a shared fact into me.',
  ),
  idempotencyKey: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Retrying with the same key returns the first result instead of a second fact.'),
});

export function registerWriteTools(server: McpServer, sql: Sql, caller: Caller): void {
  server.registerTool(
    'name_speakers',
    {
      title: 'Name the speakers of a recorded meeting',
      description:
        'A recorded meeting\'s transcript (get_event_content) labels speakers "Speaker 1", ' +
        '"Speaker 2"; its speakers list maps each label to its key (speaker_0, speaker_1). ' +
        'Once you know from what was said who a speaker is, name them: a person record by ' +
        'recordId (preferred), or a plain name when there is no record. null removes a name. ' +
        'Name only speakers you are sure of. The stored text keeps its labels; the names ' +
        'show beside it. Returns every speaker with its name.',
      inputSchema: z.strictObject({
        event: z.uuid().describe('The event ID of the recorded meeting.'),
        speakers: nameSpeakersSchema.shape.speakers.describe(
          'speaker_N → { recordId } or { name }, or null to remove a name.',
        ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ event, speakers }) =>
      run(caller, 'write', () => nameEventSpeakers(sql, caller, event, { speakers })),
  );

  server.registerTool(
    'upsert_record',
    {
      title: 'Create or update a record',
      description:
        'Writes field values to one record. Find it by id, or by match on one unique field ' +
        '(e.g. emails). With neither, a new record is created. If id or match finds nothing ' +
        'the call fails, unless ifMissing is "create"; so "update Dana\'s address" can never ' +
        'create a second Dana by mistake.\n\n' +
        'Values learned from a conversation should cite it: log it with log_event first ' +
        'and pass its id as source. An event logged with log_event can be corrected here. ' +
        `${syncedEventsReadOnly}\n\n` +
        'The response reports each field: "applied" (it is now the value), "pending_review" ' +
        '(a person set a different value; yours waits for their approval, so say so) or ' +
        '"superseded" (kept in history; a newer or higher-precedence value stands). ' +
        'Validation errors name the field and the allowed values or expected format.\n\n' +
        'Assign someone by writing a member field: a member\'s ID or email, or "me" for the ' +
        "person you work for, never a name. It applies at once, also over a person's choice. " +
        'Find members with describe_schema or list_members; if two fit, ask your user.',
      inputSchema: upsertRecordInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    (input) => run(caller, 'write', () => writeRecord(sql, caller, input)),
  );

  server.registerTool(
    'upsert_records',
    {
      title: 'Create or update several records',
      description:
        'Use this to save several records at once, each with the same inputs and rules as ' +
        `upsert_record. ${syncedEventsReadOnly} Results come back per item in input order, including field outcomes ` +
        'or an error. Other items still run if one fails. For creates without id or match, ' +
        'give each item its own idempotencyKey so the batch can be retried without duplicates.',
      inputSchema: upsertRecordsInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ items }) => run(caller, 'write', () => upsertRecords(sql, caller, items)),
  );

  server.registerTool(
    'correct_synced_event',
    {
      title: 'Correct a synced event',
      description:
        'Correct the title or summary of the current synced event. Works when your person is a workspace ' +
        'Admin and lets this connection act for them. ' +
        'Corrections carry forward to later source revisions and the original values remain in history. ' +
        'Pass null to clear a correction and restore the current source value. Omit a field to leave it alone. ' +
        'Tamloot AI notes are included in the summary.',
      inputSchema: z.strictObject({ event: z.uuid(), ...sourceEventCorrectionFields.shape }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ event, ...input }) =>
      run(caller, 'write', () =>
        correctSourceEvent(sql, caller, event, sourceEventCorrectionSchema.parse(input)),
      ),
  );

  server.registerTool(
    'decide_review',
    {
      title: 'Decide a review item',
      description:
        'Decide something that waits in the Review inbox, when your person asked you to. For a value ' +
        '(an upsert result with pending_review gives its assertionId), accept or reject it. For a suggested ' +
        'duplicate, dismiss it to keep both records. Works when your person lets this connection act for them. ' +
        'The earlier value stays in the record history, so accepting can be corrected later.',
      inputSchema: z.strictObject({
        kind: z.enum(['value', 'duplicate']),
        id: z.uuid().describe('The assertion ID of a value, or the ID of the suggested duplicate.'),
        decision: z.enum(['accept', 'reject', 'dismiss']),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ kind, id, decision }) =>
      run(caller, 'write', async () => {
        if (kind === 'value' && decision !== 'dismiss')
          return decideAssertion(sql, caller, id, decision);
        if (kind === 'duplicate' && decision === 'dismiss')
          return dismissSuggestion(sql, caller, id);
        throw invalid('Accept or reject a value; dismiss a duplicate.');
      }),
  );

  server.registerTool(
    'log_event',
    {
      title: 'Log an event',
      description:
        'Logs an interaction that happened. A request to enter a contact or project needs no event. ' +
        'Only include people who took part as participants. People merely mentioned belong in about. ' +
        'Log meetings, calls, emails and chats with the designated conversation event type. Set its medium field if defined. Use another event type only when ' +
        'the workspace defines one for that kind of event. Give when it happened, a title, your own ' +
        'short summary, its other fields, who took part (participants) and the records it ' +
        'concerns (about: e.g. the company and project of a meeting with Dana about the Acme ' +
        'pilot). Do this first after a conversation, then pass the returned id as source to ' +
        'upsert_record and remember.\n\n' +
        'Participants are matched by email to existing records. The response lists matched ' +
        'participants with their recordId, and unmatched ones with a reason: "no_match" (no ' +
        'record has this email; create the person with upsert_record if worth keeping, then call ' +
        'link_event with the same handle and role plus the new recordId), ' +
        '"phone_only" (phones never match on their own; pass recordId if you know it), ' +
        '"deleted_record" (the email belongs to a deleted record; a person will review it) ' +
        'or "ambiguous" (several records claim it; candidates lists them). Retainer never ' +
        'creates records for you.\n\n' +
        'Logging the same channel and externalId again returns the same event with ' +
        'created: false, after adding the participants and about records it did not have ' +
        '(listed in added). Existing no_match or phone_only participants are re-resolved in place ' +
        'and successful matches are also listed in added.participants.matched. Ambiguous rows ' +
        'require an explicit recordId among their candidates; deleted_record ' +
        'rows stay for people review. Nothing is removed. A different type, occurredAt, title, summary ' +
        'or field value is a conflict (event_conflict): an edited source needs a new ' +
        'externalId. event_retracted means that source was deleted: do not log it ' +
        'again.',
      inputSchema: logEventInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    (input) => run(caller, 'write', () => logEventFor(sql, caller, input)),
  );

  server.registerTool(
    'link_event',
    {
      title: 'Link an event to records',
      description:
        'Links an event that is already logged to records, by its ID, so it shows on their ' +
        'timelines. Works for imported events too. Give participants for people who took part, ' +
        'about for the records it concerns, or both. To link a participant the event already ' +
        'lists as unmatched, pass their handle and role exactly as the event shows them, plus ' +
        'the recordId: that row is linked in place. A role is part of who took part, so the ' +
        'same record with another role is listed twice. Repeating a call adds nothing. ' +
        'Returns the event, with what this call added in added. A record in about that now takes ' +
        'part is listed only as a participant. When the source of an imported event sends a new ' +
        'version, the links move to it; a replaced version answers source_superseded with the ' +
        'currentEventId to use.',
      inputSchema: linkEventInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ event, ...input }) =>
      run(caller, 'write', async () => {
        const links = addLinksInputSchema.safeParse(input);
        if (!links.success) throw zodError(links.error);
        return addEventLinksFor(sql, caller, event, links.data);
      }),
  );

  server.registerTool(
    'move_events',
    {
      title: 'Move events to another event type',
      description:
        'Changes the type of logged events, e.g. every meeting to conversation with ' +
        'defaults { "medium": "meeting" }, keeping each event\'s id, channel and externalId, ' +
        'participants, about records, and the values and facts that cite it. Use it instead ' +
        'of deleting and re-logging, which retracts what cites the events and blocks their ' +
        'source for good. Without events, every event of from moves, all or nothing.\n\n' +
        'Fields map by name (title and summary always do); fields maps the ones named ' +
        'differently. If the target has no field for some values, the move is refused with ' +
        'the list (unmapped_fields): map them, or list them in drop only if your user agrees ' +
        'to delete those values. defaults fills target fields the events have no value for, ' +
        'and is compared like a logged value when the source is logged again.\n\n' +
        'Moving needs a person: a user key with the admin scope. With your own key, set ' +
        'dryRun: true (needs schema:write) to get exactly what would move, then show your ' +
        'user and let them run it.',
      inputSchema: moveEventsInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (input) => run(caller, 'schema:write', () => moveEventsFor(sql, caller, input)),
  );

  server.registerTool(
    'remember',
    {
      title: 'Remember a fact',
      description:
        'Stores one plain-language fact about a record that does not fit a field, e.g. ' +
        '"Legal review at Acme usually takes two weeks." Cite the event it came from as ' +
        'source (from log_event), with an optional short quote; the fact is then valid from ' +
        "that event's date. Without source, the fact has no sources and rests on you as " +
        'its author. One fact per call; field values belong in upsert_record. ' +
        'record "workspace" or "me" stores what is not about a record (get_guide("memory")). ' +
        'When a fact changes or sits on the wrong record, pass supersedes; you cannot delete one.',
      inputSchema: rememberInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ record, idempotencyKey, ...input }) =>
      run(caller, 'write', () => remember(sql, caller, record, input, idempotencyKey)),
  );

  server.registerTool(
    'propose_schema_change',
    {
      title: 'Change the schema',
      description:
        'Each create_object operation has the shape {"op":"create_object","object":{...}}. Put ' +
        'type-specific field options inside field.settings. get_guide("discover_schema") includes a complete setup request. ' +
        'Requests schema operations: create_object, create_field, add_option and label or ' +
        'description changes are applied at once. Renames, deletions, removing options and ' +
        'making a field required or unique are only proposed: a person with admin access ' +
        'approves them, and the response says "proposed". Field types cannot be changed; ' +
        'create a new field instead. Fields are not searchable unless you set isSearchable: ' +
        'set it on text fields people will look records up by (the label field is always ' +
        'searchable). Give a short reason. Needs the schema:write scope.\n\n' +
        'Make the smallest change that works: an option before a field, a field before an ' +
        'object. Meetings, calls, emails and chats are conversations (log_event): add an ' +
        'option to medium or a field to conversation rather than a new type. Create an event ' +
        'type (class "event") only for events with fields a conversation would never use, ' +
        'such as a payment. Something with a state people change is an object; something that ' +
        'happened, reported by a source, is an event; a change to an object is its history, ' +
        'never an event (the object-or-event test in get_guide("schema_design")). One-off ' +
        'knowledge is a fact (remember), never an object or field. If you have not yet, read ' +
        'get_guide("schema_design") before creating an object. First setup must declare workspaceBindings using describe_schema requirements. Tell the user up front that after they agree in chat, a workspace admin approves setup in Retainer. Rebinding can use an empty operations list.',
      inputSchema: schemaChangeRequestSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (body) =>
      run(
        caller,
        'schema:write',
        () => requestSchemaChange(sql, caller, body),
        (result) => (result as { status: string }).status === 'failed',
      ),
  );
}
