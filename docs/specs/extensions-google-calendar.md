# Google Calendar extension

Status: proposal, 2026-11-29. Not implemented. Extends
[extensions.md](extensions.md). Connects through the OAuth member
connections built for Tamloot
([extensions-tamloot-connect.md](extensions-tamloot-connect.md) §4), and
uses [extension tools](extensions-tools.md) to schedule meetings from the
[agent chat](agent.md) and from [routines](routines.md). Prior art:
Twenty's calendar module, `packages/twenty-server/src/modules/calendar` in
the Twenty repo.

## 1. Goal

Each member connects their Google Calendar. Retainer then shows their
meetings with the people it knows, past and upcoming, on the Person record
and to every agent. When Dana has a renewal call on
Tuesday, the meeting appears on her record today, and an agent preparing
for it can find it.

A member can also schedule by asking. They tell the agent "book 30 minutes
with Dana next Tuesday afternoon", and the agent creates the event in the
member's calendar. Google emails Dana the invitation, as if the member had
created it in Google Calendar. Rescheduling and cancelling work the same
way. A routine can do it too, from its creator's calendar. There is no form
to fill in.

## 2. Decisions

| Question                              | Decision                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Whose Google OAuth client?            | The operator's. We provide the client ID and secret; a workspace admin never enters one (§3.1).                  |
| How does a member connect?            | OAuth member connection, the Tamloot path. No key to paste.                                                       |
| Who exchanges and refreshes tokens?   | The bundle, in its job functions, as Tamloot does. Tokens live in the secret broker.                             |
| Which calendar?                       | The member's primary calendar only in v1.                                                                        |
| What does a meeting become?           | A record of a new owned **Meeting** object, not an event. Meetings can be in the future; events cannot (§5).     |
| Which meetings are synced?            | Those with at least one guest or organizer who matches exactly one Person. Personal events never leave Google.   |
| One meeting in three calendars?       | One Meeting record. The server joins calendar copies by organizer, iCalUID and instance (§6).                     |
| Who can schedule?                     | The agent chat, from the person's own calendar, and routines, from their creator's calendar (§9). No form.       |
| Does the agent ask before sending?    | No approval step in v1. It sends when the request is clear and asks in plain words when it isn't (§9.1).         |
| Does disconnect revoke at Google?     | No. It deletes Retainer's tokens. Revoking at Google would cut off the member's other workspaces (§3.4).         |
| Self-hosted?                          | Available when the operator configures their own Google client. Otherwise the extension shows as unavailable.    |

## 3. Connect

### 3.1 The OAuth client

The operator registers Calendar's client in `RETAINER_EXTENSION_OAUTH_CLIENTS`
(Tamloot connect spec §4.1), keyed by Calendar's registration universal ID:

```json
{
  "<calendar registration id>": {
    "clientId": "<google client id>",
    "clientSecret": "<google client secret>",
    "authorizationEndpoint": "https://accounts.google.com/o/oauth2/v2/auth",
    "tokenEndpoint": "https://oauth2.googleapis.com/token",
    "scope": "openid email https://www.googleapis.com/auth/calendar.events",
    "authorizationParams": { "access_type": "offline", "prompt": "consent" },
    "keyFallback": false
  }
}
```

The hosted service uses our existing Google client. Its consent screen must
list `calendar.events`, and its redirect URIs must include
`https://retainer.tamloot.cc/app/connect/callback` and, for local work,
`http://localhost:8787/app/connect/callback`. Workspaces can neither see nor
set any of this.

`authorizationParams` is new (§10, item 1). Google gives a refresh token
only with `access_type=offline`, and reliably on a repeat connect only with
`prompt=consent`.

### 3.2 Scopes

| Scope             | Why                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `openid`, `email` | A stable account ID (`sub`) and the address shown on the connection                      |
| `calendar.events` | Read events on the member's calendars, and create, change and cancel events with invites |

