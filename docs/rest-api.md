# REST API

Use `/v1` for MCP capabilities and human review operations. The [TypeScript SDK](sdk.mdx) wraps the API.

## Authentication

Send an API key as a bearer token:

```sh
curl https://retainer.tamloot.cc/v1/me -H "Authorization: Bearer rtn_…"
```

The key sets the workspace and write actor. See [Self-hosting](self-hosting.md#workspaces-and-api-keys) for scopes and actor types.

The web app uses a session cookie (`POST` and `DELETE /auth/session`). Cookie writes require `X-Retainer-Client: web` and the configured origin. A bearer header takes precedence.

### Accounts mode

In [accounts mode](self-hosting.md#accounts-mode), sign in with Google, Microsoft, or a passkey. A session reaches every workspace where you have a role. Select one by ID.

```http
X-Retainer-Workspace: 0b9a3c52-1f4e-4d2a-9a43-7f3c2e8d1a10
```

A missing workspace header returns `400`. Unknown or inaccessible workspaces return `404`. Your role sets scopes and writes use your `user` actor. Bearer requests can omit the header. A workspace that differs from the key returns `400`. Accounts mode has no `/auth/session`.

`/account` holds the routes the web app uses for people: signing in
(`/account/auth/…`), the person and where they have access (`GET /account`),
workspaces, members, invitations, API keys and connected apps. They take only
a session cookie and refuse an API key or an OAuth token, so no agent
credential can create a key, add a member or create a workspace. The one
exception is `GET /account/providers`, which needs no session: it tells the
sign-in page which providers are on, as `{ "providers": ["google", "microsoft"] }`.
`GET /account` includes the same `providers`.

An organization owner or admin can call `DELETE /account/workspaces/:id` with `{ "name": "…" }`. Access, keys, and connected apps stop immediately. Requests return `404`. Data is erased after 7 days. Until then, restore it with `retainer-ops workspace restore`.

### OAuth

In accounts mode, apps such as Claude's web app can connect to `/mcp` over
OAuth instead of with a key: the person signs in, picks a workspace and
allows the app (see [Connecting agents](agents.md#connecting-claudes-web-app-over-oauth)).
`/mcp` without a credential answers `401` with a `WWW-Authenticate` header
naming the resource metadata,
`/.well-known/oauth-protected-resource/mcp`, which points to the
authorization server under `/account/auth`. OAuth access tokens work on
`/mcp` only, not on `/v1`.

`/mcp/w/<workspace ID>` is the same MCP server pinned to one workspace. It is
an OAuth resource of its own, with its metadata at
`/.well-known/oauth-protected-resource/mcp/w/<workspace ID>`: signing in
through it offers only that workspace, its tokens work only there, and an API
key for another workspace gets `400 wrong_workspace`.

The token names the workspace, and on every request Retainer checks that the
connection still exists and what the person's role is now. The app gets the
scopes it asked for that the role allows, never `admin`, and writes as an
`agent` actor named after both, such as "Claude for Dana Cohen". Removing the
person, lowering their role, disconnecting the app or deleting the workspace
applies at the app's next request.

## Rate limits

Retainer counts `/v1` and `/mcp` requests across all keys and connections per workspace. Accounts mode defaults to 600 per minute. Key mode has no cap unless you set `RETAINER_RATE_LIMIT_PER_MINUTE`. On `429 rate_limited`, wait the seconds in `Retry-After` or `details.retryAfter`.

## Errors

Errors are JSON with a stable `code`, a readable `message`, and sometimes
`details` naming the field and the allowed values or expected format:

```json
{ "error": { "code": "stale_write", "message": "the record changed since expectedUpdatedAt", "details": { … } } }
```

| Status | Typical codes and meaning                                                                                                                                                                          |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid_request`: the body or a filter does not have the expected shape                                                                                                                           |
| 401    | Missing, unknown or revoked key, or an OAuth token whose connection was removed                                                                                                                    |
| 403    | The key lacks the scope, or the action needs a `user` actor                                                                                                                                        |
| 404    | Not found in this workspace (other workspaces' IDs are reported as not found too)                                                                                                                  |
| 409    | A conflict: a unique value another record holds, or something already decided or retracted; `limit_reached` when an organization's quota is full                                                   |
| 412    | `stale_write`: the record changed since `expectedUpdatedAt`                                                                                                                                        |
| 422    | `invalid_values`: field values fail validation (`details.errors` lists each); `invalid_filter`; `invalid_aggregate` (`details.field`, `details.allowed`); `invalid_view`; `idempotency_key_reused` |
| 429    | `rate_limited`: the workspace made too many requests this minute; wait `Retry-After` seconds                                                                                                       |
| 503    | The database is unreachable, or `timeout`: a database query ran past 25 seconds and was stopped                                                                                                    |

`unique_conflict` also lists the field in `details.errors`,
in the same shape as `invalid_values`, so a client can show every per-field
error the same way.

## Pagination

Pass `limit` and `cursor` to list routes. Stop when `nextCursor` is `null`.

- `GET /v1/review` takes `pendingAssertionsCursor`, `unresolvedParticipantsCursor`, `mergeSuggestionsCursor`, `deletionRequestsCursor`, and `jobQuestionsCursor`. It returns `nextCursors` and `totals` per collection.
- `GET /v1/events/:id/claims` takes separate `assertionsCursor` and `factsCursor` values.

## Idempotency

Use an `Idempotency-Key` of 1–200 characters for record creation, `remember`, merges, and comment writes. A retry with the same body returns the original response. A different body returns `422 idempotency_key_reused`.

Event retries use `(channel, externalId)`. Keep `type`, `occurredAt`, title, summary, and `fields` identical. A match returns `200` and `created: false`, and lists new participants or `about` links in `added`.

To resolve a `no_match` or `phone_only` participant, keep its handle and role and supply the new person’s `recordId`, or retry the email once it has a unique claim. A match keeps its original ID and position and appears in `added.participants.matched`. For ambiguous rows, supply a `recordId` from the current candidates. Leave `deleted_record` rows for human review. `POST /v1/events/:id/links` works the same way.

A standalone app fetches its plan from `GET /v1/extensions/:id/bindings`
with its installation credential. Record and event writes use a `bindings`
object with `bindings_revision`, the destination's `objectId`, and
`fieldIds` keyed by each written field's API name. Event title and summary
stay top-level. Adding links and deleting records or events need the
destination ID and revision, with an empty `fieldIds` object. The API returns
`409 binding_unavailable` if the app has no approved destination or the write
doesn't match its current plan.
Nothing is removed by logging again; a different payload is a 409 `event_conflict`, and the
identity of a deleted event is a 409 `event_retracted`.

## Routes

See the [generated API reference](api/index.mdx) for schemas and examples.

| Route                                               | Scope            | Purpose                                                              |
| --------------------------------------------------- | ---------------- | -------------------------------------------------------------------- |
| `GET /health`                                       | none             | Server version and database status (503 when the database is down)   |
| `GET /v1/me`                                        | any              | The caller's workspace, actor and scopes                             |
| `GET /v1/schema`                                    | `read`           | The workspace schema, or with `?objects=person,company` only those   |
| `GET /v1/agent-briefing`                            | `read`           | What agents are told: MCP instructions, tools and guides             |
| `POST /v1/schema/changes`                           | `schema:write`   | Request a schema change (applied, or proposed for approval)          |
| `GET /v1/schema/changes` · `/:id`                   | `read`           | Change history, or one change                                        |
| `POST /v1/schema/changes/:id/approve` · `/reject`   | `admin`, user    | Decide a proposed change                                             |
| `GET /v1/templates`                                 | `read`           | Templates and what each adds                                         |
| `POST /v1/templates/:name/apply`                    | `schema:write`   | Apply a template                                                     |
| `POST /v1/objects/:object/records`                  | `write`          | Create a record                                                      |
| `POST /v1/objects/:object/upsert`                   | `write`          | Update or create a record found by `id` or `match`, with `ifMissing` |
| `POST /v1/objects/:object/query`                    | `read`           | Filter, sort and page records of one object                          |
| `POST /v1/objects/:object/aggregate`                | `read`           | Count, and per-field totals over, the records a filter matches       |
| `GET` · `POST /v1/dashboards`                      | `read` · `write` | List visible dashboards or save a validated program                 |
| `GET` · `PATCH` · `DELETE /v1/dashboards/:id`       | `read` · `write` | Read, update or delete a dashboard                                  |
| `GET` · `POST /v1/pages`                            | `read` · `write` | List [pages](pages.md) (`?record=` for those that fit it), or make one |
| `GET` · `PATCH` · `DELETE /v1/pages/:id`            | `read` · `write` | Read, edit or delete a page; `?include=source` adds its HTML        |
| `POST /v1/pages/:id/preview`                        | `read`           | A 15-minute preview address that saves nothing                      |
| `POST /v1/pages/:id/publish` · `/use-version` · `/unpublish` · `/restore` | `write`          | Publish the draft, go back a version, pause every link, or restore a deleted page |
| `POST /v1/pages/:id/share`                          | `write`          | The permanent address for a page, or for a page and a record        |
| `GET /v1/pages/:id/links`                           | `read`           | List a page's links, without addresses                              |
| `POST /v1/page-links/:id/stop`                      | `write`          | Close a link for good                                               |
| `GET /v1/page-submissions` · `/:id`                 | `read`           | What visitors answered                                               |
| `DELETE /v1/page-submissions/:id` · `POST …/restore` | `write`         | Delete answers, or restore them within 30 days                       |
| `GET /v1/whatsapp-chats`                            | `read`           | [WhatsApp chats](specs/whatsapp-page-v0.md), newest first; `?search=`, `?object=`, `?unmatched=true`, `?record=`, `?number=`, cursor |
| `GET /v1/whatsapp-chats/:id`                        | `read`           | One chat and its messages, newest first, by cursor                   |
| `GET` · `PUT /v1/whatsapp-chats/page`               | `read` · `admin` | Whether the WhatsApp page is on, or turn it on or off                |
| `POST /v1/undo/:id`                                 | `write`          | Undo a change to a view, dashboard or automation, with `undo.id` from its result |
| `GET` · `POST /v1/objects/:object/views`            | `read` · `write` | List the saved views the caller can see, or save one                 |
| `GET` · `PATCH` · `DELETE /v1/views/:id`            | `read` · `write` | Read, change or delete a saved view                                  |
| `GET /v1/records/:id`                               | `read`           | One record; `?include=provenance,relationReferences,memberReferences,counts` |
| `GET /v1/members`                                   | `read`           | Who a member field can hold; `?search=`, `?former=true`, `?object=`, cursor |
| `GET /v1/members/:id/assignments`                   | `read`           | How many live records each member field assigns to someone           |
| `GET /v1/assigned`                                  | `read`, person   | What others assigned to you in the last 14 days                      |
| `PATCH /v1/records/:id`                             | `write`          | Update fields; optional `source` and `expectedUpdatedAt`             |
| `GET /v1/records/:id/delete-impact`                 | `read`           | What a delete would take with it through cascades, counted by object |
| `POST /v1/records/delete-impact`                    | `read`           | The same for `{ "ids": [...] }` (at most 200) deleted together       |
| `DELETE /v1/records/:id`                            | `write`          | Soft-delete a record; for events, also retract what cites them       |
| `GET /v1/records/:id/assertions`                    | `read`           | Per-field history; `?field=`                                         |
| `GET /v1/records/:id/activity`                      | `read`           | Combined record activity, newest first. Filter by `types`, `channel`, `fields` or `q` and page with `cursor`. Team comments and Job outcomes stay outside the evidence timeline. |
| `GET /v1/records/:id/events`                        | `read`           | Event history with rollups and `via`. Filter by `link` or `channel`. Use `include=channels` on the first unfiltered page for all sources.   |
| `GET` · `POST /v1/records/:id/facts`                | `read` · `write` | List facts, or `remember` one                                        |
| `DELETE /v1/facts/:id`                              | `write`          | Retract a fact                                                       |
| `GET` · `POST /v1/records/:id/comments`             | `read` · `write` | List comments, newest first, or add one; adding needs a `user` actor |
| `PATCH` · `DELETE /v1/comments/:id`                 | `write`          | Edit (author only), or delete (author, or a `user` with `admin`)     |
| `GET /v1/records/:id/context`                       | `read`           | Context pack; `?tokenBudget=` (default 2000, at most 16000)          |
| `GET /v1/records/:id/timeline`                      | `read`           | Events, field values and facts, newest first; filters, cursor        |
| `POST /v1/records/:id/merge`                        | `write`, user    | Merge `recordId` into this record                                    |
| `POST /v1/events`                                   | `write`          | Log an event; returns matched and unmatched participants             |
| `POST /v1/events/query`                             | `read`           | Filter, sort and page events of every event type at once             |
| `POST /v1/events/move`                              | `admin`, user    | Move events to another event type; `schema:write` for a dry run      |
| `GET` · `DELETE /v1/events/:id`                     | `read` · `write` | Read an event, or delete it and retract what cites it                |
| `POST /v1/events/:id/correction`                    | `admin`, user    | Correct or restore a synced event’s title or summary                |
| `POST /v1/events/:id/links`                         | `write`          | Add participants and `about` records; idempotent                     |
| `DELETE /v1/events/:id/participants/:participantId` | `write`, user    | Remove one participant                                               |
| `DELETE /v1/events/:id/about/:recordId`             | `write`, user    | Remove a record from the event's `about` list                        |
| `GET /v1/events/:id/claims`                         | `read`           | Assertions and facts citing an event; `?own=false` omits its own     |
| `GET /v1/events/:id/content`                        | `read`           | An event's full text, or its thread's, five parts a page (`?after=`) |
| `POST /v1/search`                                   | `read`           | Keyword search across records, events and facts                      |
| `GET /v1/review`                                    | `read`           | Pending values, merge suggestions, unresolved participants, agent questions           |
| `GET /v1/assertions/:id`                            | `read`           | One assertion with its review state                                  |
| `POST /v1/assertions/:id/accept` · `/reject`        | `write`, user    | Decide a pending value                                               |
| `POST /v1/review/merges/:id/merge`                   | `write`, user    | Accept a merge suggestion and choose the surviving record            |
| `POST /v1/review/merges/:id/dismiss`                 | `write`, user    | Dismiss a merge suggestion                                           |
| `GET /v1/recordings/config` · `/settings`         | `read`           | What the server supports for recordings; the workspace's settings   |
| `PUT /v1/recordings/settings`                       | `admin`          | Set recording, retention and AI notes mappings                       |
| `POST /v1/recordings/settings/notes-plan`           | `admin`          | Read effective notes fields, override choices and company fields      |
| `GET /v1/recordings/:id/notes`                      | `read`           | Read notes and newly created people for a visible recording          |
| `POST` · `GET /v1/recordings`                       | `write` · `read` | Start one, or list yours (`?all=true` admin, `?outstanding=true`)    |
| `POST /v1/recordings/:id/parts` · `/seal`           | `write`          | An upload address for one part; fix the parts and the duration       |
| `POST /v1/recordings/:id/finish` · `/retry` · `/log` | `write`         | Finish now, Try again, Add without text                              |
| `DELETE /v1/recordings/:id` · `/audio`              | `write`          | Discard before the event exists; erase only the audio after          |
| `GET /v1/recordings/:id` · `/transcript`            | `read`           | One recording; its whole transcript in turns, paged                  |
| `POST /v1/recordings/:id/playback` · `/transcribe`  | `read` · `write` | An address to play the audio; transcribe one logged without text     |
| `PUT /v1/recordings/:id/speakers`                   | `write`          | Name the speakers                                                    |
| `POST /v1/calendar/query`                           | `read`           | Workspace meetings and members' calendar entries in a date range    |
| `GET /v1/calendar/sources` · `PUT` `/:id`           | `read` · `write` | Your connected calendars, or choose which of one's calendars sync    |
| `GET /v1/records/:id/calendar`                      | `read`           | A record's past and upcoming meetings; `?limit=`, cursor            |
| `GET /v1/voice-agents` · `/:id`                     | `read`           | Voice agents, or one with its versions and proposals                 |
| `POST /v1/voice-agents/:id/publish`                 | `admin`          | Publish a proposal (`{ proposalId }`)                                |
| `POST /v1/voice-agents/:id/pause`                   | `admin`          | Pause or resume an agent (`{ paused }`)                              |
| `POST /v1/voice-agents/:id/lines`                   | `admin`          | Add a public web link                                                |
| `DELETE /v1/voice-agents/:id/lines/:lineId`         | `admin`          | Remove a public web link                                             |
| `GET /v1/customer-conversations`                    | `read`           | Customer conversations, newest first; `?agentId=`, cursor           |
| `GET /v1/customer-conversations/:id`                | `read`           | One conversation: what the agent knew, said and did                  |

"user" means the key's actor must be a `user`; agents get 403 even with the
scope. Request and response shapes are exported as TypeScript types from
`@retainer/shared`, and [ARCHITECTURE.md section 6](../ARCHITECTURE.md#6-interfaces)
shows annotated examples.

Recordings ([recording spec](specs/recording.md)) upload audio as parts
straight to file storage: start, ask for each part's address and `PUT` its
bytes there, then seal with the full list. The server joins the parts,
writes out the text when a speech key is set, and logs one event; the
event's details then carry `recording`, and its full text is the
transcript. The routes need file storage (`503 recording_unavailable`
without it) and Recording turned on in the workspace.

Voice agents ([voice agents spec](specs/voice-agents.md)) are
built as drafts (see [Prepared builds](#prepared-builds)) and published by
an admin. Phone numbers are assigned by the server operator. Trying a draft
by typing or by voice takes the browser session. A conversation is logged
as one event with its transcript once it ends. Reading one by ID also returns
the brief the agent was given, its actions with their inputs and results, and
a call's trace. Deleting the event hides that content here too.

`POST /v1/search` takes `{ "query": "Dana", "limit": 10 }` and returns
separately ranked `records`, `facts` and `events`. `limit` applies to each category
(at most 50). Search UIs can add `"includeContext": true` to receive a compact
`detail` on record hits (the first available primary email, phone or website from
active searchable fields) and a `references` map of visible records named by facts
and events. Without that option, the response shape is unchanged.

`POST /v1/objects/:object/aggregate` takes the same `filter` and `search` as
a query, plus `aggregates: [{ "field": "amount", "op": "sum" }]` (at most 50),
and returns `{ "total": 42, "values": [{ "field", "op", "value" }] }`. The
operations are `countEmpty`, `countNotEmpty`, `percentEmpty`,
`percentNotEmpty`, `countUnique`, `sum`, `avg`, `min` and `max`;
`aggregateOps(field)` in `@retainer/shared` says which a field supports.
Money totals are `{ amountMicros, currency }`, or `null` with
`"mixedCurrencies": true` when the matching records use several currencies.
Each aggregate can include an `as` alias, which the result echoes. A
`groupBy` returns `groups: [{ "value", "label", "total", "values" }]`. It
accepts a filterable select, date, date-time, single relation or single member field, or a
built-in timestamp such as `createdAt` or an event's `occurredAt`. On events it
also accepts `channel`, which lists their sources: filter by a group's `value`,
and show its `label`, which names an extension. Use
`/v1/objects/event/aggregate` to aggregate across event types. Date groups use
the workspace time zone and fill empty periods. `granularity` accepts
`day`, `week` (starting Monday), `month` (default), `quarter` or `year`.
Date, relation and channel groupings default to 50 groups, and a select grouping
returns every option; `limit` accepts up to 200. `tooManyGroups` marks
truncation. Date groups keep the latest periods, and select, relation
or channel groups keep the largest groups. Missing values have the label “No value”.
Member groups come by name with a `memberStatus`: current members, then people
who left and still hold matching records, then “No one”. They keep up to 200
groups by default.

Every filter value is checked against its column or field before it
reaches the database: `id` takes a record ID, `createdAt`, `updatedAt` and
`occurredAt` an ISO 8601 time with a UTC offset, relation fields record IDs,
and dates and times years 0001 to 9999. A malformed value, including one
element of an `in` list, is 422 `invalid_filter` with `details.field`.

A dashboard is a live OpenUI Lang program. Create it with `name`, `program`,
optional `visibility` (default `private`), and optional `chatId` for an open
chat you own. The list omits programs and can filter by `?chatId=` for a chat
you own. A dashboard read includes the current program and any `issues` from
removed objects, fields or options. A `PATCH` can change its name, program,
position or chat association. The creator can change visibility. Send the
last `updatedAt` in `expectedUpdatedAt`. A concurrent edit returns
`409 dashboard_changed`. See the [dashboards spec](specs/dashboards.md).

A page is HTML that people outside the workspace open from a link. `PATCH`
and `publish` take the `revision` you read; a newer draft returns
`409 page_changed`. Publishing, creating a link and `include=url` need a
person, or an agent the person trusts (`403 trust_required` otherwise).
Without `RETAINER_PAGES_ORIGIN`, preview, publish and link creation return
`422 pages_not_configured`; drafts and saved answers keep working. See the
[Pages guide](pages.md) and the [interface](specs/pages-interface.md).

A saved view is a named filter, sort and column set for one object, shown
as a `table`, a `board` (needs `groupBy`, a select, single relation or single member) or a
`calendar` (needs `dateField`, a date or date-time field):

```json
{
  "name": "Pipeline",
  "description": "Deals for the weekly pipeline review",
  "kind": "board",
  "groupBy": "stage",
  "filter": { "amount": { "gte": 10000000000 } },
  "sort": [{ "field": "closeDate", "direction": "asc" }],
  "columns": { "order": ["name", "amount"], "aggregates": { "amount": "sum" } },
  "hiddenGroups": ["lost"],
  "groupAggregate": { "field": "amount", "op": "sum" },
  "visibility": "workspace"
}
```

Fields are named as in the schema. Tables can also group by select, single
relation or date, including `createdAt`, `updatedAt`, and an event's
`occurredAt`. `granularity` sets a date group's period (`day`, `week`,
`month`, `quarter`, `year`). `groupOrder` takes `default`, `asc`, or
`desc`. `hideEmptyGroups` applies to select groupings. `hiddenGroups`
contains stored option values, record IDs, period starts, or `null` for
the empty group. `description` is optional and limited to 500 characters.
`search` saves up to 200 characters of full-text keywords.

`PATCH` changes only the keys sent. Pass `null` to clear a setting and
`expectedUpdatedAt` to get `409 view_changed` when the view has changed.
Private views are writable by their creator. The creator and agents acting
for them can read and run the view. Only the creator can change its
visibility. A schema repair that removes a setting is reported in `issues`
on the view until it is saved again.

`POST /v1/objects/:object/views/check` validates a draft and counts matching
records. Send the create body without `visibility` or `position`, or a
patch with `view` naming the saved view. `POST /v1/views/check` also takes
that edit form, or a new draft with `object`. The result reports `ok` and
`problems`, plus `count`, normalized preview settings, and any groups
when validation succeeds. Checking a draft makes no write.

The query and aggregate routes accept `view` as a saved view ID on that
object. The saved filter and search both apply alongside any additional
filter or search. An explicit `sort`, `groupBy` or `aggregates` overrides
the saved counterpart. Hidden groups do not change which records match.
Outstanding repair issues are returned with query and aggregate results.
For a grouped list, the aggregate route takes `viewGroups: { hidden? }`
and returns per-group `match` conditions, including a paginatable Other
or Earlier group past the limit. Pass the condition as `groupMatch` to
the query route to read exactly that section.

Date filters take `within` with named periods such as `this_quarter`
and rolling periods such as `{ "last": 30, "unit": "day" }`.
Comparisons can use a relative day, for example `{ "lt": "today" }` or
`{ "lt": { "ago": 30, "unit": "day" } }`. Periods and relative days
resolve at query time in the workspace time zone, UTC when unset.


Events are records of event types (`class: "event"` in `GET /v1/schema`):
`conversation` (meetings, calls, emails and chats, told apart by its
`medium` field), and any type the workspace adds. `channel` is
where an event came from (the source system or account) and is part of its
identity; `medium` is what kind of conversation it was, and can be corrected
later like any field.
They are logged with `POST /v1/events` and never created through
`POST /v1/objects/:object/records` (422 `use_log_event`), but an existing
event logged directly can be corrected like any record. Synced events use the
correction endpoint below. Query events with
`POST /v1/objects/:object/query` on their type, which also filters and
sorts by the built-in `occurredAt`, `channel` and `externalId`, and takes
`linked`: the events attached to one record, as a participant, `about` it,
or through one of the event type's own relation fields, narrowed by `link`
(`participant`, `about` or `field`). Merged record IDs resolve to their
survivor. An event's participants and `about` name entities
only: an event in `about`, or the event itself, is a 422 `invalid_link`, and
an event as a participant a 422 `invalid_participants`. Links to events made
before this rule still read and can be removed.

In the web app, workspace admins can open the current synced event and
select **Correct synced event**. For API clients, use the current event ID with
`POST /v1/events/:id/correction`, the MCP tool `correct_synced_event`, or
`retainer event correct <event> --file correction.json`. An agent needs an admin who
turned on **Can act for me**, or an elevated CLI. Supply a JSON object with `title`, `summary`, or both. Tamloot imports
AI notes into `summary`. Omit a field to keep it as it is, or pass `null` to
restore the current source value for that field. Submitting the current source
value also clears a correction. A superseded event ID returns
409 `source_superseded` and includes the current event ID when one exists.

The correction is attributed to the admin and continues to apply if the
integration imports another version. Original values remain in assertion
history. The correction updates the event in search and context. Existing
records and facts derived from the event may need individual updates.

Comments are plain text people write on any record, entity or event. Only a
key whose actor is a `user` can add one; any other gets 403, whatever its
scopes. A comment is never evidence: it can't be a `source`, and it isn't in
timelines, event lists or context packs. Merges move comments to the
survivor.

```json
// POST /v1/records/rec_5a1…/comments
{ "body": "Their procurement moves slowly. Loop in legal early." }
// 201
{
  "id": "…",
  "record": "rec_5a1…",
  "body": "Their procurement moves slowly. Loop in legal early.",
  "author": { "type": "user", "id": "dana" },
  "createdAt": "2026-11-06T09:00:00.000Z",
  "updatedAt": "2026-11-06T09:00:00.000Z",
  "editedAt": null
}
```

`GET /v1/records/:id/comments` returns `{ record, items, total, nextCursor }`.

```json
{
  "linked": { "record": "rec_5a1…", "link": "participant" },
  "filter": { "occurredAt": { "gte": "2026-10-01T00:00:00Z" } },
  "sort": [{ "field": "occurredAt", "direction": "desc" }]
}
```

`POST /v1/events/query` (also `POST /v1/objects/event/query`) takes the same
body and returns events of every event type in one page, newest first
unless `sort` says otherwise. Its filters and sorts take only what every
event type shares: `occurredAt`, `channel`, `externalId`, `id`, `createdAt`
and `updatedAt`. Filters also take `type` (event type API names, with
`eq`, `neq` or `in`); it is not a sort. `search` matches the events' searchable text, such as their title and
summary, and `linked` works as above; rollups are not included. A type's own
fields, such as `medium`, come back on each event but are filterable only
with that type's own query. Each event carries `type` beside its fields and
`event` details, and `include: ["relationReferences"]` adds labels for
relation values, participants and `about` records. `memberReferences` adds
`members`: the name and status of every member the records' member fields hold.

```json
{
  "filter": { "type": { "in": ["conversation", "payment"] }, "channel": "gmail" },
  "linked": { "record": "rec_5a1…" },
  "include": ["relationReferences"]
}
```

### Moving events to another type

`POST /v1/events/move` changes the type of logged events, for example every
`meeting` to `conversation`. Each event keeps its ID, its `occurredAt`,
`channel` and `externalId`, its participants and `about` records, and every
value and fact that cites it, so nothing is retracted and its source is still
deduplicated against it. Deleting and re-logging, by contrast, retracts what
cites the events and blocks their identity for good.

```json
{
  "from": "meeting",
  "to": "conversation",
  "fields": { "agenda": "topic" },
  "drop": ["recordingId"],
  "defaults": { "medium": "meeting" },
  "dryRun": true
}
```

- `events` (optional, at most 1000) moves only those events, which must all
  be live events of `from`; without it, every live event of `from` moves, in
  one transaction: all of them or none.
- Fields map by name; `title` and `summary` always map to the target's.
  `fields` maps source fields named differently. A field moves only to one of
  the same type, and its values must fit: an option the target lacks, or a
  relation to a record the target field cannot point at, is refused.
- Values the target has nowhere to keep are refused with 422
  `unmapped_fields`, whose `details.fields` lists each source field, the
  reason, and how many events and assertions hold values for it. Map it with
  `fields`, or list it in `drop` to delete those values; nothing is dropped
  unless named.
- `defaults` sets target fields on the moved events that have no value for
  them, as the event's own initial value (citing the event, observed when it
  happened). A later log of the same source with that value then matches the
  moved event, as a retry would. A required target field with no value on
  some moved event is 422 `invalid_values`; give it in `defaults`.
- Records whose relation values point at the events through an active field
  that cannot point at the target type make it 409 `referenced_by_relations`,
  listing the fields with the records holding such a value (`records`) and
  those holding it now (`current`). Earlier, superseded values count too,
  since retracting the claim that replaced one would restore it. Clear the
  current values; if earlier ones remain, replace the field with one that can
  point at both types. A deleted field never blocks a move.
- Moving into or out of a hidden type is impossible: it resolves as not
  found, as everywhere.

Moving needs a `user` key with the `admin` scope, like approving a schema
change: an agent's key is not a person's approval, whatever its scope. With
`"dryRun": true` it needs `schema:write`, runs the same checks and the same
move, rolls back, and returns what would have happened. The move holds the
workspace's schema lock, so other writes wait for it.

The response lists what happened:

```json
{
  "id": "…",
  "dryRun": false,
  "from": "meeting",
  "to": "conversation",
  "eventIds": ["…"],
  "fields": [
    { "from": "title", "to": "title", "events": 85 },
    { "from": "agenda", "to": "topic", "events": 12 }
  ],
  "dropped": [{ "field": "recordingId", "events": 40, "assertions": 40 }],
  "defaults": [{ "field": "medium", "events": 85 }]
}
```

`id` names the move's entry in the workspace's move log (who moved which
events, with the field mapping; never values). It is `null` for a dry run, or
when `from` had no live events.

## Prepared builds

Prepare a dashboard, view or voice agent through REST or
`prepare_build`. New
web and CLI chats use the same draft service. In accounts mode the preparing
credential must reach a verified person. In key mode a standalone link can
be reviewed by a user browser key for the same workspace.

| Method | Path | Scope | Result |
| --- | --- | --- | --- |
| POST | `/v1/builds` | read | Check and store the draft, returning its ID, expiry, summary, and review link or path |
| GET | `/v1/builds/:id/status` | read | Pending, expired, or kept, with the accessible receipt |
| GET | `/v1/builds/:id` | read | Current preview, allowed actions, expiry or keep receipt |
| POST | `/v1/builds/:id/keep` | write | Receipt for the chosen draft and action |

Preparation takes `{ feature, definition, target?, revisesDraftId? }`.
`feature` selects the definition (dashboard name and program, view settings,
or a voice agent definition).
A voice agent also needs `write`; a CLI login needs an editor or admin
role, with no elevation.
An edit target carries the ID and `expectedUpdatedAt` for a dashboard or
view, or `expectedVersionId` for a voice agent. A failed check returns `{ ok: false, problems }`. Status
requires the original preparing actor in the same review scope.

Preview and keep take the browser session. The keep body contains only
`{ "action": "pin" }`, with `save_view`, `update`, `save_as_new` and
`propose` also supported when offered by the preview. The saved ID and
expected revision come from the stored draft. The same action retried on
the same draft returns its receipt. A differing action or series revision
returns `409 build_kept`. Drafts outside the reviewer's scope return 404.
Keeping expires after seven days.
The receipt identifies the saved item and revision when the reviewer can
read it. Voice agent receipts identify the proposed version
and leave approval to an admin, on the agent's page.

### Record action review

`POST /v1/record-actions` with `read` takes
`{ kind: "merge", recordId, mergedId }`. The `recordId` identifies the
survivor. The response includes the exact targets, revisions, impact, and a
review link or path. The web app sends the reviewed IDs and revisions to
`POST /v1/record-actions/confirm` with a writable user browser session.
The transaction rejects changed targets. Existing authorized single-record
direct delete and merge routes remain available to their eligible callers.
`POST /v1/records/delete-impact` estimates bulk impact. Public workspace
surfaces offer bulk preview only.

### Deletion requests

`POST /v1/deletion-requests` with `read` takes `{ recordIds, reason }` for
1–200 live records. Nothing is deleted: the request waits in the Review
inbox (`deletionRequests` in `GET /v1/review`) and the response has its
`id`, the records, the related records that would go with them (including the
remaining messages in an event thread), a `fingerprint`, and a review link or
path. `GET /v1/deletion-requests/:id` returns the same request as it stands now; `changed` is true when the
records or the affected set differ from when it was filed.

A person with write access decides in a browser session:
`POST /v1/deletion-requests/:id/approve` with the `fingerprint` they saw, or
`/decline`. Approval deletes every record or none. It returns
`409 record_changed` if anything changed since that read, and
`409 not_pending` if the request was already decided. Requests don't
expire. One whose records are all gone leaves the inbox.

### Workspace destinations

`GET /v1/schema` includes `workspaceBindings.requirements` and
`workspaceBindings.current`. The current destinations include stable IDs and
API names, or are `null` until declared. Include `workspaceBindings` in
`POST /v1/schema/changes` to choose a contact entity and a conversation
event. Refer to the types and fields by their names in the resulting schema.
Use `operations: []` to bind existing types without changing them.
[Workspace schema contract](specs/minimal-workspace-schema.md)

### Recording notes

The recording settings response includes `notes` when the server can run
notes. The workspace bindings set the default conversation type, notes
field, and guest contact type. An admin can set `notes.enabled`,
`notes.instructions`, opt into `notes.createGuests`, and select a
`notes.guestCompany` field ID or clear it with `null`. Use `notes.fields`
to map a published voice agent's other event type ID to an optional text
field ID, or clear its override with `null`. The plan route lists effective
destinations and available fields. Saving changes recording settings only.

`/recordings/settings` reports the saved recording switch. Use
`/recordings/config` to check whether new recordings are enabled and supported.

Recording reads report `aiNotes.status` (off, pending, ready, or failed) and
`aiNotes.error` on failure. When ready, the owner also sees `aiNotes.text` in
the single-recording response. Anyone with read access to the live event can read
its notes from the recording's notes route. The transcript route continues
to return timed turns and speaker names.

## Agents

Agents work on assignments by themselves, over email, WhatsApp and the phone ([Agents guide](guides/agents.md)). The routes exist
only where the server sets `RETAINER_AGENTS=true`. Changes need a member, or a connection
that member lets act for them (`403 trust_required`, whose `details.url` is the page where the
member does it). Without that trust a connection can still create, change and test its member's
own drafts. Lists take `?limit=` (up to 200) and
`?cursor=`. Bodies are the schemas in `@retainer/shared` (`createAgentSchema` and the ones beside it).

| Route                                                   | Scope   | What it does                                                    |
| ------------------------------------------------------- | ------- | --------------------------------------------------------------- |
| `GET /v1/agents` · `/:id`                               | `read`  | Agents, or one with the definition that runs. `?objectType=` (an ID or API name) lists those with a start button on that type |
| `POST /v1/agents`                                       | `write` | Create a draft (`{ name, description?, definition }`)           |
| `POST /v1/agents/:id/versions`                          | `write` | Save a new version and run it; `undo.versionId` is the one before |
| `POST /v1/agents/:id/versions/:versionId/restore`       | `write` | Run an earlier version again                                    |
| `POST /v1/agents/:id/state`                             | `write` | Turn on, pause or archive (`{ state: "on" }`, `paused`, `archived`) |
| `GET /v1/agents/:id/versions` · `/:versionId`           | `read`  | Its versions, newest first, or one with its check               |
| `POST /v1/agents/:id/test`                              | `write` | Run one version once with every send and write held (`{ versionId, idempotencyKey, goal \| trigger \| incoming, about? }`) |
| `GET /v1/agents/:id/triggers/activity`                  | `read`  | What its triggers started, and what blocked them                |
| `GET /v1/agents/:id/conversations` · `/:key`            | `read`  | What was said to people on every channel, or one conversation   |
| `POST /v1/agents/:id/assignments`                       | `write` | Start one (`{ goal, instructions?, about?, key?, idempotencyKey }`) |
| `POST /v1/agents/:id/messages`                          | `write` | Start one with a message as its goal (`{ text, idempotencyKey }`) |
| `GET /v1/assignments`                                   | `read`  | Assignments (`?agent=`, `?about=`, `?attention=mine`, `unknown` or `failed`, `?kind=`, `?state=`) |
| `GET /v1/assignments/:id` · `/runs` · `/actions`        | `read`  | Its state and open items; its runs; every tool call it made     |
| `POST /v1/assignments/:id/messages`                     | `write` | Tell it something (`{ text, idempotencyKey }`)                  |
| `POST /v1/assignments/:id/questions/:questionId/answer` | `write` | Answer its question (`{ option }` or `{ text }`)                |
| `POST /v1/assignments/:id/actions/:actionId/resolve`    | `write` | Settle an unknown send (`{ outcome, note? }`)                   |
| `POST /v1/assignments/:id/stop`                         | `write` | End it for good                                                 |

## Jobs authoring

Jobs authoring requires an enabled workspace in accounts mode. REST authors
use a signed-in member session or a first-party CLI workspace login. The CLI
needs editor or admin access to prepare a draft or queue a dry run. Connected
OAuth agents use the [Jobs MCP tools](mcp/tool-reference.md#jobs-authoring).

| Method | Path | Result |
| --- | --- | --- |
| GET | `/v1/job-plans/:planId/authoring?draftId=<id>` | Exact editable definition, version ID, and current active version ID. Omit the query parameter to read the active version. |
| POST | `/v1/job-drafts` | `202` with `draftId`, `planId`, `versionId`, validation, `reviewPath`, and `reviewUrl` when a public origin is configured. |
| GET | `/v1/job-drafts/:draftId` | Authorized draft state, validation diagnostics, and review reference. A superseded draft can include its successor. |
| GET | `/v1/job-drafts/:draftId/review` | Browser review of the exact candidate. |
| POST | `/v1/job-drafts/:draftId/approve` | Browser admin approval of the exact shared candidate against its saved base. Send `{}`. |
| POST | `/v1/job-drafts/:draftId/triggers` | Browser admin activation of one approved proposal. Send `{ "index": 0 }` for the first proposal. Repeats return the recorded trigger ID. |
| POST | `/v1/job-plans/:planId/versions/:versionId/preview` | Queue a dry run with sample `input` and optional `focusRecordId`. |
| GET | `/v1/job-plans/:planId/versions/:versionId/preview/:previewId` | Poll the requesting member's sandbox report. |

Send the full `JobPlanVersionInput` as `version`. For `kind: "one_off"`, also
send the exact starting `input` and optionally `focusRecordId`. For
`kind: "shared"`, optionally send proposed `triggers`. An edit uses
`target: { planId, expectedActiveVersionId }`, with an explicit `null` if the
plan has no active version. A refinement adds `revisesDraftId` and sends the
full revised payload. An optional `Idempotency-Key` of 1–200 characters
deduplicates preparation by workspace and preparing identity. Reuse of a key
with a changed payload returns `409`.

Editors can prepare their own one-offs and propose shared plans. Existing
shared plans require an admin to edit. Shared approval fails with
`stale_version` if the active version differs from the saved base. A named
member gives consent on the version's browser review. Present the review URL
so a person can approve or Start using their browser credential.
