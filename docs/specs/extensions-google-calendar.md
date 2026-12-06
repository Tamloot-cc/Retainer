# Google Calendar extension

Status: implemented. The first provider of the
core [calendar](calendars.md). Extends [extensions.md](extensions.md).
Connects through the OAuth member connections built for Tamloot
([extensions-tamloot-connect.md](extensions-tamloot-connect.md) §4), and
uses [extension tools](extensions-tools.md) to schedule meetings from the
[agent chat](agent.md) and from [routines](routines.md). Prior art:
Twenty's calendar module, `packages/twenty-server/src/modules/calendar` in
the Twenty repo.

## 1. Goal

Each member connects their Google Calendar. Their meetings with the people
Retainer knows become entries in Retainer's calendar, past and upcoming: on
the Calendar page, on the Person record and for every agent. Their other
events count only as busy time, with no details. When Dana has a renewal call on Tuesday, the meeting
appears on her record today, and an agent preparing for it can find it.

A member can also schedule by asking. They tell the agent "book 30 minutes
with Dana next Tuesday afternoon". The agent finds a free time with core's
calendar and creates the event in the member's calendar. Google emails
Dana the invitation, as if the member had created it in Google Calendar.
Rescheduling and cancelling work the same way. A routine can do it too,
from its creator's calendar. There is no form to fill in.

Core owns the calendar: entries, joining one meeting across members'
calendars, busy times, the Calendar page and how entries are read
([calendars.md](calendars.md)). The extension creates no objects. This spec
covers what is Google's: connecting, syncing, and the tools that write to
Google.

## 2. Decisions

| Question                              | Decision                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Whose Google OAuth client?            | The operator's. We provide the client ID and secret; a workspace admin never enters one (§3.1).                  |
| How does a member connect?            | OAuth member connection, the Tamloot path. No key to paste.                                                       |
| Who exchanges and refreshes tokens?   | The bundle, in its job functions, as Tamloot does. Tokens live in the secret broker.                             |
| Which calendars?                      | The member picks, per calendar: import meetings, block booking times only, or neither. Primary is imported by default (§4.1). |
| Where are meetings created?           | Only on the primary calendar.                                                                                    |
| Where do meetings go?                 | Into core's calendar (§5). The extension creates no objects and declares no bindings.                            |
| Who can schedule?                     | The agent chat, from the person's own calendar, and routines, from their creator's calendar (§8). No form.       |
| Does the agent ask before sending?    | No approval step in v1. It sends when the request is clear and asks in plain words when it isn't (§8.1).        |
| Does disconnect revoke at Google?     | No. It deletes Retainer's tokens. Revoking at Google would cut off the member's other workspaces (§3.4).         |
| Self-hosted?                          | Available when the operator configures their own Google client. Otherwise the extension shows as unavailable.    |

## 3. Connect

### 3.1 The OAuth client

The operator registers Calendar's client in `RETAINER_EXTENSION_OAUTH_CLIENTS`
(Tamloot connect spec §4.1), keyed by Calendar's registration universal ID:

```json
{
  "9a57bcb7-ca01-49ba-89b2-0f5971133200": {
    "clientId": "<google client id>",
    "clientSecret": "<google client secret>",
    "authorizationEndpoint": "https://accounts.google.com/o/oauth2/v2/auth",
    "tokenEndpoint": "https://oauth2.googleapis.com/token",
    "scope": "openid email https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly",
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

`authorizationParams` is new (§9, item 1). Google gives a refresh token
only with `access_type=offline`, and reliably on a repeat connect only with
`prompt=consent`.

### 3.2 Scopes

| Scope             | Why                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `openid`, `email` | A stable account ID (`sub`) and the address shown on the connection                      |
| `calendar.events` | Read events on the member's calendars, and create, change and cancel events with invites |
| `calendar.calendarlist.readonly` | List the member's calendars for the picker (§4.1). `calendar.events` alone cannot list them |

`calendar.events` is a sensitive scope, not a restricted one like
`gmail.readonly`, so Retainer can hold the grant through direct Google OAuth.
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
2. Binds the source account through `/calendar/member`, with `sub` as the
   stable provider account ID. The email is a display label only. A
   reconnect with a different `sub` is refused with `account_mismatch`;
   connecting another Google account takes a disconnect and a new
   connection (extensions.md §10). Verifying creates the member's calendar
   in core (calendars.md §3.3), named after the email, with the time zone
   Google reports for it and a 5-minute sync interval.
3. Stores the tokens in the `oauthTokens` connection secret, and queues the
   first full sync (§6.1).

Before opening Google, the Connections tab explains the sync window and
sharing. Teammates can see the title, time, guests, location, meeting link
and description for meetings with guests, including personal meetings.
Private and solo events share busy time only. The sources page explains
how to choose busy time only for a whole calendar.

### 3.4 Tokens, reconnect and disconnect

- An access token lasts an hour. A job refreshes it before it expires, or
  once on a `401`, and writes the new one back with the revision check
  generated secrets use. Google keeps the refresh token the same.
- `invalid_grant` on refresh means the grant is gone: revoked by the member
  at Google, or expired. The job fails with `provider_unauthorized`, so the
  connection shows **Needs reconnect** and its schedules stop (Tamloot
  connect §3).
- Disconnect fences runs and deletes the tokens, as for every member
  connection. Core freezes the member's copies and deletes their busy
  blocks (calendars.md §5.4). Disconnect does not call Google's revoke
  endpoint. Revoking a refresh token ends the member's whole grant to our
  client, which would also break their Calendar connection in other
  workspaces. The manifest's `revokeUrl` is
  `https://myaccount.google.com/connections`, so the member can remove
  Retainer at Google themselves.

## 4. What is sent

The bundle sends core a copy of each event on the member's chosen calendars
in the window, and core decides what it becomes (calendars.md §5.3).

### 4.1 Which calendars

The bundle lists the member's calendars (`calendarList.list`) when they
connect, at each daily reconciliation, and at most hourly otherwise, and
reports them to core as sources (calendars.md §5.7): the calendar ID as the
key, its summary as the name, and `primary`. Hidden and deleted calendars
are left out. A grant without `calendar.calendarlist.readonly` (Google's
`insufficientPermissions`), such as one made before this change, reports
only the primary calendar with `listed: false`, and the Connections tab
asks the member to reconnect. Any other refusal fails the run and keeps
the member's choices. A chosen calendar that answers `404` is listed again,
which detaches it, and the pass reads the rest. With no calendar chosen, a
pass opens and closes an empty observation.

The Connections tab shows the list as a table, as Tamloot does: each
calendar with **Import meetings** and **Block booking times**. Ticking
Import ticks and locks Block. A calendar starts unticked, except the
primary, which starts with both. Saving takes effect at the next sync,
within five minutes; unticking hides that calendar's meetings at once.

The bundle syncs only sources whose mode is `import` or `busy`. A copy from
a non-primary calendar names its `source`, and its `sourceItemId` is
`<calendar ID>/<event ID>`, so two calendars cannot collide; primary
copies keep the bare event ID. Copies from a `busy` source are sent as
`busy_only`, so their details never leave Google.



- **A window.** Events that overlap the last **Days of calendar
  history** (an installation setting, default 90, 0 for none) and the next
  365 days. The past bound is fixed when the member connects, as Gmail's is.
  The future bound rolls forward each day (§6.2). An entry that ages out of
  the window stays in Retainer.
- **Which events.** Every `eventType` except `workingLocation` and
  `birthday`, which do not take time. Focus time and out of office have no
  guests, so core keeps them as busy blocks.
- **The copy.** The key is the organizer's email, the `iCalUID` and, for one
  occurrence of a recurring meeting, its `originalStartTime`. `self` carries
  whether the member organizes it and their response, so a declined meeting
  frees their time. `transparency: transparent` becomes `showAs: free`. An
  all-day event is sent with its dates and the calendar's time zone.
  Guests are sent with their response; rooms are marked `resource`.
- **Text.** The title, and the description as `summary`: plain text, HTML
  stripped, at most 8,000 characters. The location, the meeting link (Meet
  or another conference link, as `conferenceLink`) and the link to open it
  in Google Calendar (`sourceLink`). Attachments, reminders and colours are
  not sent.
- **Private events.** Google events whose visibility is `private` or
  `confidential` are always sent as `busy_only`, even with a known guest.
  Send only the calendar and item IDs, ordering metadata, time and
  free/busy state. Omit the meeting key, guests, title, description,
  location and links. Send the same payload when a previously imported
  event becomes private so core can retract its contribution (§5.3 of the
  Calendar spec).