`calendar.events` is a sensitive scope, not a restricted one like
`gmail.readonly`, so Retainer can hold the grant itself, without Nango.
Google lets a person untick a scope on the consent screen. `connect` reads
the `scope` in the token response and fails with `calendar_scope_missing`
when `calendar.events` is absent. The Connections tab then says: "Retainer
needs access to your calendar events. Connect again and leave the calendar
box ticked."

### 3.3 The handshake

Unchanged from Tamloot connect §4.4 to §4.6: the server makes the state and
the PKCE verifier and stages the code; the bundle's `connect` function
exchanges it, using `GET …/runtime/oauth-client`. Then `connect`:

1. Reads `sub` and `email` from the ID token in the token response. It came
   straight from Google's token endpoint over TLS, so the bundle does not
   check its signature (OpenID Connect Core §3.1.3.7).
2. Binds the source account through `/source/verify`, with `sub` as the
   stable provider account ID. The email is a display label only. A
   reconnect with a different `sub` is refused with `account_mismatch`;
   connecting another Google account takes a disconnect and a new
   connection (extensions.md §10).
3. Stores the tokens in the `oauthTokens` connection secret, and queues the
   first full sync (§7.1).

Before the member goes to Google, the Connections tab says what is shared:
"Meetings on your primary calendar with people in this workspace, from the
last {historyDays} days and the year ahead: title, time, guests, location,
meeting link and description. Everyone in the workspace and its agents can
see them. Meetings with no one from this workspace stay private."

### 3.4 Tokens, reconnect and disconnect

- An access token lasts an hour. A job refreshes it before it expires, or
  once on a `401`, and writes the new one back with the revision check
  generated secrets use. Google keeps the refresh token the same.
- `invalid_grant` on refresh means the grant is gone: revoked by the member
  at Google, or expired. The job fails with `provider_unauthorized`, so the
  connection shows **Needs reconnect** and its schedules stop (Tamloot
  connect §3).
- Disconnect fences runs and deletes the tokens, as for every member
  connection. It does not call Google's revoke endpoint. Revoking a refresh
  token ends the member's whole grant to our client, which would also break
  their Calendar connection in other workspaces. The manifest's `revokeUrl`
  is `https://myaccount.google.com/connections`, so the member can remove
  Retainer at Google themselves.
- Meetings already synced stay (§6.3).

## 4. What syncs

- **One calendar.** The member's primary calendar. Other calendars are
  deferred.
- **A window.** Meetings that start within the last **Days of calendar
  history** (an installation setting, default 90, 0 for none) and the next
  365 days. The past bound is fixed when the member connects, as Gmail's is.
  The future bound rolls forward each day (§7.2). A meeting that ages out of
  the window stays in Retainer.
- **Only meetings with known people.** A meeting qualifies when at least
  one guest or its organizer has an email that matches exactly one live
  Person through the approved emails field. Compare trimmed and lowercased.
  The member themselves (`self`), meeting rooms (`resource`) and the
  connected account's own address never count. Calendar creates no People.
- **Only real meetings.** Skip `eventType` other than `default`: focus time,
  out of office, working location, birthdays and events Gmail added from
  email. Skip a meeting the member declined.
- **What is kept:** title, start and end, all-day flag, status, organizer,
  guest emails, the matched People, location, the meeting link (Meet or
  another conference link), the description as plain text (HTML stripped, at
  most 8,000 characters) and the link to open it in Google Calendar.
  Attachments, reminders, colours and each guest's reply are not kept.
- **Private events** are synced like the rest: the member chose to connect
  and can see them (§13, question 3).

A Person or an email added later is picked up by the next daily
reconciliation (§7.2), within 24 hours.

## 5. The Meeting object

### 5.1 Why an object, not an event

A meeting on a calendar can be moved or cancelled, and most of the useful
ones are in the future. `occurred_at` may not be in the future
(ARCHITECTURE.md §4.1), and an event records something that happened. A
scheduled meeting has a state that changes, which makes it an object
(ARCHITECTURE.md §1.3, "Object or event"), like Booking's summary
([booking-extension.md](booking-extension.md) §5).

