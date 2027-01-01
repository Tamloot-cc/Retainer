# Retainer architecture

Retainer is an open-source memory layer for AI agents that work with customer
relationships. Agents and apps use it through a REST API and an MCP server.
An optional web app in `packages/web` gives people review, records,
provenance, chat, calendar, dashboard and automation screens; see
`FRONTEND.md` for its scope.

On top of that memory sit the parts that act: [extensions](#45-extension-runtime-availability)
bring data in and offer tools, [Jobs](#49-jobs) run work over time,
[voice agents](docs/specs/voice-agents.md) answer and place calls, and a
[workspace agent](docs/specs/agent.md) chats with members. Each reads and
writes through the same rules as any other caller. This document describes
the current design. The [specs](docs/README.md#specs) record why each feature
works the way it does.

It combines two ideas:

- **Schema as data** (from [Twenty](https://github.com/twentyhq/twenty)): the
  shape of the CRM (objects, fields, relations) is stored as rows, so a
  workspace, or an agent working in it, can extend the model at runtime.
- **Memory with provenance** (inspired by
  [Honcho](https://github.com/plastic-labs/honcho), but agent-written):
  agents read conversations with their own models and write typed field
  values, plain-language facts and a log of events (meetings, calls,
  emails and anything else that happens). Every value records who wrote it
  and which event it came from.

Retainer's core stays deterministic and calls no language model. Agents decide what to remember;
Retainer validates it, resolves conflicts, keeps its history and makes it
searchable. Conversations can stay with the agent, or be retained as an event's
full text, which is searchable, or as authorized file attachments, which are not
(1.3). Neither enters record JSON.

---

## 1. Data model

Three layers, all in one Postgres database.

### 1.1 Schema (metadata)

| Table            | Holds                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `object_types`   | Workspace-defined entities and event types. New workspaces start with system types. `class` is `entity`, `event` or `calendar` (1.3) |
| `fields`         | The fields of each object: type, settings, flags (`is_nullable`, `is_unique`, `is_filterable`, `is_searchable`), and `core_role` (`title` or `summary`) on an event type's core fields     |
| `schema_changes` | Every applied, proposed, rejected or failed change, with its operations and actor                                                                                                          |

Every schema row carries:

- `universal_id`: a stable UUID that is the same for a standard object or
  field in every workspace, so upgrades can find it.
- `owner`: `system` (shipped with Retainer), `workspace` (added by a user or
  integration), or `agent` (added by an agent).
- `status`: `active` or `deprecated`. A proposed change lives only in
  `schema_changes` until it is approved; nothing half-exists in the live
  schema.
- `key` (fields only): a short, permanent ID used as the JSON key in
  `records.data`. Renaming a field changes `name`, never `key`, so a rename
  never touches the data. Keys are never reused, even after a field is
  deleted.

- `is_protected`: set by the schema engine, never by a client, on objects and
  fields that server code depends on (below).

#### Protection

Server code depends on the hidden types (the workspace and member
profiles) and on the core `title` and `summary` fields of every event
type. The schema engine protects those elements.
Protected objects cannot be deleted, and protected fields cannot be deleted
or reshaped. Names, labels and descriptions can change under the usual
approval rules. Protection does not freeze record values. `describe_schema`
shows `isProtected` and identifies event core fields by `coreRole`.

New workspaces seed the hidden profiles and the protected `calendarEntry`.
The first business schema must declare a contact entity and a conversation
event. The engine validates both against the resulting schema and stores their
stable IDs in `workspaces.workspace_bindings` when it stamps `initialized_at`.
See [minimum workspace schema](docs/specs/minimal-workspace-schema.md).

An entity's optional `summaryFields` lists up to three field names in
header order. Set it on `create_object` or replace it on `update_object`
(`[]` clears it). The engine stores field universal IDs in
`object_types.summary_field_ids` so renames preserve the selection and
deleting a field removes it. Choose distinct fields other than the label.
Use plain text, numbers, booleans, dates, times, a single select, money,
a full name, a primary email, phone or link, or a single owning relation.
Headers use the record's existing values and resolved relation labels.

A visible object can also set `calendar` through the schema engine. The
mapping stores universal field IDs for Start, optional End or Duration, a
synced entry reference and hidden status values. The Calendar page reads
the resulting record overlays. A mapping can also name a fixed member or a member
field whose live records block their time ([calendar blocking](docs/specs/calendar-blocking.md)).

Workspaces carry a `schema_version` that increments on every applied change.
API and MCP schemas are cached per `(workspace, schema_version)`.

#### Field types

| Type                                                     | Stored as                                                           |
| -------------------------------------------------------- | ------------------------------------------------------------------- |
| `text`, `number`, `boolean`, `date`, `date_time`, `json` | Plain JSON values                                                   |
| `select`, `multi_select`                                 | Option value(s); options live in `fields.settings`                  |
| `money`                                                  | `{ amountMicros, currency }`                                        |
| `emails`                                                 | `{ primary, additional[] }`                                         |
| `phones`                                                 | `{ primary: { number, countryCode }, additional[] }`                |
| `links`                                                  | `{ primary: { url, label }, additional[] }`                         |
| `full_name`                                              | `{ first, last }`                                                   |
| `address`                                                | `{ street1, street2, city, state, postcode, country, lat, lng }`    |
| `relation`                                               | Not in `records.data`; see `record_links`                           |
| `member`                                                 | A user ID, or an array of them with `settings.multiple`             |
| `files`                                                  | Immutable opaque file ID list; bytes in authorized external storage |

Composite shapes are defined once in `@retainer/shared`, so every object that
has emails stores them the same way.

A text field's optional `settings.format` controls its display in the web
app. The default is `plain`. A `markdown` field still stores the source
string and uses the same search and filter rules.

#### Members

A `member` field holds people who sign in to the workspace: a task's
assignee, an appointment's practitioner
([member fields](docs/specs/member-field.md)). It stores user IDs. A write or
a filter also takes the email of a current member, or `me` for the person the
credential works for, which a saved view keeps as the word. A credential that
works for nobody gets `422 no_person`. With `multiple`, fixed at creation, the
value is a set that follows the rules of a many-to-many relation below, and
the field cannot group records.

People who leave stay on their records. `endLostMemberships` keeps their name
in `workspace_former_members`, in the transaction that ends their access, and
they can no longer be assigned. Names are read on each request and are never
copied into records or the search index. Workspaces nobody signs in to (key
mode) refuse the type with `members_unavailable`.

#### Built-in columns on every record

`id`, `created_at`, `updated_at`, `deleted_at` (soft delete), `created_by`,
`updated_by`, `merged_into_id` (set when the record was merged into another,
so IDs that agents kept still resolve). These are real columns on `records`,
not schema fields.

#### Relations

A `relation` field is defined on its owning side: `many_to_one` for one
record (`person.company`) or `many_to_many` for a set of records
(`deal.contacts`). The other side, if named with `inverseField`, is its
inverse, read from the same `record_links` rows: `one_to_many` for a
many-to-one field (`company.people`), `many_to_many` for a many-to-many
one (`person.contactDeals`). The engine marks every inverse
`settings.isInverse`, and only the owning side is written; `describe_schema`
shows inverses as `readOnly`. Cardinality and targets cannot change on an
existing field: create a new field instead.

A relation may also be polymorphic: `targetObjects` names two or more
objects it may point at (a deal's `customer`, a company or a person),
instead of `targetObject`. Either multiplicity works. Stored settings hold
the objects' universal IDs, so renames keep it. A polymorphic relation has
no inverse field (per-target inverses are deferred); the records pointing at
one target are found by filtering on the field. Deleting an object that a
polymorphic relation may also point at is refused and names the field: the
engine never narrows its targets, which would reinterpret existing values,
so the field is replaced first. A relation whose only target is deleted is
deprecated with it, as before.

Setting a link is a field assertion whose value is the target record's ID,
or for a set the whole array of IDs, so links follow the same write rules as
other fields; `record_links` is derived from the winning assertion, one row
per target, like `records.data`. A set is normalized before it is compared
or stored: duplicates dropped, ordered by ID, `[]` to clear it, `null`
refused; a required set needs at least one member. A write replaces the
whole set as one assertion, ranked like any other; there is no implicit
union, so two writers replacing a set do not each keep their members, and
a pending set changes no edges. Every member must be a live record of an
allowed target object in the same workspace, or the whole write fails.

The field's `onDelete` setting is applied by the application when the target
is soft-deleted: `cascade` soft-deletes the source records too; `set_null`
(the default) keeps the edge and the assertion, and reads skip the deleted
target. `cascade` is refused on many-to-many fields, since cascades follow
links at any depth and deleting one contact would delete every deal listing
it. The database cascade only covers hard deletes of edges, not the
asserted relation values.

`record_links.is_collection` marks a set's edges. A trigger sets it from the
field, never from the writer, and refuses edges on an inverse or
non-relation field; a unique index on `(workspace_id, source_record_id,
field_id, target_record_id)` keeps each edge once, and a partial unique
index on `(source_record_id, field_id) where not is_collection` holds a
single-record field to one edge in the database itself, even for a writer
that bypasses the application. Merges point sets at the survivor, once.
Hard deletion deletes single-record assertions that point at the deleted
record and removes it from every set assertion, current or past (2.1,
step 3), so a rebuild cannot recreate dangling links.

Sets filter with `containsAny` and `containsAll` (lists of record IDs) and
`isEmpty`; they take no comparisons and cannot be sorted.

#### Actor

Every write carries an actor: `{ type, id, name? }` where `type` is `user`,
`agent`, `integration`, or `system`. The credential decides the actor (an API
key, a person's session or an app's OAuth token); callers cannot claim to be
someone else. The server's own `system` actor (`retainer`) seeds hidden types
and applies a template chosen at workspace creation, and `system:operator`
records the operator CLI's membership changes; merges are attributed to the
merging user, and the consolidator writes no actor-stamped rows.

### 1.2 Records

| Table                | Holds                                                                                                                                                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `records`            | One row per entity: `workspace_id`, `object_type_id`, `data jsonb` (keyed by field `key`), `search tsvector` and `label` (5.1), built-in columns                                                                                        |
| `record_links`       | Relations as edges: `field_id`, `source_record_id`, `target_record_id`. Real foreign keys with cascade delete                                                                                                                           |
| `record_identifiers` | Normalized identifiers pointing at a record: every email, phone and website domain, the slug of every LinkedIn profile link, plus the value of every `is_unique` field. `(workspace_id, field_id, value)` is unique for `is_unique` fields (the standard `person.emails` is one) |

`records.data` is a **cache computed from `field_assertions`** (below). If the
layout ever needs to change, records are rebuilt from assertions.
`record_links` and `record_identifiers` are maintained in the same
transaction that recomputes `records.data`.

`record_identifiers` exists because composite fields (`emails`, `phones`,
`links`) keep extra values in an array that an expression index on
`data->>'<key>'` cannot see or enforce. It is used for participant matching,
for uniqueness, and for finding duplicates, and its unique constraint is what
stops two concurrent writes from creating the same person twice.
Each identifier row stores a canonical value and an explicit uniqueness
claim (`is_claim`); a fixed partial unique index over claims enforces `(workspace_id, field_id, value)` without
per-field DDL. Null values create no claim. Normalization is shared by
writes and lookup; generic unique values retain their JSON type so number
`1` and text `"1"` do not collide. Only `text`, `number`, `date` and
`emails` fields can be unique; the schema engine rejects the rest.

Only an exact identifier declared unique can automatically select a record.
Non-unique phones, shared inboxes, domains and name similarity produce
candidates. If supplied identifiers point to different records, return a
conflict with candidate IDs; never pick the first match or merge implicitly.
A losing concurrent create rolls back the entire provisional record and
retries lookup. Soft-deleted records retain uniqueness claims until the
workspace is purged (restoring a record is not in v1), so writes cannot
silently recreate them. An operator can free them sooner with
`retainer-ops record release` (7.1). A match on a
soft-deleted record follows `merged_into_id` when set; otherwise the
participant stays unresolved and is listed in `GET /v1/review`, rather than
attaching new events to a hidden record.

#### Why JSONB and not a table per object

Twenty creates a real Postgres table for every object in every workspace. We
store all records in one table instead, because:

- Agents add fields automatically. With JSONB that is one metadata row, with
  no DDL, locks or partial failures.
- Self-hosted upgrades stay simple: one fixed schema with normal migrations,
  not a migration per workspace.
- The hosted cloud can hold many workspaces without bloating the Postgres
  catalog.

To keep what real tables give you:

1. **Integrity for relations**: `record_links` has real foreign keys.
2. **Rename safety**: JSON keys are field `key`s, not names.
3. **Uniqueness without DDL**: `is_unique` is enforced through
   `record_identifiers`, not a per-field unique index.
4. **Shared indexes in v1**: equality filters use JSONB containment (`data
   @> …`) with the existing GIN index, scoped by workspace and object.
   `is_filterable` exposes a field to structured filters; it does not create
   an index. Range filters and sorts scan that object's rows with typed
   comparisons. Add expression indexes later only for measured workloads.
5. **Escape hatch**: a field that gets very hot can be promoted to a real
   column later.

Not in the first release: typed SQL views per object and workspace
(`crm_views.<workspace>_<object>`) for people and BI tools. They are DDL per
workspace and per schema change, which is exactly what the JSONB design
avoids, and on the hosted cloud they would bloat the catalog. A self-hosted
install can add them later as an opt-in.

### 1.3 Memory

| Table                       | Holds                                                                                                                                                                                                                                                                                                          |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event_records`             | One row per event record: `occurred_at`, `channel` and `external_id` (unique per workspace and channel when set, so logging the same source twice is a no-op). Immutable once logged.                                                          A deferred trigger requires the row for every event record |
| `event_links`               | The records linked to an event, in the order logged. `link = 'participant'`: who took part, as a normalized `handle` (email or phone) and/or a `record_id`, a free-text `role`, and an `unmatched_reason` when no record was matched. `link = 'about'`: a record it concerns (only `record_id`)                |
| `field_assertions`          | A claimed value for one field of one record: value, actor, source event (`source_record_id`), `is_initial`, confidence, `observed_at` (when the claim was true at the source), `status` (`active`, `superseded`, `pending_review`, `rejected`, `retracted`)                                                    |
| `facts`                     | Plain-language claims about a record: `content`, `kind` (`stated` or `inferred`), confidence, `valid_from` / `valid_to` (when it was true in the world), `superseded_by`                                                                                                                                       |
| `fact_sources`              | What a fact rests on: an event (`source_record_id`, with an optional quote the agent chose) or other facts (for inferences). A fact with no rows rests on its actor                                                                                                                                            |
| `event_moves`               | Each move of events to another event type: the actor, the two types, the event IDs and the field mapping, by ID and name, never values. Only ever added to                                                                                                                                                     |

`field_assertions.write_at` records transaction time for grouped Home feed
updates. It does not participate in assertion ranking. It is null for writes
before the Home migration, whose grouping cannot be reconstructed reliably.
The feed is a read projection, not a new stored event type; see
[FRONTEND.md 5.3c](FRONTEND.md#53c-activity--app).

`field_assertions.observed_at` and `facts.valid_from` come from the source
(rules 2.2 and 2.6), or the write time when nothing is cited; `valid_from`
has no `now()` default, so backfilled facts do not appear newly true. No v1 write path creates `inferred` facts,
premise-fact sources or `valid_to`; those columns are reserved.

Retainer stores what the agent chose to record, not the conversation itself.
A summary or quote is stored like any other value, so an agent should not put
in it what the workspace should not keep.

#### Voice agent conversations

`voice_agents` points to an active immutable definition in
`voice_agent_versions`. A kept build creates a row in
`voice_agent_proposals` for an editor or admin to publish.
`customer_conversations` pins the version and stores the channel, scope,
limits, the brief the agent was given, and the result with a call's trace.
`customer_action_calls` stores each action's idempotency key and its outcome
against that conversation. Published conversations use
the `voice_agent` event channel and the conversation ID as the external
identity. Previews log no event and simulate writes and extension tools.
`customer_numbers` holds the operator's Twilio numbers, each owned by a
workspace. `voice_agent_lines` binds one to the published agent that answers it.
Both changes are serialized with admission.
Each inbound call binds the line and provider Call SID to one conversation,
including calls the API could not admit. Admission uses the line lock
independently of Jobs configuration. A missed call is stored before the
API tries to log its CRM event. The voice worker retries if event logging
was blocked.
A job can also have an agent call someone. That is a `job_actions` row of kind
`call` and a conversation with `direction` `outbound`, stored together and
dialed once, after they commit. The conversation is locked before the job.
When the call ends, its event and a `call` delivery to the job commit together.
A shared plan can belong to an agent (`job_plans.agent_id`, at most one that is
not archived). Its agent turns receive the agent's live instructions, live
conversations open with the person's assignment and report back to it, and
archiving the agent archives the plan. A paused agent, whatever paused it,
holds its plan's work in the engine; the plan keeps its own status
([Agents](docs/specs/automation-agents.md) §9).
See [Voice agents](docs/specs/voice-agents.md) and
[Outbound calls](docs/specs/voice-agents-outbound.md).

#### WhatsApp chats

`whatsapp_number_chats` and `whatsapp_number_messages` keep a copy of every
message on a workspace's WhatsApp numbers: what people wrote and what
automations sent ([spec](docs/specs/whatsapp-page-v0.md)). A chat is one
workspace number and one contact. The copies are apart from
`customer_messages`, the queue automations answer from, and saving one never
stops or repeats an automation's message. Attachments keep only a reference,
and past 300 messages an hour from one sender the rest are only counted.

`whatsapp_page` holds the switch an Admin turns on. Then every member, and
their agents, can read the chats; while it is off, messages are still saved
and nobody can read them. Reading is all it offers. The records a chat belongs
to are matched by phone number on each read and never stored. The chats are not
events, so search, timelines and context packs leave them out.

An agent's assignment owns a chat while it lives
([spec](docs/specs/agents-rebuild-step-3.md) §5): its row in `job_threads` has
the provider `whatsapp`, the number and the person's phone, and one live
assignment at most. Agents answer from these messages, so whatever saves,
routes or sends one locks the chat, then the address, then the job. Once a chat
has been quiet, what an agent's number received or sent becomes one event on the
person's timeline.

A phone call of an agent is a `customer_conversations` row with a lease of its
own: a `job_runs` row of kind `call`, beside the runs of the model
([spec](docs/specs/agents-rebuild-step-3.md) §6). While that lease is held no
run starts, and what arrives stays unread. What the voice does in the call is
saved as decisions and actions of the call's lease. `agents/call-end.ts` closes
a call in one transaction: the lease, the timeline event and one `call` event
for the assignment. Whatever touches a call locks its row before the
assignment's.

#### Events

An object type has a class. `entity` is the default: people, companies,
deals, anything with a lifecycle. `event` is something that happened at a
point in time and is logged from a source: a conversation (a meeting, call,
email thread or chat), or a type the workspace adds, such as a payment or a
site visit.
Events are records: they have fields, assertions, relation fields, views and
search like any other record, plus the built-in columns `occurredAt`,
`channel` and `externalId` from `event_records`, which `query_records` can
filter and sort by and a calendar view can use as its date.

**Object or event.** Something with a state that people change is an object:
a task, a deal, a ticket. Something that happened, reported by a source and
cited as evidence, is an event: a call, a payment, a form submission. A
change to an object is its history (assertions and the timeline), never an
event, and a person's remark about a record is a comment (below), never an
event. The `schema_design` guide gives agents this test with examples.

A workspace can define event types for the data it tracks. Starter includes
`conversation` with a selectable `medium` and a `transcript` files field
([docs/files.md](docs/files.md)). Both fields belong to that template.
Every event has a `channel` that identifies the source system or account,
such as Gmail, Zoom or Tamloot. The channel is part of the event's identity
and must distinguish sources whose IDs could overlap. Creating an
object with `class: "event"` gives it two core fields, with roles `title` and
`summary`: searchable text, protected (1.1), and `title` is the label
field. The rest of an event type's fields are ordinary fields. The names
`type`, `occurredAt`, `channel`, `externalId`, `participants`, `about`,
`event` and `via` are reserved on event types.

Only logging creates events. `log_event` (`POST /v1/events`) takes `type`,
`occurredAt`, `channel`, `externalId`, `title`, `summary`, `fields` (the
type's other fields, by name), `participants` and `about`, and writes the
record, its `event_records` row, its initial field values and its links in
one transaction. `upsert_record` and record creation refuse event types
(`422 use_log_event`), but can correct an existing event's fields: later
edits are ordinary assertions with no source and the write time as
`observed_at`, ranked as usual. Events cannot be merged or suggested as
duplicates: each is something that happened, logged from its own source.

The values logging writes are the event's initial values: their assertions
are marked `is_initial`, cite the event itself as their source, and have
the event's `occurred_at` as `observed_at`. No other copy of the payload is
kept.

Logging again with the same `(workspace_id, channel, external_id)` returns
the existing event when its type, `occurred_at` instant and initial values
are the same. A retry is compared with the initial assertions, not the
current values, so later edits never break it. Relation values are compared
after resolving merged record IDs to their survivors on both sides. A field
added since logging counts as absent from the original, so a retry that
supplies it conflicts; one that names a field deleted since logging fails
validation, like any write. Participants and `about` records the event does
not have yet are added, after the existing ones, and the response lists them
in `added`; nothing is removed this way, so retries, and syncs that log the
original list again, are no-ops unless a previously unmatched participant can
now resolve. Stored `no_match` and `phone_only` rows matching an input by key
are re-resolved in place, preserving link ID and position. A supplied record ID
is followed through merges; an email alone uses a fresh unique-claim lookup.
Successful resolutions are included in `added.participants.matched` alongside
new links. `deleted_record` rows stay for people review;
rows stored as `ambiguous` require an explicit record ID among their current
candidates. For stored `no_match` or `phone_only` rows, an explicit record ID
remains authoritative even if email claims have changed; a retry that still
cannot resolve leaves the row unchanged.
This also applies to `POST /v1/events/:id/links`. A participant is the same
one when its role and handle match, or its role and record (after merges)
when it has no handle. Adding a participant changes no field value or fact, only which
records list the event. A different payload returns `event_conflict`; it is
never silently ignored. Logging the identity of a deleted event returns
`event_retracted` while the deleted event exists; restoring a source is not in
v1. Logging takes a transaction-scoped advisory lock on the identity, so
concurrent logs of one source create one event. `channel` must distinguish
source accounts when their external IDs can overlap. Without `external_id`,
callers do not get deduplication. An edited source needs a new
`external_id`; creating it does not retract the old source's claims; a
person deletes the old event (`DELETE /v1/events/:id`).

Participants are who took part, and `about` lists the records an event
concerns: the company, project or tasks of a meeting with Dana about the Acme
pilot. Both name entities only. A new `about` link to an event, or to the
event itself, is a 422 `invalid_link`; an event as a participant is a 422
`invalid_participants`; a participant's handle matches entities only. An
event is something that happened among entities, and what it means for
another event belongs in a comment or a field. Links to events from before
this rule still read and can be removed, the workspace upgrade logs how many
each workspace has, and retrying a call that names one already linked is a
no-op. The agent names `about` records explicitly. Retainer does not infer
them, for example from a participant's company, since that would move old
meetings when a person changes jobs. A record is linked once per event:
`about` skips a record already linked, a record added as a participant
replaces its `about` link, and a merge drops the `about` link that would
repeat another. Adding links locks every record involved `FOR KEY SHARE`,
as relation writes do (4.2), so a concurrent merge either commits first and
the link goes to the survivor, or waits and then moves the new link with
the rest.

A relation field on an event type, such as a call's `deal` or a payment's
`invoice`, also attaches the event to the record it points at. It follows
the current value: unlike `about`, a corrected relation moves the event.
Agents are told to prefer `about` for what an event concerns and to keep
relation fields for structure the type owns.

An event is attached directly to a record in three ways, and every list of
a record's events says which, as `via`: `{ kind: 'participant' }`,
`{ kind: 'about' }` or `{ kind: 'field', field }`. An event attached in
several ways appears once, with that precedence. `query_records` on an event
type takes `linked: { record, link? }` for these events, and
`GET /v1/records/:id/events` and context packs (6.2) list them across types,
newest first.

`query_records` with the reserved object name `event` (and
`POST /v1/events/query`) queries events of every visible event type at
once, newest first by default. It filters and sorts on what every event
type shares: `occurredAt`, `channel`,
`externalId`, `id`, `createdAt` and `updatedAt`, and filters on `type`
(event type API names, with `eq`, `neq` and `in`), with `search` over the records'
searchable text (the core title and summary, and any searchable fields of
the type) and `linked` as above. Rollups are not included; they stay with
`GET /v1/records/:id/events` and the timeline. A type's own fields, such as
`medium`, are returned but not filterable there, since they differ by
type: filter them with `query_records` on that type. Each item carries
`type` beside the presented record and its `event` details, and pages and
cursors work as for one object. With `include: ["relationReferences"]`,
the references cover relation values, participants, candidates and
`about` records.

#### An event's full text

Some events carry more text than a summary holds: an email's body, a
meeting's transcript. It is stored in `event_bodies`, one immutable row per
event, apart from `records.data`, so a long text never truncates the
summary or enters field history. A Gmail message stores its body, and a
source import may send `content` with its event (Granola sends the
transcript as text, beside the transcript file). Events that share a
`thread_id` read as one conversation, oldest first: every message of a
Gmail thread is its own citable event, and activity, search and queries
show the thread through its newest one. A LinkedIn conversation synced from
Companion is a thread of delta events, each holding the rows one capture
added; its order is each delta's thread position, not its time, so older
messages loaded later read first without becoming the newest
([companion-linkedin-sync.md](docs/specs/companion-linkedin-sync.md)).

`get_event_content` and `GET /v1/events/:id/content` return the text, five
parts per page; any event of a thread returns the whole thread. An event
with a body has `content: true` in its `event` details. Search matches the
body too (5.1). Deleting an event hides its body; the text stays stored
until the workspace is deleted.

#### Rollups

An owning relation field of an entity can set `rollUpEvents`. Then the
events attached directly to a record (any of the three ways) also appear in
the history of the records it points at through that field, with
`via: { kind: 'rollup', field, record }` naming the field and the record
they came from: a company sees the calls about its deals. It works for
single-record, `many_to_many` and polymorphic fields and needs no inverse.

- It is read-time: nothing is copied, so `update_field` turns it on or off
  at any time, as an additive change (no review), and a changed relation
  regroups the events at once. `via` describes the current grouping, never
  who took part back then; explicit participants and `about` are unaffected.
- One hop. What a record has only by rollup does not roll up again, and
  direction is always source to target. An event's own relation field
  attaches it (above) and does not use up the hop: a payment attached to an
  invoice through `payment.invoice` rolls up once through `invoice.company`,
  never onward through the company's `parent`.
- Events only: facts and field values stay on their record.
- An event appears once. A direct attachment wins over a rollup, and among
  several rollup paths the one with the smallest field ID, then source
  record ID, so the same `via` comes back on every read. Pages, counts and
  context budgets see each event once.
- It cannot be set on an inverse field, nor on an event type's fields.

A company with thousands of deals is a wide fan-out, so the query never
gathers it: it reads the incoming edges through `record_links_target_idx`
(workspace, target, field, covering the source), takes each live source's
own newest page of directly attached events (through `event_links
(workspace, record_id, link)`, the event types' relation edges and
`event_records (record_id, occurred_at)`), and merges those, deduplicated,
into one keyset page on (`occurred_at`, ID). An event's position among one
source's events is never later than its position overall, so that covers
the page and every path to its events. Context packs and
`GET /v1/records/:id/events` share it, and an integration test checks its
plan on a seeded fan-out.

The engine cannot prove a relation is stable, so the setting says nothing
about permanence. Template defaults leave it off on affiliations, ownership
and contact assignments (`person.company`, `deal.company`,
`deal.pointOfContact`, `property.owner`, `project.company`,
`project.primaryContact`, `proposal.company`, `job.company`, the task
relations), where reassigning should not regroup old events. They turn it
on only where a record belongs to its target and a change is a correction:
`appointment.patient`, `viewing.property`, `viewing.person`,
`application.person`, `application.job` and `proposal.project`.

`POST /v1/events/:id/links` adds participants and `about` records to a
logged event by ID, with the same matching. Removing one
(`DELETE /v1/events/:id/participants/:participantId` or
`/about/:recordId`) is a person's decision, like other changes that hide
data: an agent's key gets 403.

#### Facts without a source

A fact cites zero or more events (rule 2.1). When `remember` gets no
`source`, the fact cites nothing: like a field write without a source, it
rests on its actor (`writtenBy`) and is valid from the write time. Its
`sources` list is empty. Deleting an event never hides such a fact, since
it depends on none. Events a workspace logs as a `note` type are ordinary
events.

#### Workspace and personal memory

Two hidden, protected types with fixed universal IDs hold what is not
about a CRM record ([personal memory spec](docs/specs/user-and-workspace-memory.md)).
Both are entities with no fields; their records hold facts only.

- The **workspace profile** (`workspace`): one per workspace, seeded at
  creation and on upgrade. How the business works; everyone sees it.
- The **member profile** (`me`): one per member per workspace, created by
  the first write to `me`, with `records.private_to_user` set to that
  person. What agents learn about the person they work for.

Agents name them by alias in `remember`, `get_context`, `get_timeline` and
`GET /v1/records/:id/facts`; every other record route answers `422
profile_not_supported`. A profile's label is computed (the workspace's
name, or the person's), and its search text is empty: its facts are
searched like any other fact.

`private_to_user` is on `records`, `facts`, `fact_sources`,
`field_assertions`, `event_records`, `event_links` and `idempotency_keys`.
Child rows copy it from their parent through triggers, and a write under a
parent the writer cannot see fails. It never changes once set.

`facts.replaced_at` marks a fact `remember` replaced with `supersedes`
(rule 2.6): it leaves current memory for good, keeps its history, and is
never revived.

#### Comments

A comment is plain text a person writes on any record, entity or event, to
the people working with it: "is this the right email?", "don't contact him
before January". It lives in its own `comments` table (`record_id`, `body`
up to 10,000 characters, `author`, `created_at`, `updated_at`, `edited_at`,
`deleted_at`, `deleted_by`), with row-level security like every workspace
table. It is not an event and not an assertion, so:

- **Never evidence.** Nothing can cite one. The record page can display a
  comment as team discussion in its mixed activity feed. The workspace
  Activity feed, events query, evidence timeline, context packs and fact
  sources exclude comments. A fact in a comment becomes memory only when
  something writes it through
  `upsert_record`, `log_event` or `remember`, and the guides tell agents so.
- **Only people write.** The actor must be `user`, whatever the key's scopes;
  anyone else gets 403 with a message naming what to use instead. Agents and
  integrations read them, with `get_record` (the newest 20 and a total) and
  `list_comments`.
- **Who changes what.** The author edits (a `write` key is still needed, and
  `edited_at` says so). The author, or a `user` with `admin`, deletes.
  Deleting is soft and records `deleted_by`, like other deletes (2.1).
- **Following the record.** A merge moves the loser's comments to the
  survivor, under the same `FOR KEY SHARE` locks as links (4.2), so a comment
  racing a merge lands on the survivor. They go with a deleted record.
- **Retries.** `Idempotency-Key` is honored on add, edit and delete, and is
  bound to the actor as well as the body.

#### Moving events between types

`POST /v1/events/move` and the `move_events` tool change the type of logged
events: one or more named events of a type, or every live event of it, for
example the `meeting` and `call` types a workspace used before `conversation`
existed. Deleting and re-logging is no substitute: deletion retracts what
cites the events and keeps their identities refused, so a source could
never again be deduplicated against them.

What stays: the record ID, the `event_records` row (`occurred_at`, `channel`,
`external_id`), participants and `about` links, every assertion and fact
citing the event, and so its place in timelines and context packs. What
changes is `records.object_type_id` and the fields the event's own
assertions belong to:

- **Mapping.** Core `title` and `summary` map to the target's by role. Other
  active fields map to the target field of the same name, or to the one the
  caller names (`fields`). A field maps only to one of the same type (and, for
  a relation, the same multiplicity), and two source fields never map to one.
  Assertions are moved, never data: every assertion of a mapped field, of any
  status, is re-pointed at the target field with its actor, source,
  `observed_at` and `is_initial` unchanged. `records.data`, `record_links`,
  `record_identifiers`, label and search are then rebuilt from them (rule
  2.4), so ranking is exactly what it was.
- **Values that would be lost.** If a source field with any assertions on
  the moved events has no target field, or its active, superseded or pending
  values do not fit the target field (an option it lacks, a relation to a
  record it cannot point at, a value past its limits), the move is refused
  with the list (`unmapped_fields`). The caller maps the field, or names it
  in `drop`, which deletes its assertions on those events. Nothing is dropped
  unless named. This was chosen over dropping by default because a value
  that vanishes on a move cannot be recovered. Assertions of fields the
  source type had already deleted stay as that field's history; they never
  counted for the source type and never count for the target.
- **Defaults.** `defaults` gives target fields the moved events have no value
  for, such as `medium: "meeting"`. They are written as the event's initial
  values, citing the event, observed at `occurred_at`, by the caller. The
  old type carried that information when the source was logged, so a
  re-log of the source as the new type with that value matches the moved
  event (retries compare initial values, above).
- **Refusals.** Moving between an event type and itself, an entity, or a
  hidden type (it resolves as not found); a required target
  field left empty on any event (`invalid_values`); a moved value of a
  unique field another record claims (`unique_conflict`, rather than the
  silent review rule 2.4 uses for retractions); and records whose active or
  superseded relation claims point at the events through an active field
  that cannot target the new type (`referenced_by_relations`), since a
  relation's targets never change (1.1) and a retraction restores a
  superseded claim without checking its target again. A deleted field is
  never recomputed, so its links do not block a move.

A move needs a `user` actor with the `admin` scope, the rule for destructive
schema changes (3): the request is the approval, and an
agent's key is not, whatever its scope. It is not a schema change, since no
object or field changes, so it is not stored as a proposal: approving a
stored "move every meeting" later would move events logged since, which the
approver never saw. Instead anyone with `schema:write` can run it as a dry
run, the same code in a transaction that is rolled back, and show a person
exactly what it would do; the person then runs it. Each move is logged in
`event_moves`.

A move takes the workspace schema lock exclusively (3), so no write runs
while it does: every write takes that lock in shared mode before reading
the record or field it writes, so none can write an assertion against a field
the events are leaving. The moved events are also locked `FOR UPDATE`, in ID
order. Moving every event of a type is one transaction: all of them move or
none do. Once a type has no live events, deleting it deletes nothing.

#### Calendars

The system-owned `calendarEntry` object represents scheduled meetings. It is
visible in the schema and available to record queries, search and record
triggers. The schema engine seeds it for new and existing workspaces. Writes
validate the resulting interval and maintain the `calendar_entries` projection
in the same transaction. Entry participants and about links use `event_links`.

Providers use workspace-scoped calendars, observations and copies. Core
reconciles copies by organizer, iCalendar UID and occurrence. Every member
event contributes an entry, including solo and private events and first
meetings with no CRM match. A shared unique email claim links an unresolved
managed participant in the same transaction. Busy-only sources retain
intervals and sync ordering metadata. Availability
is complete only when every requested schedule has fresh coverage of the range.
Each member's availability includes blocking record intervals in the workspace
time zone and synced busy intervals. The calendar core derives these at read time;
voice bookings hold a workspace/member transaction lock through check and write.
The [Calendars design](docs/specs/calendars.md) describes provider reconciliation
and the REST and MCP contracts.

#### Recordings

A recorded meeting becomes an ordinary event
([recording spec](docs/specs/recording.md) §4, §7). A client uploads the
audio as numbered parts straight to file storage (`recording_parts`), seals
the list, and the storage worker joins them into one object by
concatenation. It measures duration from the audio bytes when the format
yields a valid length and stores that result for display and transcription
quota accounting. `recordings` is the row and its own queue entry: its status
(`open`, `sealed`, `joined`, `failed`, `done`, `discarded`) says which job
is due, a lease and a fence keep two workers off it, and every move is a
guarded update that §4.1 of the spec allows. `transcription_attempts`
records every request to the speech provider before it is sent (recording spec §6.2).
`recording_settings` holds a workspace's switch, the event type recordings
become and how long audio is kept.

Once the audio is stored and the transcript is ready (or transcription is
off or failed), a job logs the event once, through `logEvent` with channel
`recording` and the recording's ID, under the owner's actor, and stores
the transcript as its full text, one line per turn. The event's details
carry `recording` (its length, transcript state and whether audio is
kept). The turns stay on the row; the speaker map labels them, and the
provider's guessed names are stored and never read.

[Recording notes](docs/specs/recording-notes.md) are a separate worker step.
The recording retains the original member's ID through ownership changes
and the initial fallback title assertion ID. The notes status, due time and
fenced lease govern retries. The worker persists an accepted model answer
and then applies it in a transaction. The event can already be read while
the notes are pending.

### 1.4 Views and dashboards

A view is a saved way of looking at one object's records: a table (optionally
grouped), a board grouped by a select or single relation, or a calendar on
a date field. The chat agent drafts and checks a view, and the person saves it.
See [Views](docs/specs/views.md) and [Building in the chat](docs/specs/chat-builds.md). Views are display
settings, not CRM data. They have no provenance, are not assertions and do
not go through the schema engine; changing one never changes a record.

| Table   | Holds                                                                                                                                         |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `views` | Object, name, description, `kind` (`table`, `board`, `calendar`), `visibility` (`workspace`, `private`), `position` in the object's list, `config`, actors |

`config` is JSON validated on every write:

| Key              | Holds                                                                           |
| ---------------- | ------------------------------------------------------------------------------- |
| `filter`         | A query filter (5), as `POST /v1/objects/:object/query` takes it                |
| `sort`           | Up to three sort keys                                                           |
| `columns`        | Visible fields in order, their widths and each column's footer calculation      |
| `groupBy`        | Board or table: a filterable select, single relation or single member. Tables also take filterable dates and built-in timestamps. |
| `granularity`    | Date grouping period: day, week, month (default), quarter or year |
| `groupOrder`     | Default, ascending or descending group order |
| `hideEmptyGroups` | Omit select options or members with no matching records. On by default for a member field |
| `search`        | Saved full-text keywords within the object |
| `hiddenGroups`   | Option values, related record IDs, period starts, or `null` for the hidden empty group        |
| `groupAggregate` | One calculation shown in every group's header, e.g. the sum of `amount` |
| `dateField`      | Calendar: the `date` or `date_time` field records are placed by                 |

Rules:

1. **Fields by key.** Stored config names fields by `fields.key`, like
   `records.data`, so renaming a field never breaks a view. The API reads
   and writes field names and translates both ways.
2. **Repaired by the schema change.** Board columns are the group field's
   options as they are when the view is read, so adding or relabelling an
   option needs no change to any view. A schema change that removes a
   field, stops a field being filterable, or removes an option rewrites the
   object's views in the same transaction: the field leaves columns and
   sort, a filter condition that no longer compiles goes, a removed option
   leaves `in` lists (a condition naming nothing else goes), hidden columns
   lose removed options, and a `groupBy` or `dateField` that no longer fits
   is cleared. The view stays, so a board or calendar left without its field
   asks for a new one. Every record has a board column, because the engine
   refuses to remove an option records hold or make a field required while
   records lack it. Reads apply the same repair as a safety net, listing
   anything they drop in the view's `issues`. Repair notices persist until a
   person saves the view again. Deleted relation targets leave the hidden group list.
3. **Validated like queries.** `filter` and `sort` must compile against the
   current schema, as a query would. Grouping follows the aggregate read, with
   dates limited to tables. `dateField` takes a filterable date, date-time or
   an event’s `occurredAt`. The check route validates a draft and previews
   live counts with the caller’s access.
4. **Visibility.** A `workspace` view is visible to every key in the
   workspace and editable by any key with `write`. A `private` view is
   visible and editable only by the actor that created it; to anyone else it
   does not exist (404). An agent acting for the creator can list, read, run,
   edit and delete their private views, and a private view it saves belongs to
   that person. Only the creator, or their agent, can change a view's visibility.
5. **Card order is not stored.** Cards in a board column and records on a
   calendar day follow the view's `sort`. Manual ordering would need a
   position that is not a fact about the record, so it is not a field value
   and is not in v1.
6. **Moving a card is a record write.** Dropping a card on another column
   (or a calendar day) is a normal `PATCH /v1/records/:id` of the group (or
   date) field by the person who moved it. A relation board sets the target
   record ID, a member board the member. Overflow columns and former members cannot accept drops. It follows every write rule (2),
   so it can come back `pending_review` or `superseded` rather than applied.

Deleting a view removes its row; there is nothing to retract. Deleting an
object deletes its views with it.

**Undo.** Creating, editing or deleting a view or dashboard keeps its previous
row in `saved_item_undos`, one per item, for 30 days. `POST /v1/undo/:id` puts
it back: a deleted one returns under its old ID, an edit goes back one version
and a new one is removed. It refuses when `updated_at` moved since. The `undo`
folder routes that call to the feature that made the change
([spec](docs/specs/agent-trust.md) §6).

**Dashboards** are display settings that can query several objects. The
`dashboards` table holds an OpenUI Lang program, name, visibility, position,
creator and updater, timestamps, and an optional source chat. Query arguments
store object IDs and field keys, then resolve to current API names on read.
Workspace dashboards follow view visibility. The API only returns the source
chat to its owner, and deleting a chat clears the link. A dashboard opens by
running its reads with the viewer's credential in the browser. See the
[dashboards spec](docs/specs/dashboards.md).

---

## 2. Write rules

1. **Nothing is written without an actor and, for derived data, a source.**
   A field write may cite an event as its source (`source` on
   `upsert_record`); without one, the actor is the source. A fact cites
   zero or more events the same way: the agent passes `source` to
   `remember`, or the fact rests on its actor (1.3). A fact is current
   while it is not retracted, superseded, replaced or ended, and is
   supported: it cites no event, or at least one of its cited events is
   live. A source must be a live event record of a visible type in
   the same workspace: an entity is refused (`invalid_source`), a deleted
   event too (`source_retracted`), and so is a source revision a later import
   replaced (`source_superseded`; extensions spec §10).
2. **Precedence decides a field's value**:
   `user` > `integration` > `agent` > `system`. Within the same precedence,
   the assertion with the latest
   `observed_at` wins (the source event's `occurred_at`, or the write
   time for direct writes), then server-assigned `created_at`, then assertion
   ID as a deterministic tie-breaker. This prevents an old email from
   overwriting a newer claim at the same precedence. Higher-precedence claims
   remain authoritative until explicitly changed. Clearing a nullable field
   is an assertion with a `null` value; missing keys mean no change. Composite
   fields are replaced as a whole in v1, including their additional values.
   `observed_at` is set by the server: the cited event's `occurred_at`,
   or the write time when no event is cited. Callers cannot set it
   directly.
   **Member fields have no precedence.** Every actor ranks the same, so the
   latest assertion wins: an assignment is a decision about who does the work,
   not a fact learned from a source.
3. **Agents never silently overwrite people, and are never silently
   ignored.** If the winning assertion is a `user` or `integration` one and
   an agent asserts a different value with a newer `observed_at`, the agent's
   value is stored as `pending_review` and does not change `records.data`.
   (Otherwise "Dana moved to Globex" from last week's email would lose to a
   months-old CRM sync and vanish into `superseded`.) An older or equal agent
   value is simply `superseded`. An agent assertion below the workspace's
   confidence threshold is also `pending_review`. Accepting a pending
   assertion re-asserts it with the reviewing user as actor and retaining its source provenance
   and `observed_at`, so a value a person set after the source still stands. Acceptance
   requires a `user` actor with write permission, or an agent that person
   trusts to decide for them (7.3), not an agent choosing a reviewer identity.
   An assertion on a member field never waits for review, whatever its
   confidence.
4. **The value is always recomputable.** For each field, the winner among
   `active` and `superseded` assertions is `active`, the rest `superseded`;
   `records.data[key]` is the winner's value (relation winners instead produce
   `record_links`). With no eligible assertion the key/edge is absent.
   `pending_review` and `rejected` assertions never count. Source retraction
   makes its derived assertions ineligible and recomputes affected fields;
   it cannot let an older `superseded` claim from that source win again.
   Retraction sets every `active`, `superseded` or `pending_review`
   assertion citing the source to `retracted`, which never counts again,
   and recomputes the fields where one of them was winning. If the value
   that would win again is now claimed by another record (1.2), it becomes
   `pending_review` (reason `unique_conflict`) and the next one wins, so a
   retraction always takes effect.
5. **Writes to one record are serialized.** A write locks the record row
   (`SELECT … FOR NO KEY UPDATE`; merges, deletes and retraction take
   `FOR UPDATE`), inserts its assertions, recomputes only the
   touched keys, and updates `data`, `record_links` and `record_identifiers`
   in the same short transaction. Nothing does read-modify-write on `data`
   outside that lock, so two agents writing the same record never lose each
   other's values. Multi-record writes lock records in sorted
   ID order. An optional expected `updated_at` precondition rejects stale
   direct edits; serialization alone does not detect a stale agent's intent.
   Records expose `updatedAt` at the database's microsecond precision and the
   precondition compares it exactly, so two writes in one millisecond cannot
   both pass it.
6. **Facts are never deleted by the system, only superseded.** Two times are
   kept apart: `valid_from` / `valid_to` say when a fact was true in the
   world; `created_at` says when it was recorded. `valid_from` is the cited
   event's `occurred_at`, or the write time for a fact that cites no
   event; v1 takes no separate effective date. Supersession
   records a correction and preserves provenance. An agent supersedes a fact
   itself with `remember`'s `supersedes`: on the same record the new fact
   corrects it, elsewhere it moves it (and copies its live event
   citations; a fact that cites nothing moves citing nothing). The
   replaced fact gets `superseded_by` and `replaced_at`. Facts move between
   records the caller can see; a private fact never moves to a shared place,
   and a fact never moves between two people. A person can retract a
   fact (soft delete, 2.1). Exact historical
   belief snapshots are deferred: the schema has no supersession-event
   timestamp or append-only history of validity edits.
7. **An installation-owned field is written only by its installation.** A
   binding may mark an owned field `installationOwned` (extensions spec 6)
   for values the app controls, such as
   an order's ID or status. Any other writer, a person included, gets `403
   installation_owned`, so precedence never lets a person's value outrank
   the app's. A record whose object has an owned unique field is the app's
   copy of its own data: only the app deletes it, and nobody merges it.
   Writes check the approved binding
   plan. An approved re-plan or uninstall can release a field. Provider
   retractions use the same deletion check and leave the source item and
   event intact if the check refuses the write. Schema reads mark the fields
   `readOnly` for everyone but the owning installation.

### 2.1 Deletion

Soft delete (`deleted_at`) is the default for records, events included,
and facts. Reads exclude deleted parents as well as deleted rows: a
record's facts are hidden with it, and links to a deleted record drop out
of an event's participants and `about`. Deleting an event
(`DELETE /v1/events/:id`, or `DELETE /v1/records/:id` on one) also retracts
the claims that cite it and recomputes field winners, and returns how far
that reached; the event's own initial values are not retracted. Facts with
other live sources may remain; a fact whose cited events are all deleted
is hidden on read. A fact that never cited an event is not affected.
Deleting an event type deletes its records through the same lifecycle, in
the same transaction.
A write citing an event (including accepting a pending claim from it)
locks it `FOR KEY SHARE` before locking any record, and deletion locks it
`FOR UPDATE` before locking the affected records, so a claim either commits before the deletion (and is retracted
with the rest) or sees the source deleted and fails.
Restoring a source is not in v1; when added, it must revalidate its derived
claims before exposing them.
Deleting an event that a recording became erases the recording's audio in
the same transaction (a trigger on `records.deleted_at`, so every path,
including an event type's deletion, is covered); the transcript is hidden
like any event body. Discarding a recording, erasing its audio, the
workspace's Keep audio setting and the workspace's deletion queue its
objects for erasure through `file_deletions`. Speech-provider deletion is a
separate obligation. Before purging a workspace, Retainer preserves the
references for outstanding provider cleanup in `transcript_deletions`, which
the transcription worker can drain after the workspace rows are gone
([recording spec](docs/specs/recording.md) §11).

Deleting never hard-deletes in v1. A deleted record keeps its rows: it is
hidden, and keeps its uniqueness claims (1.2). An event's identity is
refused with `event_retracted` while the deleted event exists (1.3). A
source item deleted upstream is kept or retracted by the installation's
`onSourceDelete` setting. Removing everything a workspace holds means
deleting the workspace (below). There is no hard delete for privacy
requests: one is handled by the operator in the database until the feature
returns (section 10).

Deleting removes a record, not an actor. The name stored with each write
(`{ type, id, name }`) stays after the person who made it leaves the
workspace: the history is the workspace's audit trail (accounts spec 9.5).

Workspace deletion cascades through `workspace_id` and removes everything.
In accounts mode deleting a workspace first only sets `deletion_scheduled_at`:
every lookup (keys, sessions, OAuth tokens, the consolidator) then treats it
as gone, an operator can restore it, and 7 days later a scheduled run of the
control function deletes it for good, one workspace per statement, holding
the deploy lock like a consolidator pass.

---

## 3. Schema engine

One entry point for every schema change, whoever makes it (seed, upgrade,
person or agent). Same pattern as Twenty's migration engine:

1. **Load** the workspace's current schema, holding the workspace's
   exclusive schema lock (below) so schema changes in one workspace run one
   at a time.
2. **Apply** the requested operations in memory to get the desired schema.
3. **Validate**: name collisions, reserved names, relation targets, option
   values, type rules, and the native contact and conversation destinations.
   Extensions that contribute business schema need a workspace design first.
4. **Diff** current against desired into a list of operations.
5. **Classify** each operation:
   - Additive: create object, create an optional non-unique field, add or
     relabel a select option, change a label, description, label field, summary fields or calendar mapping,
     mark a field filterable/searchable, turn `rollUpEvents` on or off,
     change a text field's display format, protect an object or field (1.1).
   - Destructive: everything else: rename, remove option, delete field or
     object, add a required or unique field, change a field's required or
     unique flag either way, unmark filterable/searchable, replace an existing
     contact or conversation binding.
   - Not supported in the first release: changing a field's type. Create a
     new field and deprecate the old one instead.
6. **Apply or propose** (any change needs the `schema:write` scope):
   - All additive: apply in one transaction (metadata rows and
     `schema_version + 1`). No per-field index jobs in v1.
   - Destructive, requested by a `user` actor with `admin` scope: apply
     directly; the request is the approval.
   - Destructive, requested by anyone else (including an agent holding an
     `admin` key; scope alone is not human approval): store as `proposed`
     in `schema_changes` for such a user to approve or reject. Seed/upgrade
     operations use an explicit trusted administrative path and cannot
     bypass this rule on an agent's behalf.
   - Approval resolves the submitted names against the newly planned schema.
     An incompatible plan or a changed reviewed binding or target identity
     fails with structured issues.
   - A change keeps its step 4 diff as `operations`, so clients read its
     net effect without replaying the request. A proposal's diff is planned
     again each time it is read, against the schema as it is then, so it
     shows what approving would do, which may be nothing; one that no
     longer applies keeps the diff it was proposed with. The engine stores
     the diff with universal IDs; the API shows it by API name
     (`labelField`, and a new relation's `targetObject` and
     `inverseField`). Parts the change creates or renames carry the names
     it gives them; any other part it refers to carries its current name,
     so an old change still points at parts by the names they have now.
     Each step also carries the labels a client shows (`objectLabel`,
     `fieldLabel`, `fieldType`, a label field's `fromLabel` and `toLabel`,
     a new relation's `targetLabels`), found by universal ID the same way,
     as the change leaves them, so no client matches names against its own
     copy of the schema. A removed option's label is stored in the diff
     (`optionLabel`), since no schema has it afterwards. The schema
     description itself still carries no universal IDs.

Making a field unique or required first checks existing records; if any
violate it, the change fails with the offending record IDs. Adding a
required or unique field is subject to the same check and approval, not an
additive shortcut. Record writers take a shared transaction-level advisory
lock keyed on the workspace (`pg_advisory_xact_lock_shared`) before record
locks; schema changes take the exclusive form, so a write cannot race the
check or commit against stale schema. Moving events between types (1.3)
takes the exclusive form too. Advisory locks, not `FOR SHARE` on
the workspace row: every write share-locking one hot row creates MultiXact
churn, and schema changes also update that row (`schema_version`). Unique
claims are populated atomically when uniqueness is enabled.

In v1, deleting schema metadata means deprecating it and hiding it from new
writes, not cascading away assertions. Deleting an object also deprecates
relations whose only target it is; a relation that may also point at other
objects blocks the delete until it is replaced (1.1); protected objects and
fields (1.1) and an object's label field cannot be deleted. Removing an option
needs approval and fails while live records use it. A relation's target,
cardinality and `onDelete` are fixed once
created; there is no operation to change them.

The hidden types ship as code and are applied through the engine's trusted
path when a workspace is created.

**Upgrading existing workspaces.** After migrations, Retainer brings every
workspace up to the release's hidden definitions under the exclusive schema
lock. It matches their universal IDs, adds missing internal elements and
sets their protection. Existing values and definitions stay in place.
`workspaces.definitions_digest` tracks the last successful upgrade. Failed
or conflicted workspaces are reported and retried on the next run.
See [workspace upgrades](docs/specs/workspace-upgrade.md).

### 3.1 Templates

Visible schema comes from the workspace's own design, an approved extension
plan, or a template. The `starter` template defines Person, Company, Task and
Conversation, with its Medium, Notes and Transcript fields and both workspace bindings. `sales`, `services`,
`clinic`, `real_estate` and `recruiting` each extend Starter with
industry-specific objects and fields. `clinic` and `real_estate` leave out
Company and the fields that link to it, and `clinic` calls Person Patient.
Task's Assignee and the clinic Appointment's Practitioner are member fields;
in a workspace without members, Assignee is text and Practitioner is left out.

A template is a one-time copy into an empty workspace. A person or operator
can choose one when creating a workspace, when it applies in the creation
transaction through the trusted path. An agent's `apply_template` creates a
proposal. The engine rechecks emptiness under the exclusive schema lock at
approval and refuses with `409 workspace_not_empty` if the workspace has
visible schema.

Template objects and fields belong to the workspace. Future releases never
extend an existing workspace's visible schema. `workspaces.templates` keeps
the history of what was applied. In an existing workspace, agents can use
template definitions as examples for `propose_schema_change`.

---

## 4. Runtime

```
 AI agents ── MCP ───┐
 Apps / SDK ── REST ─┤──► API server ─────────────► Postgres
 Integrations ───────┘        │                     schema · records ·
                              │                     memory · job queue ·
                              ▼                     change feed
                          Workers ─────────────────────▲
                          ├─ consolidator (scheduled)
                          ├─ extension executor ──► sandbox (runner)
                          ├─ Jobs executor ───────► sandbox (runner)
                          ├─ change dispatch and retention
                          ├─ file storage maintenance
                          ├─ recording maintenance
                          └─ voice agent and WhatsApp maintenance

 Optional processes, each reaching data only through the API:
   agent   the workspace agent: web chat, WhatsApp, tasks and customer text
   voice   live customer calls, from a browser or Twilio
```

One server image, started with a role: `api` (REST, MCP and the web app),
`worker` (the background work below), `control` (accounts mode, 7.3:
`/account` only), `extensions` (the extension control API and secret broker
on their own), `files` (the worker's loops without the Jobs executor) or `all`.
A worker process runs the consolidator (4.2) on its timer; the extension
executor, a continuous loop that claims due extension jobs and runs them in
the sandbox (4.5); the Jobs executor (4.9); change dispatch
and retention, every second, which turns the change feed
([extensions spec](docs/specs/extensions.md) §9.4) into extension work and prunes it; file storage maintenance, every minute, when
file storage is configured ([docs/files.md](docs/files.md)); and recording
maintenance, every 5 seconds, which joins, transcribes, logs and erases
recordings ([recording spec](docs/specs/recording.md) §4.2). The consolidator's
timer also moves unfinished customer conversations along, and when the
workspace agent has a WhatsApp number, a loop every 2 seconds handles its
messages. A process with the `api` role alone runs those two itself when it
holds their settings.
Postgres is the only dependency, with the standard `pg_trgm`, `btree_gin`
and `unaccent` extensions for search (5.1); the job queue runs on Postgres
too. The core calls no language model. A model API key
(`RETAINER_MODEL_API_KEY`) is optional: it lets extensions and jobs call a
model through the model proxy (docs/specs/extensions-model-calls.md). A speech
key (`RETAINER_SPEECH_API_KEY`) is optional too: it lets the recording jobs
transcribe audio through the proxy's speech route
([recording spec](docs/specs/recording.md) §6).

The same code also runs as AWS Lambda functions
(`packages/server/src/lambda/`), which is how the hosted service runs; its
infrastructure lives outside this repo. `api` serves the Hono app behind API Gateway,
`consolidate` makes one consolidator pass per scheduled run, and `ops` runs
migrations and the operator CLI. What the container does on start
(migrations, the first-boot key, the search rebuild) the deploy does once
through `ops`, with the API stopped, so a cold start never migrates and no
key is printed to the logs. `executor` claims and
runs extension jobs (4.5) every minute, and at once when the API queues one, and
`jobs` does the same for Jobs (4.9) in its own claim window; `changes` runs
change dispatch and maintenance; `files` runs file storage maintenance; the
scheduled `recordings` function processes recording jobs and provider cleanup.
Recording maintenance logs failed and overdue work for hosted alarms.
`extensions` serves the extension control API and secret broker; `model` is the
model proxy, outside the database's VPC, the only way extension and job code
reaches Anthropic; and `maintenance` answers "Retainer is updating" during a
deploy, with no database. In accounts mode a `control` function serves
`/account` (7.3), and an hourly scheduled run of it removes workspaces whose
deletion is over 7 days old (2.1); in a container the `control` or `all` process
does that. `control` also sends the CLI's queued mail. With
`RETAINER_EDGE_SECRET` set, `api` and `control` expect CloudFront in front of
API Gateway: they refuse requests without that secret in
`x-retainer-edge-secret`, so none bypass the edge's per-client limits, and take
the caller's address from `CloudFront-Viewer-Address`.

`agent` runs the workspace agent and streams chat through its function URL.
Functions inside the database's VPC have no route out, so small functions
callable only through IAM make single provider requests for them:
`customer-egress` (Twilio and Turnstile), `kapso` and `agent-whatsapp`
(WhatsApp), and `recall-upload` (Recall). The event never chooses the host or
the account. The `apiReader` and `controlReader` handlers in `restricted`
serve compatible reads while a deploy blocks writes.

The optional `voice` container holds a WebSocket for customer calls. The
workspace `agent` runtime also runs customer text replies. Both claim a
conversation and receive the compiled session and a conversation-scoped
credential. The voice container has no database credential. Twilio's
signed webhook reaches the API for admission, then Media Streams connects
to the voice container through a signed WebSocket upgrade. The voice
container converts Twilio's audio for the same loop that serves browser
previews.

### 4.1 How memory gets written

For a voice agent, a verified ingress supplies the caller's number.
Retainer matches the version's phone fields and follows its declared entity
relations one hop. When a person contacts the agent, it follows them once more
from linked records of the matched record's own type, so a parent's number
reaches their child's appointments. A conversation keeps up to 50 scoped records and passes
only the configured fields and bounded recent context to the runtime. Action
routes resolve handles against that scope. A successful published create
action adds its new record and returns a handle for the rest of the
conversation, within the conversation's create and write limits. Browser
previews apply the tester's read access to existing records and simulate
creates with handles of their own. A browser session without a selected test
number starts with an empty record scope.

The agent reads the conversation with its own model and decides what is
worth keeping. Retainer only stores, validates and resolves. After a
meeting, call or email thread, an agent typically:

1. **Logs the event** with `log_event`: its type (`conversation`, with a
   `medium`, unless the workspace defines a type for that kind of event),
   channel, time, title, its own short summary, the type's other fields, the
   source's external ID, the
   participants as handles (emails, phones) and/or record IDs, and in
   `about` the records it concerns (1.3).
2. **Updates records** with `upsert_record`, citing the event as `source`
   so the values carry its date and provenance (rule 2.2).
3. **Stores facts** with `remember`, citing the same event and an optional
   quote.
4. **Creates tasks** someone committed to, as `task` records.

Participants are resolved synchronously when the event is logged:
handles are normalized (lowercased email, E.164 phone) and matched against
unique identifiers in `record_identifiers`. Matched participants are linked;
the response lists the unmatched ones so the agent can create those people
itself or leave them. After creating a person, the agent calls `link_event` with
the event's ID, the same handle and role and the new record ID to link that
participant. It works for any event, also an imported one without an external ID.
When a source sends a new version of an event, the import carries these links over;
a link to a replaced version is refused (`source_superseded`) with the current ID.
Recording notes can create a person for a guest identified by a unique email. Phones are not unique (numbers are shared and reassigned), so a participant known only
by phone stays unresolved unless the agent passes its record ID. Source
extensions are the exception: when a contact's emails match nobody, the importer
links the one live person holding their phone, with or without a country code
(`sources/people.ts`). A number held by several people links to none of them.

A record ID the agent passes, as a participant or in `about`, is used as
given, after following merges; an unknown or deleted one fails the call,
since the agent named it explicitly.
An email claimed by several live records (two unique email fields on
different objects) is not matched to any of them: it comes back `ambiguous`
with the candidates (1.2). `occurred_at` must carry a UTC offset and may not
be in the future (beyond a few minutes of clock skew): it decides precedence
(rule 2.2), so a time-zone slip would otherwise let a claim win for hours.

Each write is its own short transaction, and each follows the write rules,
so an agent that stops halfway leaves consistent data; it can resume, and
`external_id` and idempotency keys (6.2) make retries safe.

### 4.2 Consolidator (scheduled per workspace)

- Supersede exact duplicate facts (same record, same normalized text and
  validity interval) with a canonical fact, retaining the originals and all
  source links. Identical text at different effective times may describe
  separate events and is not an exact duplicate.
- Near-duplicates are never superseded in v1; they stay separate claims,
  each with its own wording, dates and citations.
- Contradictions remain separate, cited claims unless a user or an explicit
  correction in the source resolves them; model confidence alone cannot
  silently supersede a claim.
- Suggest merges of duplicate records (same person, two records), found
  through shared identifiers and similar names. Suggestions only; a `user`
  actor performs the merge (an agent's key scope is not human approval, as
  in 3). Suggestions are stored as rows (`merge_suggestions`: the two
  record IDs, reason, status) so `GET /v1/review` can list them.

Flagging stale field values is deferred: "stale" has no definition yet and
nothing reads the flag.

How this is built:

- **Scheduling.** The queue is Postgres. Every minute, a worker asks the
  `SECURITY DEFINER` function `retainer_workspaces_due(interval)` which
  workspaces last ran longer ago than `RETAINER_CONSOLIDATE_INTERVAL_MINUTES`
  (default 60). It runs each workspace in one transaction, under a
  per-workspace advisory try-lock, so several workers never run the same
  workspace twice. `consolidator_runs` holds the last start, the stats, and
  `compared_until`.
- **Exact duplicate facts.** Duplicates are current facts of the same live
  record with equal text after trimming, collapsing whitespace and
  lowercasing, and equal `valid_from` and `valid_to`. A fact that cites no
  event is the canonical fact if there is one, since it never loses its
  support; otherwise the oldest is. A canonical fact that cites events gains
  each duplicate's source links; one that cites none gains none. The
  duplicates keep theirs and get `superseded_by`. The facts are locked and
  the groups found again before writing, so a fact retracted meanwhile is skipped.
- **Merge suggestions.** Two live records of the same object are suggested
  when they share an email, phone or normalized full URL identity
  (`shared email`, `shared phone`, `shared domain`), or when their labels
  have a pg_trgm similarity of at least 0.6 and are at least three
  characters long (`similar names`), unless a single relation of theirs
  points at two different records: two patients' "X-rays" tasks, or two
  deals named "Annual renewal" at different companies, are different
  records. The reason never copies values. Only
  records updated since the last run's `compared_until` (its start minus
  five minutes) are probed, and each kind adds at most 500 new suggestions
  per run; pairs that already have a row don't count toward that. A run
  that reaches the cap keeps the previous `compared_until`, so the next
  run picks up the pairs it left. A pair keeps one row, so a dismissed or accepted pair is never
  suggested again. When a record is merged away or deleted, its other
  pending suggestions are closed as `dismissed` in the same transaction,
  so review only lists live pairs. The facts pass likewise compares only
  records that gained a fact or changed since `compared_until`.
  URL evidence is computed from current active link fields, separately from
  hostname-only lookup/search identifiers. It preserves paths, meaningful
  queries, fragments and non-default ports; HTTP/HTTPS, host casing and `www`
  are equivalent, and known tracking parameters are ignored. Bare homepages
  of known social/provider hosts contribute no URL evidence. No migration or
  backfill is needed. Existing pending suggestions and human decisions are
  left unchanged; this rule only governs new suggestions.
- **Dismissing.** `POST /v1/review/merges/:id/dismiss`, as a `user` or an
  agent they trust (7.3).
- **Merging.** `POST /v1/records/:id/merge` with `{ "recordId": "<B>",
  "values"?: {…} }`, as a `user` with the `write` scope; `values` overrides
  any field. It takes an `Idempotency-Key`. Merging the record in the path
  into itself is `422`. If B is already merged into A it is a no-op
  (`merged: false`); if A was merged into B it is `409 record_merged`. On
  success the pair's pending suggestion becomes `accepted`, and records
  previously merged into B now point at A, so every merge chain is one hop.
  Only the fields B had claims for are recomputed.
- **Locks.** Ordinary writes lock their record `FOR NO KEY UPDATE`, and a
  relation write locks its target `FOR KEY SHARE`, following merges. A
  merge locks A and B `FOR UPDATE`, which waits for both. So a link to B
  written during a merge either commits first and is rewritten, or waits
  and then points at A. A relation write locks source then target, while
  merges and cascading deletes lock targets first, so the two can deadlock;
  any write Postgres aborts for a deadlock is rolled back and run again
  (up to three times). A merge that loses a race to another merge is
  retried too.
- **Self-links.** No field disallows them in v1, so a relation from A to B
  becomes a link from A to A.

**Merging** record B into A moves B's assertions, facts, links, identifiers
and participant matches to A, recomputes A's values with the normal write
rules, and soft-deletes B with `merged_into_id = A`. Reads of B return A.
The merge is one transaction locking both same-workspace, same-object
records in sorted ID order. Rewrite inbound relation assertions as well as
edges, preserving their provenance; reject self-links where disallowed.
Resolve canonical IDs before merging, prevent cycles, and revalidate unique
claims before committing. Otherwise a later cache rebuild undoes the merge.
Because composite assertions replace whole values, merely moving B's
identifiers would lose them on recomputation. For `emails`, `phones` and
`links`, the merge writes a composite assertion as the merging user: combine
the two current winners, deduplicate, keep A's primary if present (otherwise
B's), and place the remaining values in `additional`. The request may
override these defaults. Exceeding a field's `maxValues` fails for explicit
resolution; nothing is silently truncated. Other composites (`money`,
`full_name`, `address`) have no `additional` array and follow normal
whole-value precedence unless the request explicitly overrides them.
Identifiers are rebuilt from the resulting winners. Only current winners
are combined, never the full assertion history.

Not in the first release: inferring facts from other facts
(`kind = inferred`). The schema keeps the `kind` column and premise links
so it can be added without a migration.

### 4.3 No language model in Retainer's core

Retainer's core (writes, conflict resolution, search, consolidation) stays
deterministic and calls no model. Extensions, jobs, recording
transcription and recording notes can call one through the model proxy.
The notes worker interprets a transcript and submits its answer through the
ordinary deterministic write rules. Self-hosted Retainer works without a
model key. The core never calls an embedding provider.

Extensions and jobs can use Retainer's model key through the proxy
(docs/specs/extensions-model-calls.md).
A job uses the model through a checked action, within a daily cap per
workspace (`RETAINER_JOB_MODEL_CALLS_PER_DAY`, 1,000 by default). Without a
key the proxy answers `503 model_unavailable`, and each extension works without
a model.

Transcription turns a recording's audio into text
([recording spec](docs/specs/recording.md) §6). It makes no judgment about
what was said and writes through the same event path as any source. The
`transcribe` job (`worker/transcription.ts`) calls the speech route on the
model proxy over HTTP with a speech token; the core folders never import it.
A Retainer without a speech key still records, stores and plays audio, and
logs the event without a transcript.

Voice agents call their models from the external voice and agent
runtimes. Core assembles instructions and tools from stored definitions and
data and enforces actions through the normal write rules.

### 4.5 Extension runtime availability

Catalog resolution is a shared foundation concern and keeps no state. Each worker
passes the `(registration, release digest)` pairs it can run now (catalog, server range,
`runtimeEnabled`, deployed executables) to job, schedule and change discovery, which
return only work pinned to one of them; other work stays queued for a worker that can
run it. Claim re-checks the pin. Catalog restoration recovers pending work without
changing generation, and one worker's catalog never blocks another. The API computes
`runtimeAvailability` on read from its own catalog. Provider connection health
remains separate. Hosted runtime resolution requires explicit operator `runtimeEnabled:
true`; disabling it pauses existing work as well as new activation.

Unavailable execution never advances a cursor or consumes an attempt. Retention, cleanup
deadlines and file cleanup are never filtered and still run. Workers drain peers after an
unexpected item failure before reporting the failure. First-party
manifests declare a supported runtime contract independently of the server version.
Legacy releases retain their range or exact list and may run through a reviewed digest
contract mapping or exact exception. Deployment preflight refuses unsupported installed
pins, including cleanup references (docs/specs/independent-releases.md).

Execution uses one operator-selected driver: `RETAINER_EXTENSION_DRIVER=launcher`
(the default) keeps Compose's fresh runner containers and egress proxy; `lambda`
invokes qualified immutable Lambda versions using the default AWS credential chain.
The AWS Lambda SDK loads lazily only for Lambda calls and is absent from the MIT
runner dependency graph. Job and verifier targets must match their separate,
non-overlapping configured ARN prefixes, never a manifest/request-selected driver.
Each process receives only its own role's prefix; ops receives both when it probes
both job and verifier targets. A driver requires its prefix at construction.
Hosted jobs run outside the VPC; verifiers have no network egress. The runner's
Lambda entry point fixes `job` or `verify` mode from function configuration and
reads code-owned `release.json` when the Compose release environment is absent.

The Lambda coordinator holds a session leader lock while claiming, refills up to
`RETAINER_EXECUTOR_CONCURRENCY` slots (8 by default, at most 32), and drains after
15 idle seconds or before its claim window expires. Drain stops claims, releases
the leader for the next invocation, then acknowledges existing runs while holding
the deploy pass lock shared. Shutdown `stop()` still aborts and releases runs.

### 4.6 Standalone installation credentials

Standalone extensions read their binding plan with their installation
credential. Their writes carry the binding revision and the stable object and
field IDs corresponding to the names in the request. The admitted transaction
checks both against the current plan and schema.

`extension_credentials` binds hash-stored key-mode keys (and installation OAuth
grant records) to a workspace, installation, approved scope subset and generation.
The external app actor is the installation, with no personal-memory principal.
Standalone keys use the REST resource; ordinary MCP OAuth consent stays separate.
Admission takes the shared installation lock inside each data/metadata transaction
and precedes idempotency or file authorization. Revoke and control transitions
take that lock exclusively, draining admitted writes. Re-enable cannot revive an
old credential. Uploaded-file ownership and change causation use the installation
identity. Hosted execution capabilities continue to require their leased binding.
Authentication exposes only minimal current key metadata through the reviewed
`retainer_lookup_extension_key` function. The client-liveness helper locks only a
registered OAuth client row and returns a boolean. Both privileged functions fix
`search_path` and are executable only by the runtime role.

In accounts mode a standalone manifest pins its reviewed `oauthClientId`.
The consent controller checks workspace-admin access and the active installation
generation, then lets Better Auth validate its signed query. A committed pending
credential/reference lets the library's separate pool record consent; the grant
remains unusable until a second admin/generation check activates it and revokes
the previous connection under the exclusive installation lock. Pending attempts
are bounded and abandoned ones are collected on later attempts.

`oauth_grant_references` preserves existing person references (`id = workspace_id`)
and gives installation grants a credential UUID. Workspace creation bootstraps
the person reference; the app role sees only workspace-scoped installation refs.
The control-only `retainer_oauth_reference` returns minimal signing metadata.
REST tokens name the installation, credential and immutable generation, and
require the exact `/v1` audience. The API checks client/subject and current
credential admission under RLS; it never assigns the approving person's memory
identity. Refresh cannot cross a generation change. Membership removal leaves
the workspace grant intact; hard user deletion can remove library refresh tokens.
An admin disconnects it in Extensions, deleting its library reference and tokens.
Person-bound MCP authorization and membership rules remain separate (7.3).

### 4.8 Hosted writer admission

The hosted deployer can opt in after a timed rollout has covered every writer.
Compose and older hosted deployers use unmanaged mode. Each hosted process
sets the immutable package build ID on all Postgres connections at startup.
The active deployment generation admits explicitly enrolled builds. Rolling
updates enroll compatible builds in the current generation. A stopped rollout
retires the old builds before reopening a new generation.

A Postgres statement trigger checks admission under a shared transaction lock
on the connection doing the write. This covers autocommit SQL, Better Auth
writes, security-definer functions that mutate rows, and scheduled workers.
The migration runner installs the triggers on new public tables in the same
transaction as their DDL and journal entries. Retainer writes use read
committed isolation. Deployment code proves the generation is closed under
an exclusive lock on the DDL transaction, rechecks the journal, and records
migration completion with its commit. The closed state remains durable if
the operator loses the response.

Hosted HTTP and scheduled handlers also register a lease before starting work.
A normal invocation lease ends at the Lambda hard deadline if the function
cannot release it. The deployer checks extension jobs and
detached effect leases separately. The model proxy registers through the
authenticated usage ingress before contacting its upstream. A detached
effect with a lost outcome remains a migration blocker until an operator
records evidence from its durable outcome or provider.

Admission is global in protocol 1. Compatible serving requires a separate
side-effect audit and a read-only transaction for each supported path.

### 4.9 Jobs

A [job](docs/specs/jobs.md) pins a checked plan version and the authority its
starter approved. Shared triggers need the named member's consent. A chat
can propose a plan while the Start card requires the member's session and a
signed approval bound to that session and the exact review. An agent its
person trusts makes these decisions in their place (7.3).

- **Delivery.** The record write captures matching transitions and their
  approved versions before committing. A later worker routes each occurrence
  separately. Gmail routes by account and provider thread before considering
  record listeners. Merge and deletion change the job in the CRM transaction.
- **Call follow-up.** The call logger saves the original resolved customer
  link and settles any originating job in the same transaction. The Jobs
  feed captures qualifying inbound calls under the plan's routing lock.
  It advances the cursor with the receipt and occurrence. Dispatch checks
  the enabled assignment, event and original customer again before
  starting or updating the contact's job. Publishing a voice, changing its
  phone assignment and enabling a follow-up share the Jobs configuration
  lock. Publication and line changes preserve the distinction between
  answering and follow-up.
  Shared-plan approval preserves the reviewed routing. A replacement stays
  staged until activation switches the active version and all proposed
  rules together. For an unchanged inbound rule, dispatch resolves the
  current version and locks its authority before consuming the occurrence.
  The feed position, trigger ID and original cutoff remain in place.
  A scoped retirement commits rule disablement, pending-start disposition
  and the member’s decision under that configuration lock. An archived
  plan may finish previously started jobs. Stop-on-retirement fences
  claims, settlements and fresh admissions immediately; the existing Jobs
  worker closes remaining jobs in bounded transactions. A provider outcome
  can still settle through its admitted dispatch receipt.
- **Execution.** Postgres stores the inbox, timer, run fence and action
  ledger. The worker claims a stable batch and starts a fresh sandbox. A
  settlement commits its ending, notes, timer and handled deliveries
  together. New deliveries stay pending for a later run.
- **Schedule once.** The signed review binds a one-off's start instant and
  IANA zone outside the plan input. The first lease must be inserted within
  the one-hour window, using the database clock under the job lock after
  validation. Inbox delivery can wake the queue at any time. A missed first
  lease expires the job without a final run. Later leases follow the usual
  fences, and Stop and the expiry sweep serialize with claims.
- **Effects.** Each effect checks the current lease, membership, grant and
  account. The ledger binds the logical intent to the operation and input
  before dispatch. Gmail's accepted message can settle the ledger after a
  job stops. An uncertain send needs provider evidence or a person's
  explicit approval before another attempt.
- **Deployment.** The sandbox launcher checks a plan in a container with
  networking disabled. Runs reach the API over an isolated network. The
  hosted product entry uses the same runner protocol and Postgres engine.

**Automation authoring.** A workspace member’s request stores the private
intent and references to the current Voice, Jobs draft or record Start
review. Step rows store idempotency keys, result receipts and credential-
derived actors. The coordinator takes the Jobs configuration lock before
changing the request or its linked drafts. The browser decides through
the existing domain review routes, which bind consent and activation to
the reviewed version. Status reads the domain rows to distinguish a decision
receipt from live operation. See [Automation authoring](docs/specs/automation-authoring.md).

### 4.10 Pages

A page is an HTML document a person or agent writes, publishes as immutable
versions, and shares through links that can collect answers
([spec](docs/specs/pages-agent-first.md), [interface](docs/specs/pages-interface.md)).
`pages` owns its six tables and every rule about them; REST and the public
host are thin callers. It reads records, and writes none: a submission is not
an event, and nothing in the CRM or the change feed reacts to one.

- **Two hosts.** Author HTML is served only from `RETAINER_PAGES_ORIGIN`, by an
  app that knows only the public Pages routes. The main app never serves it.
  Each document is sandboxed into an origin of its own.
- **Live links.** A link is a page and at most one record. It always shows the
  published version, with the record's listed fields read when it opens. A
  unique index keeps one open link for each pair, so sharing again returns the
  same address. A submission keeps the version its visitor saw and the values
  the page showed when it arrived.
- **The field list is the permission.** A version names one object and the
  fields a visitor may see. Nothing else about a record reaches the document.
- **Files belong to versions.** A page can carry images, fonts, CSS and scripts,
  served from its own address. `page_files` keeps each one stored while the
  draft or any version uses it. A server without file storage refuses them.
- **Nothing waits for a person.** Publishing and sharing are ordinary writes for
  any caller with write access. A job may share only the pages its plan names.
- **Opening writes nothing.** Each render carries a new submission handle,
  authenticated with the link's own key.
- **Intake is serialized with closure.** It holds the page, then the link,
  `FOR SHARE`. Pausing, deleting and stopping update those rows. A unique key on
  link, attempt and content digest makes retries safe.

- **One listener, two hosts.** `withPagesHost` wraps the whole server, in Docker
  and in the API Lambda, and picks the app by the request's own hostname. While
  writes are paused for a deploy, the Pages host says so in HTML or JSON and
  promises that nothing was saved.
- **Optional.** Without `RETAINER_PAGES_ORIGIN` the public host does not exist,
  and preview, publish and share answer `pages_not_configured`. `GET /v1/me`
  carries `pagesAvailable`.

---

## 5. Read paths

| Operation                          | What it returns                                                                                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_automations`                 | Visible Jobs and calling automations. Postgres applies visibility before grouping, searching, counting and keyset pagination. |
| `describe_schema`                  | The workspace (ID, name, applied templates, `initialized`), its objects and fields, and `builtIns`                                                 |
| `query_records`                    | Structured filter, sort and pagination over one object; for an event type, its built-in columns and `linked`; `event` for every type at once (1.3) |
| `aggregate_records`                | Count and calculate totals over matching records, optionally grouped by select, date, single relation, single member or an event's channel |
| `get_record`                       | One record with its fields and links; an event also with its built-in columns, participants and `about`                                            |
| `search`                           | Keyword search (Postgres full-text) across records, events and facts                                                                               |
| `get_context(record, tokenBudget)` | A ready-to-use pack: current fields, linked records, facts and recent events, fitted to the budget                                                 |
| `get_timeline(record, filters)`    | The record's history, newest first: events, asserted field values and facts (6.2)                                                                  |

`builtIns` lists facts, apart from `objects`, so a person reading the
schema sees that the workspace keeps them and no client mistakes them for
something `upsert_record` writes. Event types are objects of class `event`
(1.3); the hidden profile types are never listed. `valueFormats` says how to
write a value of each field type the objects use, from `FIELD_VALUE_FORMATS`
in `@retainer/shared`, whose object keys come from the schemas the validator
parses with; an invalid composite value's error repeats it as `expected`.

Filter values are checked against their column or field type before any
cast: record IDs, ISO 8601 times with a UTC offset, and dates in years 0001
to 9999, which is also the range writes accept. A malformed value is
`422 invalid_filter` naming the field, never a failed cast.

Every read hides soft-deleted parents/rows and superseded facts by default.
An explicit history mode can list retained assertions and facts with their
source and validity dates; exact `as_of` snapshots are deferred. Context
packs distinguish stated facts from current field values and show who wrote
each. They are assembled by rules (recency, precedence, the token budget),
not summarized by a model; summarizing is the agent's job.

Date and date-time filters (including built-in timestamps) support
`within` for named or rolling periods and relative days with `lt`, `lte`,
`gt` and `gte`. Both resolve at read time in the workspace's
`settings.timeZone` (UTC by default), with weeks starting Monday. This also
applies to dashboard queries and job filters.

Aggregates can group by built-in record timestamps or filterable date fields.
Calendar periods use the workspace time zone, fill gaps, and return the latest
periods in chronological order. Select, single-relation and single-member groups
use the option, record or member label and return the largest groups first. An
aggregate returns up to 50 groups by default, configurable to 200, and flags
truncation.

### 5.1 Search

Search is Postgres full-text search, plus three standard extensions that
ship with Postgres and are offered by managed services: `pg_trgm` (fuzzy
name matching), `btree_gin` (combined indexes) and `unaccent` (accent
folding). No embeddings, no BM25 extension.

#### What is indexed

| Source         | Search text                                                                                                                                     | Column and index                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `records`      | Values of `is_searchable` fields, plus the domain of each email and link; the label field (usually the name, an event's title) weighted highest | `search tsvector`, GIN on `(workspace_id, search)`   |
| `records`      | The label field as plain text, e.g. "Dana Levi"                                                                                                 | `label text`, trigram GIN on `(workspace_id, label)` |
| `facts`        | `content`                                                                                                                                       | `search tsvector`, GIN on `(workspace_id, search)`   |
| `event_bodies` | An event's full text (1.3)                                                                                                                      | `search tsvector`, GIN on `(workspace_id, search)`   |

The server computes every `search` and `label` value in the same
transaction that writes the row (for records, the one that recomputes
`records.data`). They are not Postgres generated columns, because which
record fields are searchable lives in schema metadata. Events are records,
so they share the records index; an event's title and summary are always
searchable (1.3). An event's full text has its own vector in `event_bodies`,
written with the body; search matches it too, and a hit found only there
says `match: "content"`. A thread is found by any of its messages and
shown as its newest event. Title and summary matches rank above
full-text-only matches. Each fact carries its `record_id` and each event hit its
linked record IDs (possibly none or several), so a hit on a fact or event
also points to records.

Every index leads with `workspace_id` (`btree_gin`), so a common word is
matched within one workspace inside the index instead of across every
tenant and filtered afterwards.

All `tsvector` columns use the `simple` configuration over text folded by
`retainer_fold`: lowercase, accents removed ("José" is stored as "jose"),
split on spaces and punctuation, no stemming and no language-specific rules.
It behaves the same for every language. Queries are folded the same way, so
"Jose" and "José" find each other. `retainer_fold` is `unaccent` with its
dictionary named, declared `IMMUTABLE` (plain `unaccent` is only `STABLE`),
so a query built from constants is computed once rather than once per row.
Every vector and query is built in `records/search-sql.ts`, so no call site
folds, or forgets to fold, on its own.

Postgres keeps an email or a host as one word ("dana@acme.com",
"www.acme.com"), so neither starts with "acme". Emails and links therefore
also add their bare domain ("acme.com"), and "acme" finds both.

Stored search values are rebuilt when the way they are built changes. Facts
are searched by their own column, so the migration that
makes the change computes their new values in SQL; a test checks that it
matches what the write path stores. Record search text depends on schema
metadata, so that migration sets it to null instead, and every server boot
rebuilds null values (`records/rebuild-search.ts`) with the statement that
schema changes use, in batches, before it serves requests. One process
rebuilds at a time; others boot without waiting, and stale records only
fail to match until they are rebuilt. A partial index on `search is null`
keeps the check free once nothing is stale. Merged-away records keep no
search value and are skipped. This assumes no older server writes after the
migration runs: it would store the old form, which nothing marks stale.
Upgrades stop the old version first (`docs/self-hosting.md`).

#### How a search runs

1. Postgres parses the query with `websearch_to_tsquery('simple', …)`, which
   handles quoted phrases, `OR` and `-word`. There is no custom parser. The
   server then turns every word into a prefix (`'dan':*`) by rewriting the
   parsed query's text, so "Dan" finds "Dana" and "meet" finds "meetings",
   for people typing in the web app and for agents alike.
2. The server runs one query each on entity records, events and facts.
   Workspace and liveness filters (and, for facts, "current, not
   superseded") apply before ranking and limit.
3. Each list is ranked with `ts_rank_cd`, using length normalization so long
   texts do not outrank short, precise matches. Hits that match the words as
   typed rank above hits that only match a longer word, since `ts_rank_cd`
   scores a prefix match the same as an exact one.
4. If the records query finds nothing, even by prefix, the server matches
   `records.label` by trigram similarity, so "Dana Levy" finds "Dana Levi".
5. Results come back grouped by type. Each hit carries its record IDs and
   its text as stored: a record's label, a fact's content, an event's type,
   time, title and summary. A record hit says whether it matched the text or only
   a similar label. Scores from the three lists are not comparable and are
   not merged.

Prefixes cover endings ("meeting" finds "meetings"); agents cover other
word forms themselves: the `search` tool description tells them to add
variants with `OR` ("ran OR run").

`query_records` takes keywords too (`search`, within one object, as the web
app's record pickers use it): `plainto_tsquery`, every word required, each
matched as a prefix, accents folded.

#### Why not BM25

`ts_rank_cd` has no inverse document frequency: a word that appears
everywhere in a workspace counts as much as a rare one. BM25 handles that,
but Postgres has it only through extensions (for example ParadeDB's
`pg_search`) that many managed Postgres services do not offer, which would
break "plain Postgres is the only dependency". Within one workspace the
candidate set is small, and an agent reads the top results anyway.

There is no `ask` endpoint: answering questions is the agent's job. It
composes `search`, `query_records` and `get_context` with its own model.

---

## 6. Interfaces

### 6.1 REST (`/v1`)

| Route                                             | Purpose                                                                                                                                 |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/me`                                      | Caller workspace, actor and scopes                                                                                                      |
| `GET /v1/schema/changes` · `/:id`                 | Paginated change history or one change                                                                                                  |
| `GET /v1/schema`                                  | Current schema                                                                                                                          |
| `POST /v1/schema/changes`                         | Request a schema change (applied or proposed)                                                                                           |
| `POST /v1/schema/changes/:id/approve` · `/reject` | Decide a proposed change                                                                                                                |
| `GET /v1/templates`                               | Templates and what each adds (3.1)                                                                                                      |
| `POST /v1/templates/:name/apply`                  | Apply a template (needs `schema:write`)                                                                                                 |
| `POST /v1/objects/:object/records`                | Create a record                                                                                                                         |
| `POST /v1/objects/:object/query`                  | Filter, sort and page records; optional object-scoped keyword lookup                                                                    |
| `POST /v1/objects/:object/aggregate`              | Count and per-field totals (empty, unique, sum, average, min, max) over a filter, optionally per group (`groupBy`, 5) |
| `GET` · `POST /v1/dashboards`                     | List visible dashboards or pin a validated program                                                                                     |
| `GET` · `PATCH` · `DELETE /v1/dashboards/:id`     | Read, update or delete a dashboard (1.4)                                                                                                |
| `GET` · `POST /v1/objects/:object/views`          | The object's saved views (1.4), or save a new one                                                                                       |
| `POST /v1/objects/:object/views/check` | Check a draft and count matching records |
| `GET` · `PATCH` · `DELETE /v1/views/:id`          | One saved view                                                                                                                          |
| `POST /v1/objects/:object/upsert`                 | Update or create a record found by `id` or `match`, with `ifMissing` (6.2)                                                              |
| `POST /v1/records/upsert`                        | Create or update several records and return the result of each write (6.2)                                                              |
| `GET` · `PATCH` · `DELETE /v1/records/:id`        | One record                                                                                                                              |
| `GET /v1/records/:id/delete-impact`               | Records a delete would cascade to, at any depth, counted by object                                                                      |
| `POST /v1/records/delete-impact`                  | The same for several records deleted together, overlaps counted once                                                                    |
| `GET /v1/records/:id/assertions`                  | Paginated per-field assertion history                                                                                                   |
| `GET /v1/records/:id/activity`                    | Record page feed of communications, past calendar entries, field changes, team comments and caller-visible Job outcomes. The evidence timeline stays separate. |
| `GET /v1/records/:id/events`                      | Paginated events attached to a record, newest first, each with `via`; `link` narrows to participant, about or field (1.3)               |
| `GET /v1/assertions/:id`                          | One assertion, including status and review details                                                                                      |
| `GET /v1/events/:id/claims`                       | Paginated assertions and facts citing an event                                                                                          |
| `GET /v1/records/:id/linked`                      | Paginated linked records across entity objects, with per-object totals and an optional `object` filter                                  |
| `GET /v1/records/:id/context`                     | Context pack                                                                                                                            |
| `GET /v1/records/:id/timeline`                    | The record's timeline (6.2): `types`, `fields`, `eventTypes` (comma-separated), `from`, `to`, `limit`, `cursor`                         |
| `POST /v1/records/:id/merge`                      | Merge another record into this one                                                                                                      |
| `GET` · `POST /v1/records/:id/facts`              | Facts about a record                                                                                                                    |
| `GET` · `POST /v1/records/:id/comments`           | Comments on a record, newest first; adding needs a `user` actor (1.3)                                                                   |
| `PATCH` · `DELETE /v1/comments/:id`               | Edit a comment (its author), or delete it (its author, or a `user` with `admin`)                                                        |
| `DELETE /v1/facts/:id`                            | Retract a fact (soft delete)                                                                                                            |
| `GET /v1/review`                                  | Pending assertions, suggested merges, deletion requests, participants matching deleted records, questions from jobs |
| `POST /v1/review/merges/:id/dismiss`              | Dismiss a suggested merge (4.2)                                                                                                         |
| `POST /v1/assertions/:id/accept` · `/reject`      | Decide a pending assertion                                                                                                              |
| `POST /v1/events`                                 | Log an event: 201 when created, 200 for a retry; returns matched and unmatched participants (4.1)                                       |
| `POST /v1/events/query`                           | Query events of every event type: shared columns, `type`, `search` and `linked`, newest first (1.3)                                     |
| `POST /v1/events/move`                            | Move events to another event type, keeping IDs, identity, links and citations; a user with `admin`, or a dry run (1.3)                  |
| `GET` · `DELETE /v1/events/:id`                   | Read an event, or delete it and retract what cites it (2.1)                                                                             |
| `POST /v1/events/:id/links`                       | Add participants and `about` records (1.3)                                                                                              |
| `DELETE /v1/events/:id/participants/:pid`         | Remove a participant (a person only)                                                                                                    |
| `DELETE /v1/events/:id/about/:recordId`           | Remove an `about` record (a person only)                                                                                                |
| `GET /v1/members` · `/:id/assignments`            | People who can be assigned, or with `former` those who left and still hold records; how many records one person is assigned |
| `GET /v1/assigned`                                | Records others assigned to the caller's person in the last 14 days, still untouched by them |
| `POST /v1/search`                                 | Keyword search (5.1)                                                                                                                    |
| `POST /v1/feed/query`                             | The workspace's Home feed, a read projection of recent changes (FRONTEND.md 5.3c)                                                       |
| `GET /v1/changes` · `/:position`                  | The change feed: committed changes in order, for extensions, jobs and outside agents (extensions spec §9.4)                         |
| `GET /v1/automations` · `/:kind/:id`              | Jobs and calling as one list (5), with their setups, changes and decisions under `/v1/automations/*` ([spec](docs/specs/automations.md)) |
| `/v1/job-plans/*` · `/v1/job-drafts/*` · `/v1/jobs/*` | Draft, approve, trigger, start, follow and stop Jobs (4.9, [contract](docs/specs/jobs-contract.md)) |
| `POST /v1/builds` · `GET /v1/builds/:id` · `POST …/keep` | Prepared dashboards, views and voice agents, and keeping one ([spec](docs/specs/feature-builds.md)) |
| `/v1/review/requests/:id/*`                       | Answer a job's question, or withdraw the answer |
| `GET /v1/job-record-actions`                      | The plans a person can start from a record |
| `/v1/whatsapp-chats/*`                            | Read the chats on the workspace's WhatsApp numbers, and turn the page on or off (1.3) |
| `/v1/whatsapp/*`                                  | The WhatsApp account a workspace connects itself: setup, conversations, consent and sending |
| `/v1/agent/chats/*`                               | The caller's private chats with the workspace agent ([spec](docs/specs/agent.md)) |
| `POST /v1/calendar/query` · `/v1/calendar/sources` · `GET /v1/records/:id/calendar` | Schedules and availability, and which calendars a member shares ([spec](docs/specs/calendars.md)) |
| `/v1/pages/*` · `/v1/page-links/*` · `/v1/page-submissions/*` | Draft, publish and share HTML pages, and read their answers (4.10, [interface](docs/specs/pages-interface.md)) |
| `POST /v1/undo/:id`                               | Undo a change to a view, dashboard or automation (1.4)                                                                              |
| `/v1/deletion-requests/*`                         | Ask a person to delete records, and their decision |
| `/v1/record-actions/*`                            | Preview a merge, then confirm it as a person |
| `POST /v1/events/:id/correction`                  | Correct a synced event's title or summary; a user with `admin` |
| `POST /v1/feed/:id/revert`                        | Retract the field writes of one Home card |
| `GET /v1/agent-briefing`                          | What agents are told: instructions, tools and guides (6.2) |
| `GET` · `PUT /v1/workspace/time-zone`             | Read the workspace's IANA time zone, used by job schedules, or set it (`admin`)                                                             |
| `GET` / `PUT /v1/workspace/simple-sidebar`        | Read shared Simple navigation (`read`); change as a user with `admin` |
| `GET /v1/events/:id/content`                      | The full text behind an event (an email's body, a transcript), or its whole thread (1.3)                                                |
| `/v1/files/*`                                     | Upload intents, finalize, metadata, short-lived downloads (docs/files.md)                                                               |
| `/v1/recordings/*`                                | Start, upload parts, seal, finish, discard, retry, transcript, playback, speakers, settings ([recording spec](docs/specs/recording.md) §9) |
| `/v1/recorder/*`                                  | What the desktop Companion's own grant reaches: its person, participants and LinkedIn captures ([recording spec](docs/specs/recording.md) §10.2) |
| `/v1/extensions/*`                                | Install, approve, configure, connect, keys, runs and source imports; `runtime/*` serves runs and the model proxy                        |
| `POST /voice-agents/hooks/twilio/call`            | Verify Twilio, admit an inbound call for a manually assigned line, and return its TwiML |
| `POST /voice-agents/hooks/twilio/status`, `/detection` | Twilio's signed reports on a call a job placed: how it ended, and whether a mailbox answered |
| `POST /voice-agents/hooks/twilio/message`         | Twilio's signed WhatsApp messages for a workspace's number |
| `GET /v1/voice-numbers` · `PUT /v1/voice-lines`   | The workspace's phone numbers, and which agent answers one |
| `GET /v1/customer-conversations` · `/:id`         | Conversations voice agents had, with their results |
| `/v1/voice-agents/*`                              | List, read, publish, pause and preview voice agents. Conversation runtime routes separately admit a claim, action, finish and recording upload |

Web sign-in and sign-out use `POST` and `DELETE /auth/session`, outside
`/v1`; see section 7 for cookie and CSRF rules. Also outside `/v1`:
`POST /extensions/hooks/…` receives providers' webhooks (extensions spec
§9.3), `/mcp` and `/mcp/setup` (6.2), `/.well-known/oauth-protected-resource`,
`/account` in accounts mode (7.3) and the web app at `/app`. `GET /health`,
also outside `/v1` and needing no key, reports the version and database status
(503 when the database is unreachable). Record reads optionally include
winning provenance, pending previews and relation references. Review responses
include totals and separate cursors for each collection (FRONTEND.md 9.1).

docs/rest-api.md lists the core routes; files, extensions and jobs are
described in docs/files.md and their specs. The docs site builds an OpenAPI
contract for the public routes, with request schemas from the server's
validators ([guide](apps/docs/README.md)). One generated per workspace from
its schema is planned but not built yet.

### 6.2 MCP

Hosted on the API server at `/mcp` (Streamable HTTP). `@retainer/mcp` is a
small stdio bridge for local clients that only speak stdio. In accounts mode,
clients that cannot use an API key, such as Claude's web app, connect over
OAuth (7.3); person OAuth tokens target `/mcp`, while separately approved
installation OAuth tokens target `/v1` (4.6). A connection works in one
workspace: at `/mcp` the person picks it when they connect, and
`/mcp/w/<workspace ID>` is the same server pinned to that workspace, so one
app can hold a connection per workspace. `list_workspaces` gives each
workspace's pinned address (accounts spec 4.7).

Tools are generic, not one per object. Custom objects would otherwise grow
the tool list without limit and break clients' tool caching.

| For | Tools |
| --- | --- |
| Setup and schema | `describe_schema`, `list_workspaces`, `list_templates`, `apply_template`, `get_guide`, `propose_schema_change`, `move_events` |
| Reading | `list_members`, `query_records`, `aggregate_records`, `get_record`, `search`, `get_context`, `get_timeline`, `list_facts`, `list_comments`, `get_event_content`, `get_calendar` |
| Writing | `upsert_record`, `upsert_records`, `log_event`, `link_event`, `remember`, `correct_synced_event`, `name_speakers`, `decide_review` |
| Asking a person | `request_deletion`, `preview_record_action`, `preview_bulk_delete` |
| Views, dashboards and voice agents | `list_views`, `get_view`, `check_view`, `list_dashboards`, `get_dashboard`, `check_dashboard`, `get_voice_agent`, `get_voice_agent_capabilities`, `check_voice_agent`, `get_voice_conversation`, `save_view`, `delete_view`, `save_dashboard`, `delete_dashboard`, `prepare_build`, `get_build_status` |
| WhatsApp chats | `list_whatsapp_chats`, `get_whatsapp_chat`, `get_whatsapp_page`, `set_whatsapp_page` |
| Pages | `list_pages`, `get_page`, `save_page`, `publish_page`, `share_page`, `change_page`, `list_page_answers` |
| Automations | `list_automations`, `get_automation`, `list_automation_conversations`, `get_automation_capabilities`, `prepare_automation`, `preview_automation`, `request_automation_change`, `get_automation_status`, `list_agent_changes`, `undo_change`, `set_voice_line` |
| Jobs | `get_job_capabilities`, `list_job_plans`, `get_job_plan`, `get_job_plan_for_edit`, `prepare_job`, `get_job_draft_status`, `preview_job_plan`, `get_job_preview`, `list_jobs`, `get_job`, `list_job_runs`, `list_job_actions`, `list_job_record_actions`, `prepare_job_bulk_start` |
| Files, changes and extensions | `create_file_upload`, `finalize_file`, `get_file`, `download_file`, `list_changes`, `get_change`, `list_extensions`, `get_extension`, `list_extension_connections`, `list_extension_runs`, `check_inbox_address`, `preview_extension`, `install_extension`, `change_extension` |

Which tools a connection sees depends on the server's features, the surface
and the caller's permissions
([workspace capabilities](docs/specs/workspace-capabilities.md)). The web chat
alone also gets `get_job_reuse_context`. Events are
listed with `query_records` on their type, or on `event` for every type at
once, so no tool is needed per event type. An agent its person trusts (7.3)
decides for them. Otherwise a tool that prepares something consequential
returns a review link, and a person decides in their browser.

Pass a saved view ID as `view` to `query_records` or `aggregate_records`
to run its filter and search. Additional filter and search conditions also
have to match. View display settings such as hidden groups do not exclude
records from those reads. Results include outstanding view issues. Use
`get_guide("views")` to learn the draft format and `check_view` before
returning a draft to the person.

`remember`, `get_context` and `get_timeline` also take `workspace` and `me`
for workspace and personal memory (1.3). `describe_schema` lists them as the
`memory` built-in, with `me` only when the credential works for a person;
otherwise `me` answers `422 no_person`. The `memory` guide says what goes
where.

**Guides.** `get_guide(name)` returns step-by-step instructions, as
markdown, for a task an agent does rarely. Each guide is also an MCP prompt
of the same name, so a person can start it from their client (a slash
command in Claude Code); tools reach every agent, prompts only the clients
that show them. `discover_schema` has the agent
find and sample its user's sources on its own (an existing CRM first, then
spreadsheets, email and calendar), asking its user only for what it cannot
find, propose a template and additions tied to that evidence, wait for
the user's approval, then apply them with `apply_template` and
`propose_schema_change`. It changes only the schema;
importing data is a separate step. Guides are static text in
`packages/server/src/mcp/guides.ts`: Retainer reads none of the user's
sources and calls no model (4.3). The server instructions point an agent
at `discover_schema` when the workspace is not initialized. `dashboards` teaches
the dashboard language; a web chat's first message tells the workspace agent
to read it before drafting a dashboard (1.4).

**Read over REST.** `GET /v1/agent-briefing` (scope `read`) returns the
server instructions, the tools as `tools/list` answers on an MCP server built
for the caller with the same options as `/mcp`, and every guide. It is read
only, and it is how the web app's Agent view shows what agents are told
([agent-view.md](docs/specs/agent-view.md)).

`schema_design` holds the rules for growing or reviewing a schema in use;
`discover_schema` includes the same rules. Agents change the schema
mid-task, long after setup, so the `propose_schema_change` description
carries the short form and the server instructions point to the guide.
Each reserved object name carries its reason, so an object named
`interaction`, `event` or `fact` fails with the feature to use instead
(`log_event`, or an event type; `remember`).

A connection works in exactly one workspace, so no tool takes a workspace
parameter. `describe_schema` returns the workspace's ID and name for logs and
for the agent's own context. An agent that works in several workspaces holds
one connection for each. Search and queries never cross workspaces.

Inputs are validated at runtime against the workspace schema, and validation
errors name the field and the allowed values, or a composite field's
expected format, so the agent can retry.

`remember(record, text, source?, quote?)` writes one `stated` fact at once,
citing `source` (an event ID) with an optional quote. Without `source`, the
fact cites nothing and rests on its actor (1.3).

`upsert_record` accepts an optional `source` (an event ID). Values from a
conversation should cite it, so they carry the event's date as
`observed_at` (rule 2.2) and an older email cannot overwrite a newer claim.

The tool descriptions spell out the workflow in 4.1, so an agent knows to
log the event first and cite it in the writes that follow.

#### Finding the record to update

`upsert_record` finds its record in one of two ways:

- `id`: an explicit record ID. An ID merged into another record resolves to
  the surviving one.
- `match`: one unique field and its value, for example
  `{ "emails": "dana@acme.com" }`, looked up in `record_identifiers` with the
  conflict rules in 1.2. Only `is_unique` fields are accepted. Names and
  phones are rejected with an error that points the agent to `search` or
  `query_records`.

With neither, the call creates a new record.

`ifMissing` decides what happens when `id` or `match` finds nothing:
`"fail"` (the default) or `"create"`. The default is `"fail"` so that "update
Dana's address" can never create a new person by accident. With `"create"`,
the `match` value is written to the new record.

```
→ upsert_record {
    "object": "person",
    "match":  { "emails": "dana@acme.com" },
    "values": { "address": { "street1": "12 Rothschild Blvd", "city": "Tel Aviv" } } }
← { "id": "rec_9f2…", "created": false, "fields": { "address": "applied" }, "record": { … } }
```

The response reports each field as `applied`, `pending_review` or
`superseded` (rule 2.3), so an agent can tell its user that an update is
waiting for approval rather than claim it is done. `record` is the record
after the write, as `get_record` returns it, without its comments.

An agent that knows only a name or a phone number searches first
(`search` or `query_records`), then updates by `id`. With several
candidates, it tells them apart by company, email or recent events, or
asks its user.

#### Saving several records

`upsert_records` and `POST /v1/records/upsert` take `{ items: [...] }` with
1–50 items. Each takes the same fields as `upsert_record`, including
`object`, and uses the same credential and write rules. The REST request
body is limited to 2 MiB. A valid batch returns `{ results: [...] }` (HTTP 200)
with one entry per input item, in order. Each entry is the normal write
response or `{ error: { code, message, details? } }`.

Each item runs in its own short transaction. Record and schema locks
are released after each item, and a later item can see earlier commits.
Use a distinct `idempotencyKey` for each unconditional create and reuse it on
retry. For retryable create-or-update writes, use `match` on a unique field.
Repeated updates can add assertions to history. Use `id` for a known record:
if `ifMissing: "create"` finds no record at that ID, the new record receives
a generated ID.

Create-style writes (`remember`, record creation and merge requests) accept
a caller idempotency key scoped by workspace and operation. Store the request
hash and result atomically with the mutation; retries return the original
result, and reuse with a different payload fails. Identifier matching alone
does not make note creation or assertion history idempotent. A merge
request is already idempotent by state (B already merged into A is a
no-op). Keys are stored in `idempotency_keys` (workspace, operation, key,
request hash, result, expiry); `event_records.external_id` only covers
logging events.

Several agents can share a workspace. Each uses its own API key, so every
write is attributed to the agent that made it; between agents the latest
`observed_at` wins and the full history stays in `field_assertions`.

#### Responses of the memory tools

Record writes return the shape shown above. `log_event`, `remember`
and `get_context` return the following. IDs are UUIDs: version 7 for rows
created since migration 0038, random for older ones, so sort by `createdAt`
rather than by ID. The examples shorten them and add a type prefix for
readability.

```
→ log_event {
    "type": "conversation", "channel": "zoom", "externalId": "zoom-8812-3390",
    "occurredAt": "2026-10-29T14:00:00+02:00", "title": "Acme renewal call",
    "summary": "…", "fields": { "medium": "call" },
    "participants": [ { "handle": "dana@acme.com", "role": "customer" },
                      { "handle": "ron.peretz@acme.com", "role": "customer" } ],
    "about": [ "rec_a11…" ] }
← { "id": "evt_51b…", "type": "conversation", "created": true,
    "participants": {
      "matched":   [ { "id": "ip_1…", "handle": "dana@acme.com", "role": "customer", "recordId": "rec_9f2…" } ],
      "unmatched": [ { "id": "ip_2…", "handle": "ron.peretz@acme.com", "role": "customer", "reason": "no_match" } ] },
    "about": [ "rec_a11…" ] }
```

`created` is `false` when the same `(channel, externalId)` was already
logged with the same type, time and initial values (1.3); the response then
also has `added`, the participants and `about` records this call added, in
the same shapes, including stored participants resolved in place in
`added.participants.matched`. Handles come back normalized, in the order logged; `handle`
or `role` is `null` when not given. Each participant's `id` names the link,
for removing it. An unmatched
participant's `reason` is `no_match`, `phone_only` (phones never resolve a
participant on their own, 4.1), `deleted_record` (the handle belongs to a
soft-deleted record that was not merged; it is also listed in
`GET /v1/review`, 1.2), `ambiguous` (several live records claim the
handle; `candidates` lists their IDs, 1.2).

`DELETE /v1/events/:id` returns how far the retraction reached:
`{ id, deleted: true, retractedAssertions, recomputedRecordIds,
hiddenFactIds }`, the last being facts whose only live source it was.
`DELETE /v1/records/:id` returns the same counts when what it deletes
includes events.

```
→ remember {
    "record": "rec_9f2…", "text": "Legal review at Acme usually takes two weeks.",
    "source": "evt_51b…", "quote": "legal usually needs two weeks with these" }
← { "fact": {
      "id": "fct_77a…", "record": "rec_9f2…",
      "content": "Legal review at Acme usually takes two weeks.",
      "kind": "stated", "validFrom": "2026-10-29T12:00:00Z", "validTo": null,
      "writtenBy": { "type": "agent", "id": "…", "name": "Inbox agent" },
      "sources": [ { "event": "evt_51b…", "quote": "legal usually needs two weeks with these" } ] } }
```

`validFrom` is the cited event's `occurred_at` (rule 2.6). Without
`source`, the fact rests on its actor (1.3), `validFrom` is the write
time, and `sources` is empty. A `quote` needs a `source`. A retry with the
same idempotency key returns the same response.
`GET /v1/records/:id/facts` returns `{ record, facts, nextCursor }` with facts
in this shape, newest `validFrom` first, listing only live sources. It pages
with `limit` (default 100, at most 500) and `cursor`.

`GET /v1/records/:id/linked` returns `{ items, totals, nextCursor }`.
Each item has `id`, `title`, `object`, `via` (the relation field's API
name and owning side in `{ field, on }`), and `selects` (stored select
values by field API name). The read follows active relations in either direction and includes each readable
entity once, excluding the anchor itself and deleted, merged and private
records. It sorts by `updated_at` and ID, newest first. Use `object` with a
singular or plural entity API name to narrow the page and its per-object
`totals`. Unknown names return 404 and event types return 400. The
default `limit` is 50 and the maximum is 200. Pass `nextCursor` back with
the same filter to continue. Context fits a prefix of one budget-sized page
and groups it by object, with each group's full count and the number of
omitted records across all objects in `omitted.linkedRecords`.

```
→ get_context { "record": "rec_5a1…", "tokenBudget": 1500 }
← { "record": {
      "id": "rec_5a1…", "object": "person", "label": "Noa Shapira",
      "fields": {
        "jobTitle": { "value": "Head of Data", "writtenBy": { "type": "user", … }, "observedAt": "…" },
        … } },
    "linkedRecords": [
      { "object": "task", "total": 1, "items": [
        { "id": "rec_c40…", "title": "Send SSO docs to Noa", "via": { "field": "person", "on": "linked" }, "selects": { "status": "todo" } }
      ] }
    ],
    "facts": [ { "id": "fct_1e2…", "content": "Needs SSO before agreeing to a pilot",
                 "validFrom": "2026-10-21T09:00:00Z", "writtenBy": { "type": "agent", … },
                 "sources": [ "evt_9d0…" ] } ],
    "recentEvents": [ { "id": "evt_9d0…", "type": "conversation", "occurredAt": "2026-10-21T09:00:00Z",
                        "title": "Globex data-platform demo", "summary": "…",
                        "via": { "kind": "participant" } } ],
    "omitted": { "linkedRecords": 0, "facts": 4, "recentEvents": 11 },
    "tokenEstimate": 1380 }
```

A context pack is assembled by fixed rules (5):

- The record's current field values are always included, each with who
  wrote it and when it was observed, so a value is never mistaken for a
  stated fact. The budget applies to the sections after it.
- The other sections take one item per round until the budget is spent:
  linked records, current facts (not superseded or retracted,
  newest `validFrom` first; a fact that cites no event has empty
  `sources`), and recent events in the record's history
  (attached directly or rolled up, newest first, each once with `via`,
  1.3). Items
  are never cut mid-text; a section stops at the last whole item that fits.
- `omitted` counts the items left out of each section, so the agent knows
  to read more with `search` or the REST routes.
- Tokens are estimated from characters, at about four per token. Retainer
  runs no tokenizer or model, so the budget is approximate. `tokenBudget`
  defaults to 2000 and is capped at 16000.
- The budget covers the whole response, keys, commas and `omitted` included:
  once the record's values fit, the pack's JSON is never longer than
  `tokenBudget × 4` characters. `tokenEstimate` is that length in tokens. No
  fixed row limit applies; the budget alone decides what is left out.

#### Timeline

`get_timeline` and `GET /v1/records/:id/timeline` show how a record got to
where it is. They return `{ record, items, nextCursor }`, assembled from the
source tables at read time:

| Item           | What is included                                                                     | `at`                     |
| -------------- | ------------------------------------------------------------------------------------ | ------------------------ |
| `event`        | The record's event history: direct and rolled-up events, each once with `via` (1.3)  | The event's `occurredAt` |
| `field_change` | Each `active` or `superseded` assertion for one of its active fields                 | `observedAt`             |
| `fact`         | Its facts, current, superseded or ended; never retracted or with every cited event deleted | `validFrom`              |

A `field_change` is a value someone asserted, not proof the record ever
held it: `superseded` only means another assertion won later, or won
already. It carries the assertion ID, `status`, `current` (whether it is the
value the record holds now), the actor, confidence and the event it cites,
and the asserted value, never a diff. For a set that is the whole asserted
membership. A client wanting "added" or "removed" compares against the
winning value at that time, which the API does not claim to know. Pending
and rejected assertions stay in review and the assertion routes. A fact
that cites no event has empty `sources`.

Items are ordered by `at` descending, then kind (`event`, `field_change`,
`fact`), then ID descending. Each kind is read by keyset from its own table,
at most a page of each, and Postgres merges them, so equal times page
exactly; the event branch is the deduplicated rollup query (1.3), so an
event counts once before the limit. The opaque cursor holds the whole sort
key and a digest of the record and filters, and is refused (`invalid_cursor`)
for another record or other filters. Filters: `types`, `fields` (field
names, matched by field identity, so a rename keeps a cursor valid),
`eventTypes`, and `from` (inclusive) to `to` (exclusive). `fields` or
`eventTypes` alone narrows the page to its kind; with `types`, each filter
applies to its own kind and the others come back too.

Pages reflect current visibility and relations, not a snapshot: a backdated
event or a changed relation can change later pages. Exact intervals during
which a value was the winner, and an audit stream of retractions, are not
part of it.

---

## 7. Tenancy and auth

This section describes key mode, the default. Accounts mode, where people sign
in and have roles, is in 7.3.

The optional web app signs in at `POST /auth/session`, which turns a person's
API key into an HTTP-only `retainer_session` cookie (`SameSite=Strict`, path
`/`, 30-day max age, Secure except on localhost). The cookie contains the key;
revocation is checked on every request. `DELETE /auth/session` clears it.
`GET /v1/me` returns the workspace, actor and scopes. Explicit bearer headers
win over cookies, including when the header is invalid. Cookie-authenticated
mutations require `X-Retainer-Client: web` and reject a mismatched Origin;
this applies to the shared REST/MCP authentication middleware. Sign-in and
sign-out also require the header. The browser stores no key in local storage.

For TLS termination at a reverse proxy, set `RETAINER_PUBLIC_ORIGIN` to the
external origin (for example `https://retainer.example`). CSRF checks compare
the browser Origin to this configured value; forwarded headers are not trusted.
The setting also controls the cookie's public host and Secure handling.

Web read routes add paginated assertion history, record events, event
claims, review totals/cursors, and optional winning provenance
and batched relation references. Object queries accept an optional `search`
keyword string for full-text lookup within one object; workspace-wide search
is `POST /v1/search` (5.1). All use the same runtime role and RLS as other
routes. They do not change the assertion-backed write rules.

- Every row has `workspace_id`. Postgres row-level security uses a
  per-transaction `app.workspace_id` setting as a second line of defense
  behind the application's own checks. Runtime roles must not own tables or
  have `BYPASSRLS`; migrations use a separate role. On AWS the API and
  workers log in as `retainer_app` itself and are never given the owner's
  password. In a container, which needs the owner for its startup tasks,
  `RETAINER_RUNTIME_DATABASE_URL` gives the API's and workers' connections
  that login; without it they switch to it from the owner's login. Tenant
  foreign keys must include `workspace_id` (or equivalent enforced checks),
  since independent UUID foreign keys do not prevent cross-workspace
  references. Validate field/object compatibility in addition to tenant
  membership.
  `event_records`, `event_links` and `fact_sources` carry `workspace_id`, and
  tenant tables use composite foreign keys `(workspace_id, parent_id)`
  referencing a unique `(workspace_id, id)` on each parent.
- API-key lookup happens before the workspace is known, so `api_keys` is
  read through one narrow `SECURITY DEFINER` function that takes a key hash
  and returns the workspace, scopes and actor; the runtime role has no other
  access to that table. It rejects revoked keys, fixes its `search_path`, uses
  qualified table names and grants execution only to the runtime role.
- Background jobs carry their `workspace_id` and set the same setting, so
  workers are held to the same isolation as API requests.
- API keys are stored hashed, belong to one workspace, and carry scopes
  (`read`, `write`, `schema:write`, `admin`; `admin` implies the other
  three) and the actor they write as.
  Key provisioning/rotation is a trusted administrative operation; agent
  credentials cannot mint a key claiming a `user` actor to bypass approval.
- A self-hosted install starts with one default workspace and an admin key
  printed on first boot. A hosted service runs the same code with many
  workspaces. Accounts live in this repository (7.3); billing does not.

### 7.1 Managing workspaces and keys

Workspaces and keys are managed by an operator, never by an agent: no
workspace key can create another workspace. On a self-hosted install, the
server image includes a CLI that talks to the database directly:

```sh
docker compose exec retainer retainer-ops workspace create --name "Acme Clinic" --template clinic
docker compose exec retainer retainer-ops workspace list
docker compose exec retainer retainer-ops key create --workspace acme-clinic \
  --name "Front-desk agent" --actor agent:front-desk --scopes read,write,schema:write
docker compose exec retainer retainer-ops key list --workspace acme-clinic
docker compose exec retainer retainer-ops key revoke <key-id>
```

`record release <record-id> --workspace <slug>` frees the unique values a
deleted record still holds (1.2), such as an email. The record stays deleted;
a live or merged record is refused.

`job-plan purge <plan-id> --workspace <slug> --confirm-workspace <id>`
removes a job plan (4.9) for good: its versions, drafts, previews, bulk
reviews, triggers and their occurrences, delivery receipts, and its jobs
with their runs, actions, inbox, questions and Gmail threads, plus the agent
sessions its agent calls opened (with their stored content), the extension
jobs its tool calls ran and their model call traces. Model usage counts
stay, and so does the history of the writes its jobs made. Only an archived
plan, or one never approved, goes, and only with no live job and nothing in
flight (an open run or preview, an unfinished tool call, agent task or agent
turn); otherwise it says what blocks it. For a plan it can remove, a run
without the matching `--confirm-workspace` removes nothing and lists what it
would remove.

`--template` is optional; without it, the first agent chooses one (3.1).
`--slug` overrides the slug made from the name; `--json` prints JSON.
`key create` prints the key once and stores only its hash. In accounts mode
people create workspaces and agent keys in the web app (7.3), and the CLI also
manages organizations and members (`org create`, `org list`, `member add`,
`workspace move`, and `--org` on `workspace create`), quotas (`org limit`) and
deleted workspaces (`workspace restore`, `workspace purge`). `model usage`
reports daily model calls and `extension connections` reports member
connection health. Operators also use `number assign`, `number list` and
`number unassign` for voice agent phone lines. Assignment gives the number to
a workspace and requires confirmation of its UUID; `number whatsapp` turns
WhatsApp on for it, and `whatsapp template` manages a workspace's approved
templates. `--agent` is optional: an Admin or their trusted agent chooses who
answers. The operator sets the provider's incoming call webhook in Twilio
Console. `job-plan pause` stops a plan during an incident, `user passkeys clear`
helps a person who lost theirs, and `platform-admin grant` and `revoke` control
staff access (7.3). There is no instance-wide admin HTTP API.

### 7.2 Per-record access

v1 isolates workspaces, plus one private audience: personal memory (1.3).
A restrictive policy, `private_to_user`, on the seven tables that carry the
column shows a private row only when `app.user_id` names its person, which
`inWorkspace` sets from the credential's person and nothing else. Every
read or write of `me` holds that person's membership advisory lock shared
and re-checks their access inside the transaction; removal takes it
exclusively. Otherwise every key sees every record in its
workspace. Wider per-record audiences, principals and roles may come later. They would be
rules stored in tables and enforced by a restrictive RLS policy
(`AS RESTRICTIVE`, with `USING` and `WITH CHECK`) next to
`workspace_isolation`, so Postgres applies them to every query. Application
code would only add clearer errors and pre-checks; it is never the
enforcement. Until then, new code keeps that path open:

1. Ordinary reads and writes run as `retainer_app` under RLS. Every
   `SECURITY DEFINER` function is explicitly reviewed in the exact allowlist in
   `test/db/security.test.ts`, fixes its search path, and grants execution only
   to its intended role. Account/privacy capabilities include the API-key lookup,
   `retainer_session_access` (7.3), which returns a person's role in one
   workspace, `retainer_token_keys` and `retainer_token_access` (7.3), which
   return the public signing keys and a connected app's person, role and
   workspace, and `retainer_workspaces_due` (4.2), which returns workspace
   IDs only.
   Pages add `retainer_page_workspace` (4.10), which turns one public capability into a
   workspace ID and returns nothing else.
   Member fields add `retainer_workspace_members`, which takes no argument and
   returns the people of the transaction's own workspace.
   Jobs add `retainer_set_workspace_time_zone`; standalone installations add
   `retainer_lookup_extension_key` and `retainer_oauth_reference` (4.6).
   Most discovery functions that return due IDs (extension jobs and changes,
   Jobs, automations, agent tasks, recordings, file maintenance, change
   retention) and model-call pruning are granted only to the
   `retainer_executor` role.
   Extension
   capabilities adopt/retire encrypted secrets, expose bounded secret metadata,
   discover due identifiers, arbitrate execution slots and queue file deletion.
   Webhook routing resolves only one candidate from an opaque binding or a
   declared account hint; a broker-only admission checks that candidate before
   returning its connection-secret identity, never the secret or CRM rows.
   `retainer_admit_secret_run` is broker-only: it holds installation and live
   lease locks through the broker transaction, without returning CRM rows or
   secret values. A disconnect hook may read, never write, the generated
   connection secrets it declares (an OAuth token store) for 24 hours after
   the disconnect, or before a partial release job's deadline;
   `retainer_finish_member_cleanup` retires them when the hook finishes. API metadata validation releases its locks before awaiting a
   second broker connection; broker admission rechecks generation/fence itself.
   Ordinary record reads, search and context take no shortcut around RLS.
2. Per-request database context is set in one place (`inWorkspace`).
3. A response mentions another record (conflict errors, merge candidates,
   relation labels, review items, context) only through one shared
   function, `references()`, so a visibility check can be added there
   later. The records a response is about, such as search hits or the
   record under review, come from their own RLS-bound queries. Members'
   names go through `memberReferences()` in the same way.
4. Identifier claims are unique per workspace. If audiences arrive, claims
   become per audience and promoting a record becomes a merge. That cost is
   accepted.

### 7.3 Accounts

People log in, create workspaces, invite colleagues and connect agents, with no
operator.

The reasons, deviations and test results are in
[docs/specs/accounts-and-access.md](docs/specs/accounts-and-access.md). The workspace
stays the security boundary: RLS stays keyed on `workspace_id`, records get no
organization column, and a `Caller` still has exactly one workspace.

**Two modes.** Key mode, today's behavior, stays the default. Accounts mode starts
when `RETAINER_AUTH_SECRET` and a Google or Microsoft client are set. It turns off API
key sign-in in the web app, and signup is open: anyone with a verified Google or
Microsoft address can create their own organization, on a self-hosted install too. Agents use API keys in
both modes.

**Signing in.** [Better Auth](https://www.better-auth.com), an MIT library, runs in
our process and keeps its tables in our Postgres. People sign in with Google,
Microsoft (work, school and personal accounts) or a passkey. There are no passwords,
and no email sign-in, so Retainer stores no password. Mail is optional
(`RETAINER_SMTP_URL` and `RETAINER_MAIL_FROM`) and only carries CLI approval links
and notices. A person is identified by the provider account they first signed in with, by the
provider's own ID, never by email, and adds passkeys after that first sign-in. A
second provider joins the same person only when it verified the same address; for a
Microsoft work account that takes the `xms_edov` claim, the organization's proof that
it owns the domain. Passkeys are tied to the domain. MFA is
not offered at launch, because Better Auth's plugin only challenges password
sign-ins.

**A session is a second way to build a `Caller`.** Everything after `authenticate`
is unchanged:

1. An `Authorization` header means an API key or an OAuth token, and never falls back
   to the cookie.
2. A session cookie needs `X-Retainer-Workspace`. The server verifies the cookie's
   signature, then calls `retainer_session_access(session_token, workspace_id)`, which
   returns the user and their role. An unknown session gets 401, and a workspace the
   person cannot open gets 404.
3. In key mode, the cookie holds the key, as above.

Better Auth stores session tokens raw, so a token read from the database is not
enough: a valid cookie also needs the signature. The client names the workspace on
each request and never authorizes it, because a session holding an "active workspace"
would let a switch in one tab change where another tab writes. Access is checked on
every request, so removing someone applies at their next one.

**Organizations and roles.** An organization owns workspaces and members, and stays
hidden in the web app until someone needs it. Access is role-based at workspace level.
Roles are bundles of the existing scopes, so routes keep calling `requireScope`, and
the human-only rules stay a separate check.

| Role                  | Means                                                      |
| --------------------- | ---------------------------------------------------------- |
| Workspace `viewer`    | `read`                                                     |
| Workspace `editor`    | `read`, `write`                                            |
| Workspace `admin`     | `read`, `write`, `schema:write`, `admin`                   |
| Organization `member` | Only the workspaces they are added to, with the role there |
| Organization `admin`  | `admin` in every workspace; creates workspaces and invites |
| Organization `owner`  | Also billing and deleting the organization                 |

Accepting an invitation needs a verified address that matches it, from the provider
the person signed in with. Account
routes under `/account` take a session cookie only, so an agent's key can never
create a key, a member or a workspace.

**Where it runs.** On AWS, a `control` function loads Better Auth and serves
`/account` and the OAuth metadata. It is the only function inside the
database's VPC with internet, through a NAT gateway, because Google and
Microsoft sign-in and OAuth client metadata need it. The `model` function (4)
runs outside the VPC, with no database access. The `api`,
`consolidate` and `ops` functions keep no route to the internet, and `api` does not
import Better Auth: only the `accounts` folder does, and only `index` and
`lambda/control.ts` import that. In a container with `RETAINER_ROLE=all`, everything runs in one process.

**Database roles.** Each function logs in with its own role: `ops` as the owner,
`api` and `consolidate` as `retainer_app`, and `control` as `retainer_control`, which
has the account tables, `workspaces` and `api_keys`, no `BYPASSRLS` and no DDL. It
creates an organization, workspace and seed in one transaction, switching to
`retainer_app` with `SET LOCAL ROLE` to seed under RLS. Account tables have RLS on,
with no policy or grants for the runtime role. Three `SECURITY DEFINER` functions join
the two in 7.2: `retainer_session_access`, `retainer_token_keys` and
`retainer_token_access`.

**MCP OAuth.** Better Auth's `mcp()` and `cimd()` plugins are the authorization
server, so clients such as Claude's web app can connect. The person picks the
workspace on the consent page, which checks their access to it before Better Auth
records the consent with that workspace as its reference. Access tokens are
one-hour EdDSA JWTs that name the workspace, and work on `/mcp` only. Without internet, `api` reads the
public signing keys through `retainer_token_keys`, verifies the token, then calls
`retainer_token_access` for the person's current role and consent. The request's
scopes are the token's scopes intersected with that role's and the consent's, so a
downgrade, removal or revoked consent applies at the next request. The actor is always an `agent`, with an
ID made from the client and the person.
Removing a person from a workspace or organization deletes their person-bound MCP consents there,
and a consent is the connection people see and disconnect in Settings.

**The CLI, the recorder and staff.** The `retainer` CLI signs in through the browser
and acts with the person's role. Ordinary writes retain the CLI agent's attribution and
need no elevation. Person-attributed decisions need the login's trust (below), or
an elevation the person approves in the browser, or from an emailed link
([CLI](docs/specs/cli.md), [remote approval](docs/specs/cli-upgrade.md)). The desktop
Companion gets its own OAuth grant, limited to the recorder routes
([recording spec](docs/specs/recording.md) §10.2). On the hosted service, a person an
operator granted platform admin can enter any active workspace without becoming a
member. They never reach members' private memory, chats or connections, and entries
are audited ([platform admin](docs/specs/platform-admin.md)).

**Trusted agents.** A person turns on **Can act for me** once per connection, and
that agent then makes the decisions they ask for, within their role
([spec](docs/specs/agent-trust.md)). The switch is a row in `agent_trust` for an MCP
client, person and workspace (deleted with its consent), `trusted_at` on
`cli_logins`, or `trusted_at` on `agent_whatsapp_links`. The web chat always has it.
Turning it on takes a passkey, or a recent sign-in without one. `src/trust.ts` is
the only check. `actForPerson(tx, caller, role)` returns the caller as its person,
with `via` naming the agent, after the action's own locks. It asks
`retainer_agent_trust`, a `SECURITY DEFINER` function that holds the switch's row
until commit, so turning it off cannot race with a decision. Jobs, agent tasks,
voice agents, extensions, API keys, staff and the recorder have no connection to
trust, so they are refused. `requirePerson` and `personRequired` cover what no trust
allows, and take one of five reasons (`PERSON_REASONS`).

**Automations going live.** `automation_requests` keeps the connection a request came
from. When its checks finish, `automations/go-live.ts` runs from the jobs worker:
it reads that connection's trust, or the person's own yes to that revision, and
publishes every part it can in one transaction. `progress` is the one record of what
is left to do. It holds a state for each part the request has (`voice`, `phone`,
`plan`): `live`, `open` for a person or another part, `working`, `waiting` for an
account's owner, a phone number or an Admin, or `stopped` for the agent to fix.
Whatever publishes a voice agent or a plan, for a person or a worker, marks that part
live in the same transaction (`recordLiveParts` in `db/automation-decisions.ts`), and
attaching a number does the same for the phone (`recordNumber`). Going
live, waking a request and its status read only this, so a finished request never
wakes and a new part needs no guards elsewhere. Every write of `progress` also writes
`advance_at`, which is how a failed pass sees that the request moved on. A part that
only waits for its owner does not hold back the rest. `live_at`
queues the email (`worker/automation-live-mail.ts`) and Home's list of
changes.

**Personal memory.** A caller has a person when its credential names one: a
session, a person-bound MCP OAuth token (the person who connected the app), or an API key
created with "This agent works for me" (`api_keys.acts_for_user`, which
stops reaching the person once they lose access). When a person loses
access to a workspace, by removal from it or the organization or a role
change, the same transaction revokes keys that work for them and
disconnects their connections there. Their personal memory stays stored,
private to them, and they see it again if they are added back; deleting the
workspace or their account removes it. Settings → Memory shows both
memories, and a person removes their own facts one at a time.

**Limits.** A per-workspace rate limit on `/v1` and `/mcp` (600 requests a minute
in accounts mode by default, off in key mode), counted in an unlogged table and
answered with `429` and `Retry-After`. Quotas on workspaces and members in
`organizations.limits`, checked under the organization's lock (null means
unlimited, as on a self-hosted install). A 25-second statement timeout on the API's
connection pool, set at connection start, so one slow query cannot hold a
connection past the 29-second request limit; with `RETAINER_ROLE=all` the API has
a pool of its own.

---

## 8. Repository layout

| Path                 | License  | Contents                                                                 |
| -------------------- | -------- | ------------------------------------------------------------------------ |
| `packages/shared`    | MIT      | Field types, composite shapes, actor, schema types                       |
| `packages/server`    | AGPL-3.0 | API, MCP endpoint, workers, schema engine, database                      |
| `packages/sdk`       | MIT      | TypeScript client                                                        |
| `packages/web`       | MIT      | Optional static React app for people                                     |
| `packages/cli`       | MIT      | Browser-authenticated CLI for workspace administration                                    |
| `packages/mcp`       | MIT      | stdio bridge to the hosted MCP endpoint                                  |
| `packages/extension` | MIT      | Build-time contracts for extensions (`@retainer/extension`)              |
| `packages/runner`    | MIT      | Runs first-party extension functions and job plans in fresh processes |
| `packages/agent`     | MIT      | The workspace agent: Mastra's loop, its store, tools and the chat stream |
| `packages/voice`     | MIT      | The customer voice loop, browser audio and Twilio Media Streams transport                       |
| `plugins/retainer`   | MIT      | Claude Code plugin: the MCP server and a Stop hook that logs from chats  |
| `docker/`            | AGPL-3.0 | Dockerfile and Compose file                                              |
| `docs/`              | AGPL-3.0 | Guides, plus design records in `specs/` and `research/`                  |
| `apps/docs/`         | AGPL-3.0 | The published docs site, built from `docs/` ([guide](apps/docs/README.md)) |
| `artifacts/`         |          | Illustrated explainer pages of the main designs ([index](artifacts/README.md)) |

### Server layers

Each folder in `packages/server/src` belongs to a layer and imports only
from its own layer and the ones below it:

| Layer      | Folders                                                                                                                                                               | Holds                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Entry      | `index`, `cli`, `migrate`, `lambda`, `egress-proxy`, `extension-launcher`, `file-server`                                                                              | Starting the server, the CLI and the Lambda functions                             |
| Interfaces | `api`, `mcp`, `worker`, `operator`, `auth`, `http`, `accounts`, `egress`, `model`, `launcher`, `extension-control`, `webhooks`                                        | The ways in: REST, MCP, jobs, operators, people signing in, and handling requests |
| Admin      | `schema-engine`, `templates`, `workspaces`, `extensions`, `jobs`, `agents`, `agent-sessions`, `voice-agents`, `builds`, `automations`, `undo`                                                              | Changing a schema, creating workspaces, extensions, jobs, agents, agent sessions and feature builds |
| Features   | `views`, `dashboards`, `pages`, `whatsapp-chats`, `comments`, `retrieval`, `reads`                                                                                                  | Built on records and memory                                                       |
| Core       | `calendars`, `recordings`, `records`, `memory`, `files`, `sources`, `changes`, `whatsapp-channel`                                                                                                      | The write rules                                                                   |
| Foundation | `db`, `schema`, `caller`, `trust`, `idempotency`, `page-address`, `stable-json`, `config`, `errors`, `hostname`, `log`, `version`, `extension-runtime`, `job-runtime`, `agent-runtime`, `voice-agent-runtime`, `file-storage` | The database, runtime admission and reading a schema                              |

The schema engine sits above the records because a schema change rewrites
records and views, while records only need to read a schema: `schema` holds the
read side and `schema-engine` the write side. Events are records, so the core
folders may import each other. No other folders may form a cycle, and no files
may. `scripts/check-layers.mjs` enforces this as part of `pnpm lint`, and fails
when a new folder has no layer. It also refuses MIT packages importing server
code, and lets only `api`, `extension-control`, `operator` and `lambda` import
`model`, the proxy for extension model calls
([extensions-model-calls.md](docs/specs/extensions-model-calls.md) §3.5).
Retainer's core calls no model; the recording jobs reach the speech route
only over HTTP, through `extension-runtime/speech.ts`, the route's contract.
The workspace agent's server folders,
`agent-runtime` (tokens, the turn lease, the erasure of stored agent content)
and `agent-sessions` (the session API and runtime routes), are never imported
by the core. The agent itself runs in
`packages/agent`, outside the server, in its own `agent` function or
container, and connects to Postgres only as `retainer_mastra`, a role that
reaches the `mastra` schema and nothing else.

## 9. Stack

TypeScript on Node 26 (the extension and job runner image uses Node
24), pnpm workspaces, Hono, postgres.js with plain SQL,
Drizzle for table definitions and drizzle-kit migrations, Zod, the
official MCP TypeScript SDK, and Better Auth with its JWT, MCP and client
metadata plugins for signing people in and for OAuth (accounts mode only, in the
`accounts` folder). `jose` verifies OAuth access tokens in the API, which does not
import Better Auth. The job queue is Postgres itself (4.2), with
no queue library. No LLM SDK in the server: the model proxy forwards HTTP.
The optional web package uses Vite, React 19, TanStack Router/Query, Tailwind
CSS 4 and shadcn-style UI primitives. Static files are served by Hono at
`/app` when `RETAINER_WEB_DIR` is set; the Docker image includes the build.

PostgreSQL was tested against an alternative. In November 2026 a complete
SurrealDB backend was built on the `codex/surrealdb-v1` branch and parked without
merging. Its graph went unused on hot reads, which use stored rollups. Writes
were serialized per workspace: about 24 to 35 per second locally and a few per
second on SurrealDB Earth. Earth accepted duplicates through a unique index
defined inside a transaction. Whether SurrealDB's license allows a hosted service
is still unanswered. The branch holds the evaluation, the results and the
migration spec. If this is reopened, the deciding test is removing the shared
workspace revision record from the write path and relying on unique indexes and
per-record conflicts.

## 10. Scope

Voice agents answer phone and WhatsApp calls, WhatsApp messages and public
browser links, and Jobs can have them call someone. Phone numbers are Twilio
numbers an operator assigns by hand.

Not planned: embeddings and semantic search, and any language model in
Retainer's core (server-side extraction, generated summaries). Extensions,
jobs and the transcription of
recordings may call a model through the model proxy
(docs/specs/jobs.md, docs/specs/recording.md §6). Extensions can also
hand tasks to the workspace agent, which runs in its own process
([workspace agent spec](docs/specs/agent.md)).
Search is Postgres full-text only. A BM25 backend may come later as an
option (5.1).

Not built: matching a participant an agent logs by phone alone (4.1), typed SQL
views, per-field index automation, field type changes, inferred facts,
automatic record merges, stale-field flags, exact historical belief
snapshots, versioned re-logging of edited sources, and search or queries
across workspaces.

Erasure is not built: there is no hard delete for privacy requests, and
the operator handles one by hand in the database. It returns only for a
real request, designed from what that request needs
([remove-forget.md](docs/specs/remove-forget.md) §12). What the first
version taught:

- State what is guaranteed and what is not before building.
- Decide first whether "never store this person again" is required. A
  suppression list, its key and a workspace lock all follow from that one
  promise.
- Erase what cites the person. Do not clear whole features because they
  might hold a copy.
- Each feature that stores copies of record data (job results,
  extension state, agent chats, files) needs its own answer.

## 11. Testing

Every feature lands with its tests. Nothing is "done" until the layers
below that apply to it pass locally and in CI. Retainer has no language
model inside it, so every layer except 5 is deterministic.

| Layer                   | What it proves                                                                                                                                                               | How                                                                                                 | Runs                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------- |
| 1. Unit                 | Pure logic: the field-winner rules (2), schema validate/diff/classify (3), identifier normalization (emails, E.164 phones), value validation                                 | Vitest, no database                                                                                 | With CI enabled        |
| 2. Database integration | Rules only Postgres can prove: concurrent creates with one email make one record, per-record locking, unique claims, row-level security between workspaces, merges           | Vitest against real Postgres; each test file gets a fresh database                                  | With CI enabled        |
| 3. API                  | Every REST route: auth, scopes, validation errors, response shapes                                                                                                           | The Hono app called in-process against a real database                                              | With CI enabled        |
| 4. Agent scenarios      | End-to-end flows as an agent sees them: apply a template, create a person, update by `match`, log an event and cite it, review a conflict, search, get context               | The MCP client, directly and through the stdio bridge, and REST, against the app and real Postgres  | With CI enabled        |
| 5. Live agent           | Whether a real agent understands the tools and follows the workflow in 4.1: names, descriptions, error messages, what it chooses to write from a sample conversation         | A separate Claude Code or Codex session connected to Retainer's MCP endpoint, given realistic tasks | By hand, per milestone |

Browser tests use Playwright against the built app and real Postgres, with a
fresh database cloned from a migrated template per test. Run `pnpm build`
then `pnpm test:web`; CI runs these beside the other layers, in parallel,
split across two runners with Playwright's `--shard`.
CI runs the Jobs worker and runner acceptance flows with Docker Compose
(`pnpm test:jobs:compose`). The other Docker tests (the extension sandbox, and
Compose tests for extensions, file storage with recording, Pages, the workspace
agent and voice) run locally with `pnpm test:docker` and during releases.

### Rules

- **Fresh database per test file.** Migrations run once into a template
  database; each test file clones it (`CREATE DATABASE … TEMPLATE …`) and
  drops it after. Files never share rows, so they run in parallel without
  flaking. Browser tests clone one per test.
- **Real Postgres, never a mock,** for anything that touches the database.
  Locking, row-level security and unique constraints are the point of
  layers 2 and 3.
- **Concurrency is tested, not assumed.** Every rule in 2 that says
  "serialized", "atomic" or "idempotent" gets a test that runs the
  competing operations at the same time.
- **Scenarios follow the docs.** Each scenario in layer 4 matches a flow
  described here, so a change to the design shows up as a failing scenario.

### CI

The CI workflow runs for changes beyond Markdown, `artifacts/` and the research,
experiment and TLA+ folders in `docs/`. The docs site has its own workflow. On a
PR, its jobs wait for the `ci:go` label. Review bots can run before that label,
and the separate CI Gate blocks the PR until it is present. On a push to `main`,
the jobs run without the label. Lint and typecheck, layers 1–4, and browser
tests run as parallel jobs, with Postgres as a service container, beside the
Jobs Compose test. Pushing a `v*` (server) or `npm-v*` (packages) tag runs the
release workflow, which reruns CI with the Docker tests before publishing
(docs/releasing.md). CI needs no API keys: tests fake the model provider at the
HTTP boundary.

PRs changing database migrations also run an advisory [migration compatibility
check](docs/migration-compatibility.md): old server tests on the new schema, with
an explicit machine-readable verdict. Breaking migrations remain allowed.
