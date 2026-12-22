# Calendars

Status: implemented. See `ARCHITECTURE.md` §1.1, §1.3 and §6 and `FRONTEND.md`. Its first
provider is the [Google Calendar extension](extensions-google-calendar.md).
Booking ([booking-extension.md](booking-extension.md)) adopts it later.
Prior art: Macro's calendar (`crates/calendar_events`,
`docs/design/calendar-team-sharing.md` and `apps/web/src/features/calendar`
in the Macro repo).
How the Calendar page draws meetings is in
[calendar-display.md](calendar-display.md).

## 1. The idea

The calendar is part of Retainer itself, like records and activity. Members
connect their calendars, and Retainer shows their meetings on a Calendar
page, on the records of the people they meet, and to every agent. Nobody
creates an object for it: not an admin, not a template, not an extension.

Retainer has entities, which have a lifecycle, and events, things that
happened. A meeting next Tuesday is neither: it is planned, it can move or
be cancelled, and it is often in the future, where an event cannot be
(`occurred_at` may not be in the future, ARCHITECTURE.md §4.1). So core
keeps **calendar entries**: things scheduled for a time.

Core gives:

1. **Entries**, with fixed fields that core understands: start, end,
   all-day, time zone, status, and whether the entry blocks time. They link
   to people and records the way events do.
2. **One way for providers to write entries.** Google, later Outlook and
   Booking, send their copies of a meeting, and core keeps one entry per
   meeting even when it sits in several members' calendars.
3. **Busy times** for sources configured to share only busy time. An
   imported event, with or without guests, is shared with teammates.
4. **Where people see it**: a Calendar page, a Calendar tab on records, and
   tools for agents.

### What core does not do

Core never calls Google or any other provider. A provider is an extension:
it signs in, syncs, and creates or moves events through its own tools. Core
stores what providers send and answers questions about it.

Core does not decide whether a slot can be booked. It has no working hours,
buffers or capacity rules, and it does not refuse overlapping entries.
Booking keeps those rules in its own database and keeps the final check.

## 2. Decisions

| Question                                  | Decision                                                                                                    |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Does anyone create an object?             | No. Entries are records of one system type that core seeds in every workspace (§3.1)                        |
| Can an entry be in the future?            | Yes. It can also move, change and be cancelled                                                              |
| Recurring meetings?                       | Each occurrence is its own entry. Core stores no repeat rules                                               |
| One meeting in three calendars?           | One entry, joined by organizer, UID and occurrence (§5.2)                                                    |
| Who sees an imported event? | The workspace and its agents, including solo, personal and private events (§5.3) |
| Busy time only? | For sources set to block booking (§5.7) |
| Can a person edit a provider's entry?     | Not its time, status or participants: those change at the provider, through the agent. They can delete it   |
| When can a slot be considered free?       | Only within fresh coverage for every requested member or calendar (§6)                                      |
| Overlaps and capacity?                    | Not core's job. Booking and other schedulers keep their own rules                                           |
| A Calendar page?                          | Yes, in v1. Read-only: changes go through the agent (§7.1)                                                  |
| Templates' Appointment and Viewing?       | Unchanged in v1. They stay ordinary objects                                                                 |

## 3. Entries

### 3.1 The calendar entry type

Core seeds one protected system type, **Calendar entry**
(`calendarEntry`), with a fixed universal ID, in every workspace at
creation and on upgrade, as it seeds the hidden types (ARCHITECTURE.md
§1.1). Its class is `calendar`, a third class beside `entity` and `event`
that only core uses: no workspace, template, agent or extension can create
an object of it, add fields to it or change it.

Unlike the hidden types, it is readable: `describe_schema` lists it as a
system type, and query, record, search and routine trigger routes work on
it. It is not listed among Records or Activity in the web app's sidebar,
and views cannot be made of it; the Calendar page (§7.1) shows it instead.