Calendar does not also log a Conversation for a meeting that took place.
Granola and Tamloot already log one for meetings they record, and two
entries for one meeting would crowd the timeline (§13, question 1).

### 5.2 Bindings

Calendar contributes an owned `meeting` binding and reads a `person`
binding, as Gmail does.

| Field         | Type                    | Note                                                                                 |
| ------------- | ----------------------- | ------------------------------------------------------------------------------------ |
| `title`       | text                    | Label field. "(No title)" when Google has none                                        |
| `startsAt`    | date_time               | For an all-day meeting, the start of its first day in the calendar's time zone       |
| `endsAt`      | date_time               |                                                                                      |
| `allDay`      | boolean                 |                                                                                      |
| `status`      | text                    | `confirmed`, `tentative` or `cancelled` (§6.2)                                       |
| `organizer`   | emails                  |                                                                                      |
| `guests`      | emails                  | Every guest's address, matched or not, rooms excluded                                 |
| `attendees`   | relation, many to many  | The matched People. Targets the `person` binding; its inverse is `meetings`           |
| `location`    | text                    | At most 500 characters                                                               |
| `meetingLink` | links                   | Meet or other conference link                                                        |
| `description` | text                    | Plain text, at most 8,000 characters                                                 |
| `googleLink`  | links                   | Opens the meeting in Google Calendar, for those who are on it                        |
| `meetingKey`  | text, unique            | The join key (§6.1)                                                                  |

Every field is `installationOwned`. Only Calendar writes them, and the web
app shows them read-only, which also turns off drag in a calendar view. To
fix a wrong link to a Person, fix that Person's email. `status` is text with
documented values, not a select, for the reason Booking gives.

The release contributes no views. Meetings show on a Person through the
`meetings` inverse field, in their record context, and to agents through
`query_records`, `get_record` and search.

Routines react to Meetings with ordinary `record` triggers, for example
"when a meeting with a customer is created, make a prep task".

## 6. One meeting, many calendars

### 6.1 Copies

When three members of a workspace are on the same customer call, each of
their calendars holds its own copy of it. Each copy is synced from its own
connection. Retainer keeps every copy and shows one Meeting.

Copies of one meeting share a key: SHA-256 of the organizer's lowercased
email, the iCalUID and, for one instance of a recurring meeting, its
original start time. iCalUID is the RFC 5545 UID, so an Outlook calendar
extension could later join the same Meetings.

The server keeps copies in a new table, `calendar_copies`: one row per
connection and Google event ID, holding the meeting key, the normalized copy,
Google's `updated` time, the connection generation, and a `state` of `live`,
`withdrawn` or `frozen`. RLS by workspace, like its siblings.

### 6.2 Which copy wins

For each changed copy the server locks the meeting key, saves the copy and
recomputes the Meeting in the same transaction:

1. The organizer's own copy (`organizer.self`) wins while it is live.
2. Otherwise the live copy with the latest `updated` wins.
3. Otherwise the frozen copy with the latest `updated` wins (§6.3).
4. `attendees` is the union of matched People across live and frozen
   copies.
5. `status` comes from the winning copy. With no live or frozen copy left,
   it is `cancelled`.

A copy is withdrawn when Google reports it cancelled, the member declines,
it no longer qualifies (§4), or a full scan no longer finds it (§7.2). A
withdrawn copy drops out of steps 1 to 4. So a meeting the organizer
cancels becomes `cancelled`, and a meeting one guest declines stays as it
was for the others.

If no copy qualifies when the first one arrives, no Meeting is created. A
Meeting is never deleted by sync: it stays, with `cancelled` or with an
empty `attendees`, and keeps its history.

### 6.3 Disconnect

Disconnect marks the connection's copies `frozen`. They keep their last
values, so a member leaving does not cancel their past meetings, but a live
copy from another member wins over them. Reconnecting the same Google
account makes them live again at the next full sync. Uninstall follows the
owned-object rules in extensions.md §7.