An unknown guest becomes a linked participant when a shared record claims
their email uniquely. Linking happens in core without a Google sync.

## 5. Into the core calendar

The release declares `calendar: { qualify: 'guests' }` and asks the
workspace admin to approve the `calendar_guests` grant. Importing a calendar
shares meeting details with teammates, including personal meetings with
guests. Private and solo items share busy time only. The first pass after
adopting the grant rescans the configured window of connected calendars
without requiring members to reconnect (calendars.md §5.1). A meeting
becomes an entry when it has a guest besides the calendar's owner and
resources. The extension declares no bindings and creates no objects.

Entries from Google are managed (calendars.md §5.2): `source` is
`google-calendar`, and nobody edits their time, status or guests in
Retainer. A person asks the agent, which changes the meeting in Google
(§7.2), and the next copy updates the entry.

Calendar does not also log a Conversation for a meeting that took place.
Granola and Tamloot already log one for meetings they record.

## 6. Sync

### 6.1 Incremental sync, every 5 minutes

A `schedule` function per connection lists each chosen calendar with
`singleEvents=true`, `showDeleted=true` and the stored sync token, the
settings Twenty uses. Each page goes to `POST /v1/calendar/copies` as one
batch of at most 50 copies. The sync token is saved only after the last
page is accepted, and then the bundle reports the calendar synced
(calendars.md §5.5). A member connection runs one Calendar job at a time,
including scheduling tools, so a poll cannot overtake a mutation. Use the
Calendar ordering token for the observation
across all pages and retries. The bundle drops live events outside the
window. Send applicable removals by item ID even if Google omits dates or
other fields. An organizer cancellation is sent as `cancel` when the
connected account is the organizer. Other deleted or missing copies are
`withdraw`; core can verify organizer authority against the stored copy
when Google sends only an item ID.

The first sync has no token: it lists the window with `timeMin` and
`timeMax` and keeps the `nextSyncToken` from its last page. A `410 Gone`
means the token expired: run a full sync. The first full sync and each
successful reconciliation report the actual covered window to core.

Each chosen calendar keeps its own sync token, and one observation covers
all of them: an incremental pass lists every calendar from its token, and a
full scan lists every calendar in the window before it closes. A changed
source revision, a calendar without a token, or a `410` on any of them
makes the next pass a full scan of all chosen calendars, which withdraws
copies from calendars no longer chosen.

### 6.2 Reconciliation, daily

A second `schedule` function rescans the whole window as a core scan
(calendars.md §5.6). It catches two things the sync token misses:

- Occurrences of a recurring meeting that have just come inside the future
  bound. They have not changed, so incremental sync never reports them.
- Events Google no longer returns. Closing the scan withdraws them.

### 6.3 Limits and health

- The bundle calls only `https://www.googleapis.com` and
  `https://oauth2.googleapis.com`, refuses redirects, caps response sizes
  and never logs tokens or event content.
- `403 rateLimitExceeded`, `403 userRateLimitExceeded` and `429` back off
  and retry. Google's per-project daily quota is shared by every workspace
  on the server, so the 5-minute schedule spreads its start across
  connections.
- The Connections tab shows the last complete sync and any failure, as for
  Gmail and Granola. Core marks the calendar stale once a sync is 45
  minutes overdue (calendars.md §5.5), and the Calendar page and
  `get_calendar` say so.
- Push notifications (`events.watch`) are deferred. Polling every 5 minutes
  with a sync token is cheap and works on private self-hosted servers.

## 7. Scheduling tools

Calendar publishes three `member` tools ([extensions-tools.md](extensions-tools.md)
§2). Each runs with one member's own connection and acts as them in Google:
the person chatting, or a routine's account owner (§8). To find a free time,
the agent reads core's calendar with `get_calendar`, which sees every
member's busy time (calendars.md §6), not a Google tool. If coverage is
unknown, the agent can schedule at a time explicitly chosen by the person,
but it cannot claim that the time is free.

| Tool                            | Effect | Does                                                              |
| ------------------------------- | ------ | ----------------------------------------------------------------- |
| `google_calendar_create_event`  | `send` | Creates an event on the primary calendar and sends invites         |
| `google_calendar_update_event`  | `send` | Moves, renames or changes guests of a meeting they organize       |
| `google_calendar_cancel_event`  | `send` | Cancels a meeting they organize and tells the guests              |