| Field            | Type      | Rule                                                                                      |
| ---------------- | --------- | ----------------------------------------------------------------------------------------- |
| `title`          | text      | The label. Searchable. "(No title)" when a provider has none                               |
| `summary`        | text      | Agenda or notes. Searchable. At most 8,000 characters                                     |
| `startsAt`       | date_time | Required                                                                                  |
| `endsAt`         | date_time | Required, not before `startsAt`                                                           |
| `allDay`         | boolean   | Default `false`                                                                           |
| `timeZone`       | text      | An IANA zone, such as `Asia/Jerusalem`. Optional                                           |
| `status`         | select    | `confirmed`, `tentative` or `cancelled`. Default `confirmed`                              |
| `showAs`         | select    | `busy` or `free`. Default `busy`. Whether the entry blocks time                           |
| `location`       | text      | An address or a room's name. At most 500 characters                                       |
| `conferenceLink` | links     | Meet, Zoom or another link to join                                                        |
| `sourceLink`     | links     | Opens the entry where it came from: Google Calendar, a Booking page                       |
| `source`         | text      | Which provider writes it, such as `google-calendar`; empty for an entry written in Retainer |

An all-day entry starts at the start of its first day in `timeZone` (UTC
when it has none) and ends at the start of the day after its last day. It
is shown as dates.

The values are ordinary assertions in `records.data`, so write rules and
history apply. A derived table, `calendar_entries`, keeps `(workspace_id,
record_id, starts_at, ends_at, status, show_as)` in step with
`records.data`, as `record_links` follows relation assertions. It is
indexed for range queries: "entries that overlap Tuesday".

### 3.2 Participants and about

Entries use the participant and `about` links events use (`event_links`,
ARCHITECTURE.md §1.3). Participants match records by email exactly as for
events, through the workspace's unique email fields; an address claimed by
two records matches neither. A guest without a match is kept as a normalized
email address with an unmatched reason. When a shared live entity first
claims that address uniquely, an unresolved managed entry gets its link in
the same transaction as the winning email assertion. A copy arriving
concurrently shares a workspace lock with email claim additions: either the
copy sees the claim or the claim sees the unresolved link. A late link
adds a `links` change for the calendar entry when the claim commits. A
participant whose match is ambiguous or points to a deleted record keeps
that reason.
Personal records do not become participants of shared entries.
The link routes (`POST /v1/events/:id/links`
and the routes that remove a participant or an `about` record) accept an
entry's ID too.

A participant also has:

- `role`: `organizer` or `guest` for a provider's entries.
- `response`: `accepted`, `declined`, `tentative` or `needs_action`. A new
  nullable column on `event_links`.

`about` names what a meeting concerns, such as a deal, as for events. An
entry appears on a record as a participant or through `about`, with `via`
saying which, and `rollUpEvents` rolls entries up too, so a company whose
people's relation rolls up sees their meetings.

### 3.3 Calendars

A **calendar** is a column of time that entries occupy. Table `calendars`:

| Column                             | Holds                                                                 |
| ---------------------------------- | --------------------------------------------------------------------- |
| `id`, `workspace_id`               | RLS by workspace                                                      |
| `kind`                             | `member` (a person's calendar) or `resource` (a host, a room, a chair) |
| `owner_id`                         | For `member`: the workspace member                                    |
| `record_id`                        | For `resource`: optional, the record it stands for                    |
| `name`, `time_zone`                | For display, and for reading "Tuesday afternoon"                      |
| `installation_id`, `connection_id` | The provider connection that syncs it                                 |
| `sync_interval`                    | How often the provider syncs it, which sets freshness (§5.5)          |
| `synced_at`                        | The provider's last complete sync                                     |
| `covered_from`, `covered_to`       | The window covered by the last complete reconciliation, for calendars that sync bounded windows (§5.5) |
| `state`                            | `syncing` (first sync not done), `active` or `disconnected`            |
| `sources_revision`, `sources_listed` | The member's source choices (§5.7)                                  |

A member calendar is created when a provider connection is verified. A
resource calendar is created by a provider for its own resources, such as
Booking's hosts and rooms. Resource calendars created by hand wait for a
room provider (§12).

An entry occupies calendars through `calendar_entry_calendars (entry,
calendar)`, set from its copies (§5.2).

## 4. Entries written in Retainer

An agent can write an entry with `upsert_record` on `calendarEntry`, like
any record: "Lunch with Dana, Thursday 13:00 to 14:00", when no provider is
connected. It occupies no calendar and blocks no one's time, since core
cannot know whose time it is. Editing or deleting it is an ordinary write.

It is not sent to Google. Putting a meeting in a member's calendar is a
provider's tool (the Google Calendar extension's create tool), called on
purpose.

## 5. Entries from providers

### 5.1 The copies endpoint

A provider's release declares `calendar: { qualify: 'guests' | 'all' }`
in its manifest. The install preview describes the sharing and the admin
approves the grant. Legacy releases can still declare `participants`. The
provider creates no object and declares no binding for it.