## 7. Sync

### 7.1 Incremental sync, every 5 minutes

A `schedule` function per connection lists the primary calendar with
`singleEvents=true`, `showDeleted=true` and the stored sync token, the
settings Twenty uses. Each page goes to the server as one batch of at most
50 copies. The sync token is saved only after the last page is accepted.
The bundle drops copies outside the window before sending; the server
checks the window again.

The first sync has no token: it lists the window with `timeMin` and
`timeMax` and keeps the `nextSyncToken` from its last page. A `410 Gone`
means the token expired: run a full sync. A cancelled copy in a page
withdraws that copy.

### 7.2 Reconciliation, daily

A second `schedule` function lists the whole window again with
`singleEvents=true`. It does three things the sync token misses:

- Instances of a recurring meeting that have just come inside the future
  bound. They have not changed, so incremental sync never reports them.
- Meetings that qualify since a Person or email was added.
- Copies Google no longer returns. The scan fixes its start time first, and
  withdraws only this connection's copies, inside the window, last seen
  before that time.

### 7.3 Limits and health

- The bundle calls only `https://www.googleapis.com` and
  `https://oauth2.googleapis.com`, refuses redirects, caps response sizes
  and never logs tokens or event content.
- `403 rateLimitExceeded`, `403 userRateLimitExceeded` and `429` back off
  and retry. Google's per-project daily quota is shared by every workspace
  on the server, so the 5-minute schedule spreads its start across
  connections.
- The Connections tab shows the last complete sync and any failure, as for
  Gmail and Granola.
- Push notifications (`events.watch`) are deferred. Polling every 5 minutes
  with a sync token is cheap and works on private self-hosted servers.

## 8. Scheduling tools

Calendar publishes four `member` tools ([extensions-tools.md](extensions-tools.md)
§2). Each runs with one member's own connection and acts as them in Google:
the person chatting, or a routine's creator (§9).

| Tool                            | Effect | Does                                                              |
| ------------------------------- | ------ | ----------------------------------------------------------------- |
| `google_calendar_busy`          | `read` | The member's busy times in a range, and their calendar's time zone |
| `google_calendar_create_event`  | `send` | Creates an event on the primary calendar and sends invites         |
| `google_calendar_update_event`  | `send` | Moves, renames or changes guests of a meeting they organize       |
| `google_calendar_cancel_event`  | `send` | Cancels a meeting they organize and tells the guests              |

`google_calendar_busy` takes `from` and `to` (at most 31 days apart) and
returns `{ timeZone, busy: [{ start, end }] }`, from the member's own events
on their primary calendar, including the personal ones that never sync. It
returns no titles or guests. The time zone is the `timeZone` that Google's
event list returns for the calendar. The agent uses both to find a free
slot and to read "Tuesday afternoon" in the member's time.

The descriptions are written for an agent (extensions-tools.md §5). Create,
update and cancel say: "Call this only when the person asked for this
meeting, and the guests, the day and the time are clear. If anything is
unclear, ask the person first. Google emails every guest."

### 8.1 Create

```ts
// input
{
  title: string;                // 1 to 500 characters
  start: string;                // date-time with offset
  end: string;                  // after start, at most 14 days later
  timeZone: string;             // IANA, such as "Asia/Jerusalem"
  guests: Array<{ person?: string; email?: string }>; // 1 to 50, each exactly one
  description?: string;         // at most 8,000 characters
  location?: string;            // at most 500 characters
  addMeet?: boolean;            // default true
  notify?: 'all' | 'externalOnly' | 'none'; // default 'all'
}
// output
{ meeting: string | null; eventId: string; googleLink: string; meetingLink: string | null }
```

- A `person` guest is invited at the primary address of the Person's
  approved emails field. A Person with no email fails the call with
  `person_without_email`, before anything is sent. An `email` guest need not
  be a Person; none is created.