The descriptions are written for an agent (extensions-tools.md §5): "Call
this only when the person asked for this meeting, and the guests, the day
and the time are clear. If anything is unclear, ask the person first.
Google emails every guest."

### 7.1 Create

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
{ entry: string | null; eventId: string; googleLink: string; meetingLink: string | null }
```

- A `person` guest is a record ID. It is invited at the primary address of
  the record's unique email field, the one participants match by. A record
  with none fails the call with `person_without_email`, before anything is
  sent. An `email` guest need not be a record; none is created.
- `notify` becomes Google's `sendUpdates`. Google sends the invitations,
  from Google, as the member.
- `addMeet` asks Google for a Meet link (`conferenceData.createRequest`,
  with `conferenceDataVersion=1`).
- **No double events.** The event ID is derived from the tool call's key:
  base32hex of its SHA-256, which fits Google's ID rules. A retried call
  sends the same ID. Google answers `409` for an ID it already has; the
  tool then reads that event and returns it. The Meet request ID is the
  call key too. A routine's key is its effect key; a chat's key is
  described in §8.1.
- The tool sends the new copy to core, like a sync page does, so the entry
  appears at once and `entry` is its ID. It is `null` when no guest is a
  known record: core keeps such a meeting as busy time only.

### 7.2 Update and cancel

Both take `entry`, a calendar entry ID, and `notify`. Update also takes any
of `title`, `start`, `end`, `timeZone`, `addGuests`, `removeGuests`,
`description`, `location`. The tool asks core for this connection's copy of
that entry:

- No live copy: `not_on_calendar`.
- The member is not the organizer: `not_organizer`. A guest's change to
  their own copy would not reach anyone else.

Update patches the event; repeating the same patch changes nothing. Cancel
deletes it with `sendUpdates`; a `404` or `410` on a retry means it is
already gone, and the call succeeds. Update sends the changed copy to core.
Cancel sends `cancel` using the stored organizer copy's item ID. Both use
the ordering token obtained before calling Google.

## 8. Who can schedule

### 8.1 The agent chat

A person's chat gets their own Calendar tools when they have a live
connection and their role allows writes, like Retainer's own write tools.
A person without a connection gets none, and the agent tells them to
connect Google Calendar on the Connections tab when they ask to schedule.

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

### 8.2 Routines: the creator's calendar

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

### 8.3 Customer agents

A customer agent's Calendar action pins a consenting member and their
connected Calendar account, as a routine does. The member proposes the
grant with their own account. An admin can publish that proposal. The
server checks the account and connection again before an action runs and
pauses the active version if the account is unavailable.

## 9. Platform changes

Besides the core calendar ([calendars.md](calendars.md) §10):

1. **Fixed authorize parameters.** `authorizationParams` in an OAuth client's
   operator configuration: string pairs added to the authorize address. The
   parameters the server sets itself (`response_type`, `client_id`,
   `redirect_uri`, `state`, `code_challenge`, `code_challenge_method`,
   `scope`, `login_hint`) are refused at startup.
2. **Member tools in the agent chat, without approval.** A chat offers the
   person's own `member` tools: `read` ones, and `send` ones when their role
   allows writes. This amends [agent.md](agent.md) D9 and §8.1, which offer
   only workspace `read` tools. The call key of §8.1. Approvals stay
   deferred (agent.md §6.4).
3. **A routine's account owner.** A routine version that lists `member`
   tools stores one account owner, by default its creator, with that
   member's consent (§8.2). Its runs use the owner's connection, checked
   when each tool job starts. This amends extensions-tools.md §4 and the
   `member_account` refusal of routines.md, which allow member tools only
   in manual runs. Gmail can use the same owner when it gains sending.

## 10. Delivery

Calendar ships in PRs 1 and 3 of the core calendar's delivery
(calendars.md §10):

| PR | Contains |
| --- | --- |
| 1 | With core: platform change 1, the bundle's connect, disconnect, sync and reconciliation functions, docs |
| 3 | Scheduling: the three tools, platform changes 2 and 3, the builder's and approval screen's account owner text |

| Package | License | Gains |
| --- | --- | --- |
| `packages/runner` | MIT | The bundle: `google-calendar-contract.ts`, `google-calendar-provider.ts`, `google-calendar-oauth.ts`, `google-calendar.ts` |
| `packages/server` | AGPL | The OAuth parameters, member tools in chat, a routine's account owner |
| `packages/agent` | MIT | The chat's member tools and their call key |
| `packages/web` | MIT | The Connections tab text, the account owner on the routine and approval screens |

Generate the routine migration with `pnpm db:generate --name routine_account_owner`.

Hosted rollout, in this order:

1. A server release with the core calendar and the new OAuth parameter is
   live.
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

### Acceptance tests

Unit and integration tests against real Postgres, with a local fake of
Google's OAuth and Calendar endpoints, as the accounts tests do. The core
rules (one entry per meeting, busy blocks, managed entries) are tested in
calendars.md; these test Google's side.

- **Connect.** A member connects and gets a member calendar in core. A
  grant without `calendar.events` fails with `calendar_scope_missing`. A
  reconnect with another Google account is refused. An admin sees no client
  ID or secret anywhere.
- **Tokens.** An expired access token is refreshed and written back; a
  revoked grant shows **Needs reconnect** and stops the schedules.
  Disconnect deletes the tokens and calls no revoke endpoint.
- **What is sent.** A meeting with a guest, including an unknown guest, becomes an entry with
  location and links, and no object is created; a dentist appointment
  becomes a busy block; a private meeting with a known Person sends only
  busy data; a working location event is not sent. A declined meeting frees
  the member's time. A recurring meeting gives one copy per occurrence in
  the window, and a moved occurrence keeps its entry.
- **Sync.** A `410` runs a full sync. A sync token is saved only after all
  its pages are accepted. An occurrence entering the future bound appears
  within a day, and an event deleted in Google is withdrawn by the next
  scan.
- **Create from chat.** "Book 30 minutes with Dana next Tuesday at 3":
  Google gets one event with `sendUpdates=all` and a Meet request, and the
  entry appears at once on the Calendar page and Dana's record. A Person without an email fails
  before Google is called.
- **No double sends.** A crashed step resampled with the same arguments
  creates no second event. The same request in a later message creates a
  new one. A retried routine call creates no second event.
- **Update and cancel.** The organizer can move and cancel; a guest gets
  `not_organizer`. A cancel retried after success succeeds.
- **Whose account in chat.** A call uses only the chatting person's
  connection, whatever the arguments say. A person without a connection, or
  whose role cannot write, gets no Calendar tools. A member removed from the
  workspace, or whose connection was revoked, before the job starts is
  refused.
- **Routines.** A routine built by Dana sends from Dana's calendar. The
  approval screen names her. An admin cannot approve a version that names
  another member without that member's consent. A routine built by an API
  key cannot list Calendar tools. When Dana disconnects or leaves, the next
  run pauses the routine with `account_owner_unavailable`; another member
  takes it over with their own calendar. A test run sends nothing.
- **Hosted.** The bundle loads in the hosted catalog with the OAuth client
  set, and a live connect, sync and create pass on retainer.tamloot.cc.

## 11. Open questions

1. **Book on another calendar?** Meetings are created only on the primary
   calendar. A work calendar shared into a personal account would send
   invites from the personal address, so a "book meetings in" choice needs
   its own decision.

## 12. Check these first

- Our Google client's consent screen is verified for `calendar.events`. If
  not, Google shows members an "unverified app" warning and caps the app at
  100 users until it is.
- Google returns `nextSyncToken` for a first list bounded by `timeMin` and
  `timeMax`. If it does not, the first sync lists without bounds and the
  bundle filters to the window.
- The ID token's `email` for a Workspace account with aliases is the
  primary address, which is what Google puts in `self` guest entries.

## 13. Deferred

Booking on calendars other than the primary, push notifications, replying to invitations, attachments,
approvals before sending (agent.md §6.4), connected MCP agents calling the
tools, Google Workspace rooms as resource calendars, publishing entries
written in Retainer to Google automatically, and creating People from
meeting guests.

## References

- [Calendar API scopes](https://developers.google.com/workspace/calendar/api/auth)
- [Synchronize resources efficiently](https://developers.google.com/workspace/calendar/api/guides/sync)
- [Events: insert](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert)
- [Create events, including Meet](https://developers.google.com/workspace/calendar/api/guides/create-events)
- [OAuth 2.0 for web server apps](https://developers.google.com/identity/protocols/oauth2/web-server)