`POST /v1/calendar/copies` takes copies from a live extension run or a
standalone app's grant. Every copy names a calendar of the caller's own
connection, or one of its installation's resource calendars. Copies carry
the connection generation and are refused when it is stale, as source
writes are (extensions.md §10). At most 50 copies for one calendar per request. Open an incremental observation at
`POST /v1/calendar/observations` or a full observation at `POST /v1/calendar/scans`.
Send its token and connection generation with each copy batch.

```ts
type Response = 'accepted' | 'declined' | 'tentative' | 'needs_action';
type CalendarCopy = {
  calendar: string;            // a calendar ID the caller owns
  sourceItemId: string;        // the provider's ID for this copy, on this calendar
  source?: string;             // the source's key (§5.7); omitted for the primary
  updated?: string;            // the provider's last change, when supplied
  // Live entries carry the key, self and entry below.
} & ({
  change: 'entry';
  key: {                       // joins copies of one meeting (§5.2)
    organizer: string;         // email
    uid: string;               // the iCalendar UID
    occurrence?: string;       // original start, for one occurrence of a recurring meeting
  };
  self?: { organizer: boolean; response?: Response };
  entry: {
    title: string; summary?: string;
    startsAt: string; endsAt: string; allDay: boolean; timeZone?: string;
    status: 'confirmed' | 'tentative'; showAs: 'busy' | 'free';
    location?: string; conferenceLink?: string; sourceLink?: string;
    participants: Array<{ email: string; name?: string; role: 'organizer' | 'guest';
                          response?: Response; resource?: boolean }>;
  };
} | {
  change: 'busy_only';         // redacted to time and availability
  startsAt: string; endsAt: string; showAs: 'busy' | 'free';
} | {
  change: 'withdraw' | 'cancel'; // addressed by calendar and sourceItemId
});
```

Core tracks the last accepted revision per calendar and `sourceItemId`,
including for busy-only and withdrawn items. Each scan, incremental read or
provider mutation obtains a server-issued ordering token for that calendar
before reading or changing provider state. Retries of the same observation
reuse its token. Core rejects obsolete connection generations, ignores
observations from older tokens and ignores `updated` values older than the
last known provider timestamp for the item. Replaying the same observation
has no effect. A later observation with the same provider timestamp can
apply new source choices or the guest-sharing grant. Keep order and removal
metadata even after a row stops contributing details or busy time.

A `withdraw`, a decline or a missing copy found by a full scan (§5.6)
removes only that calendar's contribution. A `cancel` from the organizer's
verified member calendar, or a scheduler with authority over the entry it
published, cancels the meeting. Resolve the target from that calendar's
stored copy and verify its authority. With no authoritative stored copy,
treat cancellation as a withdrawal.

### 5.2 One entry per meeting

Copies of one meeting share a key: SHA-256 of the organizer's lowercased
email, the UID and the occurrence. The UID is the iCalendar UID, which
Google and Outlook both keep, so their copies of one invite join.

Macro keeps each person's copy separate, because in Macro each viewer sees
only what their own copy shows. In Retainer the whole workspace sees one
shared meeting, so one entry is simpler and keeps a meeting from showing
three times on Dana's record.

For each copy, the server locks the key, stores the copy and recomputes the
entry in the same transaction:

1. An authoritative cancellation takes precedence over live and frozen
   copies and removes the meeting from busy-time calculations for copies
   associated with that meeting. A redacted copy has no meeting key and
   stops blocking when its own source withdraws or cancels it. Only a newer
   live observation from the cancelling authority can clear its cancellation.
2. Otherwise the organizer's own copy wins while it is live.
3. Otherwise the live copy with the latest `updated` wins, then the frozen
   copy with the latest `updated`. Break ties by calendar ID and provider
   item ID. Use the server observation time if `updated` is absent.
4. Participants are the union across live and frozen copies,
   with the winning copy's roles and responses.
5. `status` comes from the winning copy unless the meeting was cancelled.
   With all copies withdrawn, the entry becomes `cancelled`.
6. The entry occupies the calendars of its live copies.

The values are written as the installation's integration actor, with
`source` set to the provider. An entry written this way is **managed**:
only this recompute writes its fields and participants. A person or agent
who tries gets `409 entry_managed`; they ask the agent to change it at the
provider instead. They can still add and remove `about` links.