- `notify` becomes Google's `sendUpdates`. Google sends the invitations,
  from Google, as the member.
- `addMeet` asks Google for a Meet link (`conferenceData.createRequest`,
  with `conferenceDataVersion=1`).
- **No double events.** The event ID is derived from the tool call's key:
  base32hex of its SHA-256, which fits Google's ID rules. A retried call
  sends the same ID. Google answers `409` for an ID it already has; the
  tool then reads that event and returns it. The Meet request ID is the
  call key too. A routine's key is its effect key. A chat's key is
  described in §9.1.
- The tool sends the new copy to the server, like a sync page does, so the
  Meeting appears at once and `meeting` is its record ID. It is `null` when
  no guest is a Person, as such a meeting does not qualify.

### 8.2 Update and cancel

Both take `meeting`, a Meeting record ID, and `notify`. Update also takes
any of `title`, `start`, `end`, `timeZone`, `addGuests`, `removeGuests`,
`description`, `location`. The tool asks the server for this connection's
copy of that meeting:

- No live copy: `not_on_calendar`.
- The member is not the organizer: `not_organizer`. A guest's change to
  their own copy would not reach anyone else.

Update patches the event; repeating the same patch changes nothing. Cancel
deletes it with `sendUpdates`; a `404` or `410` on a retry means it is
already gone, and the call succeeds. Both send the new copy to the server.

## 9. Who can schedule, and from where

### 9.1 The agent chat

A person's chat gets their own Calendar tools, the `read` tool and the three
`send` tools, when they have a live connection. The `send` tools also need
the person's role to allow writes, like Retainer's own write tools. A
person without a connection gets none, and the agent tells them to connect
Google Calendar on the Connections tab when they ask to schedule.

There is no approval step in v1. The agent sends when the person asked for
the meeting and the guests, the day and the time are clear. Otherwise it
asks in the chat first, in plain words. After sending, it says what it did:
the title, the time in the member's time zone, the guests Google emailed,
and the Meet link.

The tool runs as the person whose chat it is. The member comes from the
turn's credential, never from the model's arguments, and the server checks
again when the job starts that they are still a member and the connection
is still theirs and live (extensions-tools.md §4).

**No double sends after a crash.** A crashed step is sampled again
([agent.md](agent.md) D5), and the new sample has a new tool call ID. So a
chat call's key is not the tool call ID. It is the SHA-256 of the session,
the person's message the turn answers, the tool name and its canonical
input. A resampled step that makes the same call gets the same key and the
same event ID, so Google keeps one event. Asking again in a later message
is a new request and makes a new event. A resample that changes the
arguments can still send twice; that risk is accepted for v1.

### 9.2 Routines: the creator's calendar

A routine belongs to the workspace, writes as an agent and keeps running
after its creator or approver leaves ([routines.md](routines.md) §5.3).
Today it may use only workspace connections. Calendar needs one exception:
a routine that lists a `member` tool uses one member's connection, its
**account owner**. By default that is its creator.

- **The creator is told.** When a person builds a routine that sends
  invites, the builder says "Invites will go out from your Google
  Calendar", and asks them to connect first if they haven't. Building it
  is their consent. A routine built without a person, by an API key or a
  connected agent, cannot list `member` tools.
- **The approver sees it.** The approval screen says "Sends from Dana's
  Google Calendar". An admin approving someone else's routine does not
  change whose calendar it uses.
- **Only the owner's yes moves it.** A version that names another account
  owner needs that member's consent before it can be approved. An admin
  cannot pick a colleague's calendar on their behalf.
- **Per routine.** The consent covers that routine only. A new version that
  keeps the owner and the member tools needs no new consent.
- **When the owner is gone, it pauses.** Each run checks, when the tool job
  starts, that the owner is still a member, their connection is live and
  still the same Google account. If not, the routine pauses with
  `account_owner_unavailable`, shown like other pauses. Another member takes
  it over by naming themselves the owner, which is their consent.