Deleting a managed entry hides it, and later copies with its key do not
bring it back, as a deleted source item stays retracted (extensions.md §10).

### 5.3 Which copies become entries

Every entry copy contributes details, whether or not it has a guest and
whatever its visibility at the provider. Each recurring occurrence has its
own entry. The manifest's `qualify` names the grant:

- `guests` and `participants` are member-calendar grants. Their names are
  older than this rule and are kept so installations need no new approval.
- `all` is a workspace's own scheduler, such as Booking.

An event from a busy-only source has no retained title, participant, link,
or meeting key. A blocking item with a positive duration produces a **busy
block**. A free item produces no interval. Core keeps only the provider
item's identity, times and the ordering metadata needed to handle retries
and scans. A declined copy is withdrawn. An organizer cancellation still
cancels the meeting across copies as in §5.2.

When a copy moves to a busy-only source, remove its details immediately.
Rebuild from other contributing copies, and remove historical provider
assertions that could contain the redacted copy's contents. If no copy
with details remains, retract the entry and clear its details from search
and readable history. Keep user-authored annotations under the existing
access rules. Details from a separate copy of the same meeting can still
be shared.

A copy carries up to 200 participants. The combined entry keeps up to 200
distinct addresses, with the winning copy first in the union. Google reserves a position
for the organizer and prefers guests over resources when truncating. The
entry shows the retained participants; additional guests are omitted and
the provider may supply only a partial list. Search indexes the entry's
ordinary searchable fields. A guest address in the participant list alone
is not a full-text search term.

### 5.4 Disconnect

Disconnecting a provider connection marks its calendars `disconnected`, its
copies `frozen` and deletes its busy blocks. Frozen copies keep their last
values, so a member leaving does not cancel their past meetings, but a live
copy from another member wins over them. Reconnecting the same provider
account makes them live again at the next full sync.

### 5.5 Freshness

A provider reports each complete sync with
`POST /v1/calendar/calendars/:id/synced`, which sets `synced_at`. A completed
reconciliation records its covered window. Incremental sync can refresh
that window but cannot extend it. Borrowed
from Macro: a calendar is **fresh** until its next sync is 45 minutes
overdue (`synced_at + sync_interval + 45 minutes`), and **stale** after.
A calendar still on its first sync, or disconnected, is **not ready**.
An active resource calendar that accepts direct provider writes and has no
sync schedule is current from its stored entries. It needs no sync timestamp.
Busy answers say which (§6), so the agent can tell a person "Dana's
calendar hasn't synced since this morning", and Booking can refuse to offer
slots for a host whose calendar is stale.

### 5.6 Full scans

A provider that rescans a window calls `POST /v1/calendar/scans` with the
calendar and the window, sends every copy it finds, and closes the scan. On
close, core withdraws this calendar's copies and busy blocks inside the
window that were last seen before the scan started. A stale scan cannot
withdraw an item accepted under a newer ordering token, or advance coverage
or freshness after a newer scan has completed.

Google Calendar adopts the `calendar_guests` grant through an admin-approved
extension upgrade. Existing healthy member connections and source choices
stay in place. The next scheduled sync (or continuation) abandons the
old-release checkpoint and starts a full scan of chosen calendars within the
configured sync window. The checkpoint marks the new scan complete only
after core closes it successfully, so subsequent passes can use incremental
sync again.

Events that release kept as busy time, being solo or private, need no new
grant. The extension upgrades on its own, and the nightly reconcile rewrites
them as entries.

### 5.7 Sources: which of the member's calendars sync

A member's provider account usually holds several calendars: their own,
a work calendar shared into it, family and subscribed ones. Each is a
**source** of their member calendar, with a mode the member picks:

| Mode     | Shown as                                | Effect                                                         |
| -------- | --------------------------------------- | -------------------------------------------------------------- |
| `import` | Import meetings (implies Block booking) | Copies become entries (§5.3) |
| `busy`   | Block booking times only                | Blocking items share only their busy time |
| `off`    | Neither box                             | Nothing is stored                                              |

Table `calendar_sources (calendar_id, key, name, is_primary, mode,
position)`, plus `calendars.sources_revision` and `calendars.sources_listed`.
`key` is the provider's calendar ID. The primary source is the account's
own calendar and starts as `import`; every other source starts `off`.

- **The provider lists them.** `PUT /v1/calendar/calendars/:id/sources`
  with `{ listed, sources: [{ key, name, primary }] }` replaces the list.
  Known keys keep their mode, new ones start as above, and a source that
  disappears is removed and its copies detached (below). `listed: false` means
  the provider could list only the primary calendar, such as a grant
  without the list permission; the member is told to reconnect.
- **The provider reads the choices.** `GET` on the same path returns
  `{ revision, sources }`. A changed revision tells it to rescan.
- **The member chooses.** `GET /v1/calendar/sources` returns the caller's
  own member calendars with their sources. `PUT /v1/calendar/sources/:id`
  with `{ revision, modes: { [key]: mode } }` saves them, and only the calendar's owner may call it; a stale
  `revision` is refused with `revision_conflict`. Teammates and admins never
  see another member's sources.
- **Core enforces the mode.** A copy names its source in `source`, and a
  copy without one belongs to the primary source. A copy from an `off` or
  unknown source is ignored; an `entry` from a `busy` source is stored as
  `busy_only`. Withdrawals and cancellations are always accepted.
- **Reductions apply immediately.** Switching to busy only redacts that
  source's existing details and keeps its known busy intervals. Switching
  it off detaches the source and removes its occupancy but keeps previously
  shared meeting history. Neither change cancels a meeting. Expanding sync
  again fetches the selected source on the next full scan.
- **Observations know the choices.** A provider opens an observation with
  the source revision it read (`sources`); core refuses it with
  `sources_changed` once the member has saved since, and the provider reads
  the choices again. A save closes every observation already open, so no
  pass can sync old choices into a new revision.
- **A scan reads only chosen sources.** Closing a scan withdraws missing
  copies only from sources that are not `off`.
- **Turning a source on** sets the calendar to `syncing` until the
  provider's next full scan completes, so no one reads a gap in the new
  source's busy time as free (§6).
- **Item IDs.** A copy with a `source` has a `sourceItemId` that starts with
  `<source>/`, so two sources never share an item; core refuses others with
  `invalid_source_item`.
- **Writing goes to the primary source.** A provider's scheduling tools act
  only on primary-source copies (extensions-google-calendar.md §7).

## 6. Reading the calendar

`POST /v1/calendar/query`, and the Retainer tool `get_calendar` in the
agent's and MCP's read tools:

```ts
// request
{ members?: string[]; calendars?: string[]; from: string; to: string;
  busyOnly?: boolean; details?: boolean; objectTimeZone?: string;
  includeLinkedObjects?: boolean }   // at most 20 members or calendars, at most 62 days
// response
{ availability: Array<{
    kind: 'member' | 'calendar'; id: string;
    coverage: 'complete' | 'unknown';
    reason?: 'missing' | 'not_ready' | 'stale' | 'outside_window';
    busy: Array<{ start: string; end: string }>; // merged, clipped
  }>;
  calendars: Array<{
    id: string; kind: 'member' | 'resource'; owner?: string; name: string;
    timeZone: string | null; connected: boolean;
    needsReconnect?: true; // its member connection failed or lost access
    freshness: 'fresh' | 'stale' | 'not_ready'; syncedAt: string | null;
    coveredFrom: string | null; coveredTo: string | null;
    busyBlocks?: Array<{ start: string; end: string }>; // UI, intervals without readable entry details
    entries?: Array<{ id: string; title: string; startsAt: string; endsAt: string;
                      allDay: boolean; timeZone: string | null; status: string; response?: Response }>;
  }> }
```

- **Busy** is the calendar's busy blocks plus its entries that have
  `showAs: busy`, are not `cancelled`, and that its owner has not declined,
  merged in availability[].busy. For member selectors this also includes
  [blocking records](calendar-blocking.md), even without a synced calendar.
  It holds times only. A free time requires complete coverage and no overlap
  with busy intervals. With objectTimeZone, the response includes objectItems
  and their member names in members. `objectItems[].assignedMembers` lists
  current assigned members for blocking objects, independently of actual
  blockers in `blocks`. It is omitted for objects without a blocks setting.
  With `includeLinkedObjects: true`, linked records also appear with
  `linkedEntryId` identifying their meeting in the response.
- **Entries** are left out with `busyOnly`. A member's busy blocks never
  carry details, so reading a colleague's calendar shows their meetings
  and plain busy time for busy-only sources.