A routine's dry run calls no tools, and its test run does not call `send`
tools (routines.md §5.1), so a test never emails anyone.

## 10. Platform changes

1. **Fixed authorize parameters.** `authorizationParams` in an OAuth client's
   operator configuration: string pairs added to the authorize address. The
   parameters the server sets itself (`response_type`, `client_id`,
   `redirect_uri`, `state`, `code_challenge`, `code_challenge_method`,
   `scope`, `login_hint`) are refused at startup.
2. **Member tools in the agent chat, without approval.** A chat offers the
   person's own `member` tools: `read` ones, and `send` ones when their role
   allows writes. This amends [agent.md](agent.md) D9 and §8.1, which offer
   only workspace `read` tools. The call key of §9.1. Approvals stay
   deferred (agent.md §6.4).
3. **Calendar copies on the server** (`sources/calendar.ts`, AGPL), like
   `sources/gmail.ts`: `POST /v1/extensions/:id/calendar/copies` (a batch of
   at most 50, live run only, fenced by the connection generation),
   `POST …/calendar/withdraw` for the reconciliation, and
   `GET …/calendar/copies?meeting=` for the tools. The `calendar_copies`
   table and the recompute of §6.2. Provider-neutral names, so an Outlook
   extension can reuse it.
4. **A routine's account owner.** A routine version that lists `member`
   tools stores one account owner, by default its creator, with that
   member's consent (§9.2). Its runs use the owner's connection, checked
   when each tool job starts. This amends extensions-tools.md §4 and the
   `member_account` refusal of routines.md, which allow member tools only
   in manual runs. Gmail can use the same owner when it gains sending.

## 11. Delivery

Two PRs:

| PR | Contains |
| --- | --- |
| 1 | Sync: platform changes 1 and 3, the bundle's connect, disconnect and sync functions, the Meeting object, docs |
| 2 | Scheduling: the four tools, platform changes 2 and 4, the builder's and approval screen's account owner text |

Code lives where the other first-party bundles do:

| Package | License | Gains |
| --- | --- | --- |
| `packages/runner` | MIT | The bundle: `google-calendar-contract.ts`, `google-calendar-provider.ts`, `google-calendar-oauth.ts`, `google-calendar.ts` |
| `packages/server` | AGPL | `sources/calendar.ts`, the copies table, the OAuth parameters, member tools in chat, a routine's account owner |
| `packages/agent` | MIT | The chat's member tools and their call key |
| `packages/web` | MIT | The Connections tab text, the account owner on the routine and approval screens |

Generate the migrations with `pnpm db:generate --name calendar_copies` and,
in PR 2, `--name routine_account_owner`.

Hosted rollout, in this order:

1. A server release with the new OAuth parameter is live.
2. Add the redirect URIs and the `calendar.events` scope to our Google
   client (§3.1).
3. In retainer-cloud: add Calendar's entry to the OAuth clients variable,
   the bundle to the catalog and to the release allowlists (a brand-new
   bundle needs all three). Calendar uses the `connect`, `disconnect`,
   `schedule` and `tool` trigger kinds, which hosted already accepts.

Self-hosted: the operator creates a Google OAuth client of their own with
the same scope and their own redirect URI, and sets
`RETAINER_EXTENSION_OAUTH_CLIENTS`. `docs/self-hosting.md` gets a short
section. Without it, Calendar is listed as unavailable on that server.

## 12. Acceptance tests

Unit and integration tests against real Postgres, with a local fake of
Google's OAuth and Calendar endpoints, as the accounts tests do.

- **Connect.** A member connects and sees their meetings with known People.
  A grant without `calendar.events` fails with `calendar_scope_missing`.
  A reconnect with another Google account is refused. An admin sees no
  client ID or secret anywhere.
- **Tokens.** An expired access token is refreshed and written back; a
  revoked grant shows **Needs reconnect** and stops the schedules.
  Disconnect deletes the tokens and calls no revoke endpoint.