- A recorder token can request `details: true` so readable entries also carry `conferenceLink` and
  `location` (both nullable), and `participants` in the same matched and
  unmatched groups as the entry detail, with `name` when available. An
  entry can include `recordingId` for the caller's own recording and
  `eventId` once its readable event has been logged.
- **Coverage.** Return an availability result for every requested member or
  calendar. With no IDs, use the caller's own member ID. Coverage is unknown
  if there is no readable calendar, a relevant calendar is syncing,
  disconnected or stale, or the requested range falls outside its covered
  window. Return any known busy intervals, but a caller may infer a free
  slot only from complete coverage. A disconnected calendar contributes no
  calendar intervals; blocking records still contribute. A resource with direct provider writes and no sync schedule
  has complete coverage while active.

Every workspace member and agent with read access can read every member
calendar. Members cannot hide their busy time in v1 (§11, question 1).
Entry details still require permission to read the underlying record, as
they do in search, context, timeline and the record's Calendar tab.
The companion's recorder token reaches only the signed-in member's own
schedule in the selected workspace and requires browser consent to schedule
access. It can select the member with `members: ["me"]`. Recorder logins
approved before this permission was added retain recording access. Reconnect
Retainer Companion to approve schedule access for those logins.

Other reads:

- **Records.** `query_records` on `calendarEntry` filters and sorts on its
  fields and on `linked`, like events; search matches `title` and
  `summary`.
- **A record's context.** Context packs and `get_record` add `upcoming`: the
  next five entries attached to the record that are not cancelled.
  `GET /v1/records/:id/calendar` pages through its entries by `startsAt`,
  past or future.
- **The timeline.** `get_timeline` gains an `entry` item for entries that
  have started, at their `startsAt`. Upcoming entries stay in `upcoming`.

## 7. Where people see it

### 7.1 The Calendar page

**Calendar** sits in the sidebar under Home. It is read-only in v1: changes
go through the agent ("move my call with Dana to 4").

- **Day, Week, Month and Agenda** share the selected date. Week is the
  desktop default and Agenda is the narrow-screen default. Weeks start on
  Sunday. Agenda lists the week's meetings by day. The browser's time zone is the default,
  with time zones from the selected calendars available for display.
  Today and the current time are marked.
- **My calendar** by default: my entries and my busy blocks. Busy-only
  calendars show blocking time as "Busy".
- **Calendars control.** An anchored panel groups the teammate picker, layer
  visibility and display time zone. A non-default time zone stays visible in
  the toolbar. The picker adds members' calendars beside mine, each in its
  own colour: their imported events, and busy time for busy-only sources.
  Removing a teammate ends their participation in the selected schedule.
  Each synced calendar and mapped object layer can be shown or hidden, with
  all layers visible by default. Display choices are saved per person,
  workspace and browser. Hidden layers still count toward availability.
  Blocking object records follow the selected members, including the
  signed-in person without a connected calendar, plus records without any
  current member. Objects with no blocks setting and key mode show every record.
- **An entry** opens in the side sheet, as a record does: title, time,
  status, participants with matched records linked and their responses,
  `about` records, summary, location, the join link and "Open in Google
  Calendar". Comments and history work as on any record.
- **Freshness.** A single problem banner appears for stale calendars,
  calendars not yet synced, reconnect or connection prompts, and incomplete
  availability. A stale calendar shows when it last synced. One not yet synced
  shows "Syncing your calendar", unless its connection failed or lost access:
  then it says to reconnect, with a link to the Connections tab. If the range
  returns unknown coverage, show whose availability is incomplete.
  Omit the missing-coverage warning for the signed-in person when no
  calendar has been connected, since the connection prompt already explains
  it. All unknown coverage still prevents free gaps.
- **Scheduling.** Select a slot in Day or Week or use Ask agent to schedule.
  The selected start, end and time zone go into an editable Chat draft.
  The person sends the draft from Chat.
- **Empty state.** With no connected calendar: "Connect Google Calendar to
  see your meetings here", linking to the extension's Connections tab.

### 7.2 The record page

- An entity gains a **Calendar** tab beside Activity: upcoming entries
  first, soonest at the top, then past ones, newest first. Each shows how it
  is attached, as Activity does.
- The record's header shows the next meeting, when there is one: "Next:
  Renewal call, Tue 8 Dec, 15:00".

### 7.3 Agents and routines

Agents can include configured record overlays by passing `objectTimeZone` to `get_calendar` (see [calendar objects](calendar-objects.md)).
Agents read the calendar with `get_calendar`, `upcoming` and queries, and
change it through providers' tools. Routines react to entries with ordinary
`record` triggers, such as "when a meeting with a customer is created,
make a prep task".

## 8. Examples

The design must handle these without special code.

**A meeting in three members' calendars.** Dana from Acme invites Maayan,
Noa and Lior. Each has Google Calendar connected, so three copies arrive,
from three connections, with one key. One entry exists, occupying three
member calendars, with Dana matched. Lior declines: his copy is withdrawn,
his time is free, and the meeting stays as it was for the others. Dana
cancels: every copy comes back cancelled, and the entry is `cancelled`.

**A first meeting.** Dana invites someone the workspace has never met.
Both Dana and her teammates see the title, time, guest address and join link.
Companion can pick the same entry for the recording. When someone creates
the guest's record with that email, the past meeting appears on its timeline
immediately. A solo appointment, or one Dana marks private, is shared
the same way.

**A Booking appointment.** Booking declares `qualify: all`. It registers its
hosts and rooms as resource calendars. A booking for a dentist and a chair
is one copy per resource, with one key, the booking ID, so it is one
managed entry on two resource calendars. Booking checks its own capacity
before it sends anything. To offer slots, it reads its hosts' member
calendars with `get_calendar` instead of reading Google itself, and skips
a host whose calendar is stale.

**A room reservation.** A room provider (Booking, or later Google Workspace
rooms) registers "Room 2" as a resource calendar. A meeting in Room 2 is a
copy on that calendar, so `get_calendar` shows the room busy. Core does not
stop a second meeting from taking it: rules for that belong to the
provider.

## 9. Platform pieces

| Piece                                    | Where                                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| The `calendarEntry` system type          | Schema engine: seeded like the hidden types, class `calendar`, protected, fixed fields    |
| `calendar_entries`                       | Derived from assertions, like `record_links`                                               |
| Participant `response`, links on entries | `event_links`; the link routes accept entries                                             |
| `calendars`, `calendar_entry_calendars`  | New tables, RLS by workspace                                                               |
| Copies, busy blocks, scans, freshness    | `calendar_copies`, `calendar_busy`, `POST /v1/calendar/copies`, `/scans`, `/synced`        |
| Managed entries                          | Refusal `entry_managed`; delete hides and blocks re-creation                               |
| Reading                                  | `POST /v1/calendar/query`, `get_calendar`, `upcoming`, `GET /v1/records/:id/calendar`, timeline `entry` |
| The manifest's `calendar` declaration    | `@retainer/extension`; the install preview                                                 |
| Web                                      | The Calendar page, the record's Calendar tab and next-meeting line                         |

### 9.1 Code boundaries

`packages/server/src/calendars/` is a Core-layer folder beside `records` and
`sources` (ARCHITECTURE.md §8). It owns entry field definitions and time
rules, the `calendar_entries` projection, calendar queries and availability,
and provider-neutral copy reconciliation. Keep entry rules and projection
code separate from provider ingestion so native entries work without a
provider installation.

- **Schema and record writes.** The schema engine uses Calendar's field
  definitions and applies the existing schema rules. The record write path
  calls Calendar to validate the resulting entry and maintain its time
  projection in the same transaction as the assertion write. This applies
  wherever record values are rebuilt. Copy reconciliation uses the existing
  assertion writer with the integration actor in the copy transaction. The
  record writer imports only Calendar's entry rules and projection code;
  those files have no dependency on the writer or copy reconciliation.
- **Links and reads.** Keep participant matching, `about` links, rollups,
  and record visibility in the existing record and event-link paths. Those
  paths explicitly admit calendar entries where specified above. Record
  context and timeline call Calendar's entry queries and keep their existing
  visibility rules. Busy-time queries return only intervals as specified in
  §6.
- **REST, MCP, and web.** REST and MCP handle request parsing and caller
  checks and call the same Calendar operations. Keep Calendar-specific
  web components and helpers together and call them from the existing
  Calendar page and the record's Calendar tab. Shared packages expose wire
  contracts and types used across packages. Calendar's server-side domain
  rules stay in `calendars/`.
- **Providers.** Wire manifest grants and disconnect through the existing
  extension lifecycle. Provider code sends normalized copies and has no
  access to Calendar's tables or internal functions. OAuth, sync cursors,
  and scheduling tools belong to the provider bundle.