- **What syncs.** A meeting with a known Person syncs; one with only
  strangers, the member alone, rooms, focus time or out of office does not.
  A declined meeting does not. An email shared by two People matches
  neither. A Person added later is linked after reconciliation.
- **One Meeting.** Two members on the same meeting, syncing concurrently,
  produce one Meeting whose attendees are the union. The organizer cancels:
  the Meeting is `cancelled`. One guest declines: it is unchanged. A
  recurring meeting gives one Meeting per instance in the window, and a
  moved instance keeps its record.
- **Disconnect.** After a member disconnects, their past meetings keep
  their values; another member's live copy still updates a shared one. A
  job from the old generation is refused.
- **Sync.** A `410` runs a full sync. A sync token is saved only after all
  its pages are accepted. Reconciliation withdraws a copy Google no longer
  returns, but not one changed after the scan began. An instance entering
  the future bound appears within a day.
- **Fields.** A person cannot edit a Meeting's fields or drag it in a
  calendar view.
- **Busy.** The busy tool returns times and the calendar's time zone, with
  no titles or guests, including personal events that never sync.
- **Create from chat.** "Book 30 minutes with Dana next Tuesday at 3":
  Google gets one event with `sendUpdates=all` and a Meet request, and the
  Meeting appears at once, linked to Dana. A Person without an email fails
  before Google is called.
- **No double sends.** A crashed step resampled with the same arguments
  creates no second event. The same request in a later message creates a
  new one. A retried routine call creates no second event.
- **Update and cancel.** The organizer can move and cancel; a guest gets
  `not_organizer`. A cancel retried after success succeeds.
- **Whose account in chat.** A call uses only the chatting person's
  connection, whatever the arguments say. A person without a connection
  gets no Calendar tools; a person whose role cannot write gets only the
  busy tool. A member removed from the workspace, or whose connection was
  revoked, before the job starts is refused.
- **Routines.** A routine built by Dana sends from Dana's calendar. The
  approval screen names her. An admin cannot approve a version that names
  another member without that member's consent. A routine built by an API
  key cannot list Calendar tools. When Dana disconnects or leaves, the next
  run pauses the routine with `account_owner_unavailable`; another member
  takes it over with their own calendar. A test run sends nothing.
- **Hosted.** The bundle loads in the hosted catalog with the OAuth client
  set, and a live connect, sync and create pass on retainer.tamloot.cc.

## 13. Open questions

1. **A Conversation for a meeting that took place?** It would count toward
   "last contacted" for people who don't use Granola or Tamloot, but it
   would show twice for those who do. Recommendation: not in v1; let
   last-contact read Meetings later instead.
2. **Skip private events?** Recommendation: no, the member chose to share
   (basics only).
3. **More than the primary calendar?** Recommendation: later, with a
   calendar picker on the connection, when someone asks.

## 14. Check these first

- Our Google client's consent screen is verified for `calendar.events`. If
  not, Google shows members an "unverified app" warning and caps the app at
  100 users until it is.
- Google returns `nextSyncToken` for a first list bounded by `timeMin` and
  `timeMax`. If it does not, the first sync lists without bounds and the
  bundle filters to the window.
- The ID token's `email` for a Workspace account with aliases is the
  primary address, which is what Google puts in `self` guest entries.

## 15. Deferred

Other calendars, Outlook and CalDAV, push notifications, finding a time
across several members' calendars (free/busy), replying to invitations,
attachments, each guest's reply status, approvals before sending (agent.md
§6.4), a scheduling form, connected MCP agents calling the tools, and
creating People from meeting guests.

## References

- [Calendar API scopes](https://developers.google.com/workspace/calendar/api/auth)
- [Synchronize resources efficiently](https://developers.google.com/workspace/calendar/api/guides/sync)
- [Events: insert](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert)
- [Create events, including Meet](https://developers.google.com/workspace/calendar/api/guides/create-events)
- [OAuth 2.0 for web server apps](https://developers.google.com/identity/protocols/oauth2/web-server)