Wire these integrations through explicit imports. Add `calendars` to the
Core layer in `scripts/check-layers.mjs` alongside the matching
`ARCHITECTURE.md` change. Calendar uses the existing application and
extension lifecycle.

## 10. Delivery

| PR | Contains |
| --- | --- |
| 1 | Core and the first provider: the system type, calendars, copies, managed entries, busy blocks, scans, freshness, reads and `get_calendar`, and Google Calendar sync |
| 2 | The web app: the Calendar page, the record's Calendar tab and next-meeting line |
| 3 | Google Calendar scheduling: its tools, member tools in the agent chat and a routine's account owner ([extensions-google-calendar.md](extensions-google-calendar.md)) |

Generate migrations with `pnpm db:generate --name calendars`.
ARCHITECTURE.md and FRONTEND.md are updated in the PR that builds each
part.

### Acceptance tests

Integration tests against real Postgres; Playwright for the web. Rules
named serialized or atomic get concurrent tests (CLAUDE.md).

- **The type.** Every new and upgraded workspace has `calendarEntry`. No
  one can add a field to it, change it or create another object of class
  `calendar`. It is not in the sidebar's Records or Activity, and a view of
  it is refused. With no provider installed, an ordinary record write can
  create a future entry and move it, updating its projected interval. An
  all-day entry spans whole days in its zone. An edit that puts `endsAt`
  before `startsAt` leaves the stored record and interval unchanged.
- **Links.** Participants match by email as for events; an ambiguous email
  matches no one. `about` links and rollups show entries on a company.
- **One entry.** Three copies with one key, sent concurrently from three
  connections, make one entry on three calendars. The organizer's copy wins;
  without it, the latest `updated` wins. One guest's decline leaves the
  entry; all withdrawn makes it `cancelled`.
- **Out of order.** Retry an accepted observation, then deliver an older
  update after withdrawal and after a move. Neither restores the old busy
  time or fields. An organizer cancellation clears busy time for every
  copy, even if an attendee's older update arrives afterwards.
- **Managed.** A person's or agent's write to a managed entry is refused
  with `entry_managed`; adding an `about` link works. A deleted managed
  entry does not come back with the next copy.
- **First meetings and privacy.** An unknown guest's meeting shows its
  title, time, guest and join link to the owner and teammates. Creating a
  person or adding their unique email links the past meeting immediately,
  including when a copy and the claim arrive together. Companion can record
  against this entry and inherits the calendar title. Busy-only sources
  share only busy time. A copy switched to busy-only loses its details and
  its readable history.
- **Existing connections and notice.** A release that keeps the same grant
  upgrades on its own, and the nightly reconcile brings in events an earlier
  release kept as busy time. Connect, source settings and the install
  preview explain which event details teammates can see.
- **Disconnect.** Copies freeze and keep their values; busy blocks go;
  another member's live copy still updates a shared entry. A copy with an
  old generation is refused.
- **Scans.** A scan withdraws copies it did not see, but not one changed
  after it began.
- **Freshness.** A calendar is fresh until 45 minutes past its due sync,
  then stale; one on its first sync, or disconnected, is not ready.
- **Reading.** `get_calendar` merges busy blocks and entries, skips
  cancelled, free and declined ones, and returns no details of busy blocks.
  Missing, disconnected, stale, and out-of-window calendars report unknown
  coverage even when there are no intervals. An active resource with no
  sync schedule can report complete coverage. A caller without access to
  an entry sees its busy interval only.
  It reads the caller's own calendar by default and a teammate's when
  named. `upcoming` lists the next five without cancelled ones. The
  timeline shows started entries only.
- **Web.** The Calendar page shows my week with entries and "Busy" blocks,
  adds a teammate's calendar, opens an entry in the side sheet, and shows a
  stale calendar's warning. A Person's Calendar tab lists upcoming then
  past meetings, and the header shows the next one.

## 11. Open questions

1. **Can a member hide their busy time from teammates?** Macro lets a person
   share busy time only, everything, or nothing. Recommendation: not in v1;
   busy time carries no details, and finding a time needs it.

## 12. Deferred

Workspace calendar types (moving templates' Appointment and Viewing onto
the calendar), editing on the Calendar page, repeat rules in core, rooms
created by hand and room providers such as Google Workspace rooms,
capacity or overlap rules in core, publishing entries written in Retainer
to a provider automatically, routine triggers relative to an entry's start,
and Outlook and CalDAV providers.
