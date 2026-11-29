# Calendar

Status: proposal, 2026-11-30. Not implemented. If accepted it amends
`ARCHITECTURE.md` §1.1, §1.3, §1.4 and §6.2 when built. Its first provider
is the [Google Calendar extension](extensions-google-calendar.md). Booking
([booking-extension.md](booking-extension.md)) adopts it later.

## 1. The idea

Retainer has two classes of object. An **entity** has a lifecycle: a person,
a deal. An **event** is something that happened, logged once as evidence: a
call, an email. A meeting next Tuesday is neither. It is planned, it can
move or be cancelled, and it is often in the future, where an event cannot
be (`occurred_at` may not be in the future, ARCHITECTURE.md §4.1).

Workspaces already build such objects by hand. The Clinic template has an
Appointment with a `startsAt` and a status. Real estate has a Viewing.
Booking planned its own Booking object, and the first Google Calendar draft
added a Meeting object. Each is ordinary fields that Retainer does not
understand, so none of them can answer "what is on Tuesday" or "when is
Dana free".

This spec adds a third class, **calendar**. A calendar object's records are
**entries**: something scheduled for a time. Core gives the class:

1. **Built-in time fields** that every entry has: start, end, all-day, time
   zone, status, and whether it blocks time.
2. **Participants and `about` links**, the ones events already use.
3. **One way for providers to write entries.** Google, later Outlook and
   Booking, send their copies of a meeting, and core keeps one entry per
   meeting even when it sits in several members' calendars.
4. **Busy times.** Who is busy when, across members' calendars and, later,
   rooms and other resources.

Entries are records. Views, search, routines, per-record access and history
work for them as for any record.

### What core does not do

Core never calls Google or any other provider. A provider is an extension:
it signs in, syncs, and creates or moves events through its own tools. Core
stores what providers send and answers questions about it.

Core does not decide whether a slot can be booked. It has no working hours,
buffers or capacity rules, and it does not refuse overlapping entries.
Booking keeps those rules in its own database and keeps the final check.

## 2. Decisions

| Question                                  | Decision                                                                                                       |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| A new class or extra fields on entities?  | A new class, `calendar`, beside `entity` and `event`. Core reads its built-in fields                           |
| Can an entry be in the future?            | Yes. It can also move, change and be cancelled                                                                 |
| Recurring meetings?                       | Each occurrence is its own entry. Core stores no repeat rules                                                  |
| Who writes entries?                       | People and agents, like any record. Providers through the copies endpoint (§5), which makes the entry managed  |
| Can a person edit a provider's entry?     | Not its time, status or participants: those change at the provider. They can link it to records and delete it |
| One meeting in three calendars?           | One entry, joined by organizer, UID and occurrence (§5.2)                                                       |
| Personal events?                          | Never stored with details. A provider's event with no known participant is kept as a busy block only (§5.3)    |
| Overlaps and capacity?                    | Not core's job. Booking and other schedulers keep their own rules                                              |
| A calendar page in the web app?           | Not in v1. Calendar views and record pages show entries (§7)                                                    |

## 3. The calendar class

### 3.1 Core fields

Creating an object with `class: "calendar"` gives it these protected core
fields, like an event type's `title` and `summary` (ARCHITECTURE.md §1.1):

| Field      | Type      | `core_role` | Rule                                                                                  |
| ---------- | --------- | ----------- | ------------------------------------------------------------------------------------- |
| `title`    | text      | `title`     | The label field. Searchable                                                            |
| `summary`  | text      | `summary`   | Agenda or notes. Searchable. Optional                                                  |
| `startsAt` | date_time | `start`     | Required                                                                              |
| `endsAt`   | date_time | `end`       | Required, not before `startsAt`                                                       |
| `allDay`   | boolean   | `all_day`   | Default `false`                                                                       |
| `timeZone` | text      | `time_zone` | An IANA zone, such as `Asia/Jerusalem`. Optional                                       |
| `status`   | select    | `status`    | `confirmed`, `tentative` or `cancelled`. Default `confirmed`. Options are fixed        |
| `showAs`   | select    | `show_as`   | `busy` or `free`. Default `busy`. Whether the entry blocks time                        |

An all-day entry starts at the start of its first day in `timeZone` (UTC
when it has none) and ends at the start of the day after its last day. The
web app shows it as dates.

The values are ordinary assertions in `records.data`, so write rules,
history and views apply. A derived table, `calendar_entries`, keeps
`(workspace_id, record_id, starts_at, ends_at, status, show_as)` in step with
`records.data`, as `record_links` follows relation assertions. It is
indexed for range queries: "entries that overlap Tuesday".

The names `participants`, `about`, `calendars`, `type` and `via` are
reserved on calendar types, as on event types. A type's other fields are
ordinary fields: an Appointment's `attendance`, a Meeting's `location`.

### 3.2 Participants and about

Entries use the participant and `about` links events use (`event_links`,
ARCHITECTURE.md §1.3), with the same matching by email and the same `via`
in lists. The link routes (`POST /v1/events/:id/links` and the routes that
remove a participant or an `about` record) accept an entry's ID too, and
`upsert_record` on a calendar type takes `participants` and `about`.

Providers set two more things on a participant, and others may too:

- `role`: `organizer` or `guest` for a provider's entries.
- `response`: `accepted`, `declined`, `tentative` or `needs_action`. A new
  nullable column on `event_links`.

`rollUpEvents` rolls entries up exactly as it rolls up events, so a company
whose relation rolls up can see its people's meetings.

### 3.3 Calendars

A **calendar** is a column of time that entries occupy. Table `calendars`:

| Column                          | Holds                                                                       |
| ------------------------------- | --------------------------------------------------------------------------- |
| `id`, `workspace_id`            | RLS by workspace                                                            |
| `kind`                          | `member` (a person's calendar) or `resource` (a room, a chair, a host)      |
| `owner_id`                      | For `member`: the workspace member                                          |
| `record_id`                     | For `resource`: optional, the record it stands for, such as a Room          |
| `name`, `time_zone`             | For display and for reading "Tuesday afternoon"                             |
| `installation_id`, `connection_id` | The provider connection that syncs it, if any                            |
| `synced_at`                     | The provider's last complete sync, for freshness (§6)                       |
| `state`                         | `active` or `disconnected`                                                  |

A member calendar is created when a provider connection is verified, one
per synced provider calendar. A resource calendar is created by an admin
through `POST /v1/calendars`, or by a provider for its own resources, such
as Booking's hosts and rooms. Deleting a calendar is an admin's action and
removes its busy blocks; entries stay.

An entry occupies calendars through `calendar_entry_calendars
(entry, calendar, origin)`: `origin` is `copy` when a provider's copy put it
there (§5) and `direct` when a person or agent did. Writing `calendars` on
an entry sets its direct ones. A provider's entry can also be placed on a
resource directly, for example a meeting a person assigns to Room 2.

## 4. Entries written in Retainer

A person or an agent creates an entry with `upsert_record`, like any record:
"Lunch with Dana, Thursday 13:00 to 14:00". A clinic's receptionist types
an appointment the same way. These entries are not tied to any provider:
editing them is an ordinary write, dragging one in a calendar view moves
it, and deleting it deletes it.

They are not sent to Google. Publishing a Retainer entry to a member's
calendar is a provider's tool, called on purpose (the Google Calendar
extension's create tool, for example). Automatic two-way sync of native
entries is deferred.

## 5. Entries from providers

### 5.1 The copies endpoint

`POST /v1/calendar/copies`, for a live extension run or a standalone app's
grant. The installation must hold an approved `calendar` binding with
write access, and every copy names a calendar of the caller's own
connection, or one of its installation's resource calendars. Copies carry
the connection generation and are refused when it is stale, as source
writes are (extensions.md §10). At most 50 copies a request.

```ts
type Response = 'accepted' | 'declined' | 'tentative' | 'needs_action';
type CalendarCopy = {
  calendar: string;            // a calendar ID the caller owns
  sourceItemId: string;        // the provider's ID for this copy, on this calendar
  updated: string;             // the provider's last change to this copy
  gone?: true;                 // cancelled, deleted, or no longer on this calendar
  key: {                       // joins copies of one meeting (§5.2)
    organizer: string;         // email
    uid: string;               // the iCalendar UID
    occurrence?: string;       // original start, for one occurrence of a recurring meeting
  };
  self?: { organizer: boolean; response?: Response };
  entry: {
    title: string; summary?: string;
    startsAt: string; endsAt: string; allDay: boolean; timeZone?: string;
    status: 'confirmed' | 'tentative' | 'cancelled'; showAs: 'busy' | 'free';
    participants: Array<{ email: string; name?: string; role: 'organizer' | 'guest';
                          response?: Response; resource?: boolean }>;
    fields?: Record<string, unknown>; // the binding's own fields, by binding key
  };
};
```

Each copy is stored in `calendar_copies`: one row per calendar and
`sourceItemId`, with its key, the normalized copy, `updated`, and a `state`
of `live`, `withdrawn` or `frozen`. A copy marked `gone`, one whose member
declined, and one a full scan no longer finds (§5.6) is `withdrawn`.

### 5.2 One entry per meeting

Copies of one meeting share a key: SHA-256 of the organizer's lowercased
email, the UID and the occurrence. The UID is the iCalendar UID, which
Google and Outlook both keep, so their copies of one invite join.

For each copy, the server locks the key, stores the copy and recomputes the
entry in the same transaction:

1. The organizer's own copy wins while it is live.
2. Otherwise the live copy with the latest `updated` wins.
3. Otherwise the frozen copy with the latest `updated` wins.
4. Participants are the union across live and frozen copies, with the
   winning copy's roles and responses.
5. `status` comes from the winning copy. With no live or frozen copy left,
   it is `cancelled`.
6. The entry occupies the calendars of its live and frozen copies.

The winning values are written as the installation's integration actor.
An entry written this way is **managed**: only this recompute writes its
core fields, its participants and its binding fields. A person or agent who
tries gets `409 entry_managed`, and the web app shows them read-only, which
also turns off drag in calendar views. People can still add `about` links,
write the type's other fields and place it on resource calendars.

Deleting a managed entry hides it, and later copies with its key do not
bring it back, as a deleted source item stays retracted (extensions.md §10).

A new key with no qualifying copy (§5.3) creates no entry.

### 5.3 Which copies become entries

The binding declares which of its copies qualify:

- `participants` (member calendars): a copy qualifies when at least one
  participant, other than the calendar's owner and resources, matches
  exactly one live record through the binding's match field, usually a
  Person's emails. Compare trimmed and lowercased.
- `all` (a workspace's own scheduler, such as Booking): every copy
  qualifies.

A copy that does not qualify is stored as a **busy block** only:
`calendar_busy (calendar, source_item_id, starts_at, ends_at)`, with no
title, participants or text. A personal dentist appointment blocks the
member's time and nothing else about it is kept. If it later qualifies, for
example because its guest becomes a Person, the next copy turns it into an
entry and removes the block. An entry that loses its last qualifying copy
keeps its values; core does not delete it.

### 5.4 Disconnect

Disconnecting a provider connection marks its calendars `disconnected`, its
copies `frozen` and deletes its busy blocks. Frozen copies keep their last
values, so a member leaving does not cancel their past meetings, but a live
copy from another member wins over them. Reconnecting the same provider
account makes them live again at the next full sync.

### 5.5 Freshness

Each provider reports a complete sync with
`POST /v1/calendar/calendars/:id/synced`, which sets `synced_at`. Busy
answers (§6) say how fresh each calendar is.

### 5.6 Full scans

A provider that rescans a window calls `POST /v1/calendar/scans` with the
calendar and the window, sends every copy it finds, and closes the scan. On
close, core withdraws this calendar's copies and busy blocks inside the
window that were last seen before the scan started. A copy changed during
the scan is kept.

## 6. Busy times

`POST /v1/calendar/busy`, and the Retainer tool `find_busy_times` (in the
agent's and MCP's read tools):

```ts
// request
{ calendars?: string[]; members?: string[]; from: string; to: string }
// at most 20 calendars or members, at most 62 days
// response
{ calendars: Array<{
    id: string; kind: 'member' | 'resource'; owner?: string; name: string; timeZone: string | null;
    busy: Array<{ start: string; end: string }>;   // merged intervals
    syncedAt: string | null; stale: boolean;      // no complete sync in the last 30 minutes
  }> }
```

A calendar is busy during its busy blocks and during entries that occupy
it, have `showAs: busy`, are not `cancelled`, and that its owner has not
declined. Overlapping intervals are merged. A `disconnected` calendar
returns no busy times and `stale: true`. The answer holds times only, no
titles, so every workspace member and agent with read access may ask it.

An agent finds a free slot for the member and Dana from this, then books it
with a provider's tool. Booking reads the same answer for its hosts, and
still checks its own capacity when it books (§1, "What core does not do").

## 7. Reading entries

- **Queries.** `query_records` on a calendar type filters and sorts on the
  core fields, `calendars` (`containsAny`) and `linked`, like events. The
  reserved object name `calendar` queries every calendar type at once,
  ordered by `startsAt`, as `event` does for events.
- **A record's context.** Context packs and `get_record` add `upcoming`: the
  next five entries attached to the record (participant, `about`, field or
  rollup) that are not cancelled. `GET /v1/records/:id/calendar` pages
  through them by `startsAt`, past or future.
- **The timeline.** `get_timeline` gains an `entry` item for entries that
  have started, at their `startsAt`. Upcoming entries are in `upcoming`, not
  the timeline, which shows how a record got where it is.
- **Views.** A calendar view on a calendar type defaults its `dateField` to
  `startsAt` and draws each entry to its `endsAt`. Managed entries cannot be
  dragged.
- **Search** matches `title` and `summary`, and any searchable field of the
  type.

Routines react to entries with ordinary `record` triggers. A trigger that
fires a set time before an entry starts is deferred (§12).

## 8. Three cases

The class must handle these with no special code.

**A meeting in three members' calendars.** Dana from Acme invites Maayan,
Noa and Lior. Each has Google Calendar connected, so three copies arrive,
from three connections, with one key. One Meeting entry exists, occupying
three member calendars, with Dana matched as a participant. Lior declines:
his copy is withdrawn, his calendar is free at that time, and the meeting
stays as it was for the others. Dana cancels: every copy comes back
cancelled, and the entry is `cancelled`.

**A Booking appointment.** Booking's binding is a calendar type with
`qualify: all`. It registers its hosts and rooms as resource calendars. A
booking for a dentist and a chair is one copy per resource, with one key,
the booking ID, so it is one managed entry on two resource calendars.
Booking's capacity check happens in Booking before it sends anything. Its
hosts' Google calendars are member calendars, so Booking can ask
`find_busy_times` for them instead of reading Google itself.

**A room reservation.** An admin creates "Room 2" as a resource calendar,
linked to a Room record. A person or agent places a meeting on it by adding
the room to the entry's `calendars`. `find_busy_times` for Room 2 then shows
it busy. Nothing stops a second meeting from taking the same room at the
same time: a room scheduler with rules would be a provider, like Booking.

## 9. Templates

There are no users, so templates change in place, with no migration of
existing workspaces:

- Clinic's **Appointment** becomes a calendar type. Its `startsAt` becomes
  the core field. Its status splits: `scheduled` and `confirmed` become the
  core `confirmed`, `cancelled` the core `cancelled`, and `completed` and
  `no_show` move to a new select, `attendance` (`attended`, `no_show`). Its
  `person` relation stays.
- Real estate's **Viewing** changes the same way. Its `date` becomes
  `startsAt`.

The Starter template adds no calendar type. The Google Calendar extension
creates **Meeting** through its binding.

## 10. Platform pieces

| Piece                                   | Where                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------- |
| The `calendar` class and its core fields | Schema engine: class, `core_role` values, protection, reserved names                 |
| `calendar_entries`                      | Derived from assertions, like `record_links`                                           |
| Participant `response`, links on entries | `event_links`; the link routes accept entries                                        |
| `calendars`, `calendar_entry_calendars` | New tables, RLS by workspace                                                           |
| Copies, busy blocks, scans, freshness   | `calendar_copies`, `calendar_busy`, `POST /v1/calendar/copies`, `/scans`, `/synced`    |
| Managed entries                         | Write refusal `entry_managed`; delete hides and blocks re-creation                     |
| Busy                                    | `POST /v1/calendar/busy`, `find_busy_times`                                            |
| Reads                                   | `calendar` in `query_records`, `upcoming`, `GET /v1/records/:id/calendar`, timeline `entry` |
| Bindings                                | A `calendar` binding class with `qualify` and a match field, in `@retainer/extension`  |
| Web                                     | Core fields and managed entries read-only; `upcoming` on the record page               |

The server code is a new folder, `calendar/`, in the Core layer beside
`records` and `sources` (ARCHITECTURE.md §8). It has no provider names in
it.

## 11. Delivery

| PR | Contains |
| --- | --- |
| 1 | The class: core fields, `calendar_entries`, links and `response`, queries, `upcoming`, timeline, views, the template changes |
| 2 | Providers: calendars, copies, managed entries, busy blocks, scans, `find_busy_times`, and Google Calendar sync as the first provider |
| 3 | Google Calendar scheduling: its tools, member tools in the agent chat and a routine's account owner ([extensions-google-calendar.md](extensions-google-calendar.md)) |

Generate migrations with `pnpm db:generate --name calendar_class` and
`--name calendar_copies`. ARCHITECTURE.md is updated in the PR that builds
each part.

### Acceptance tests

Integration tests against real Postgres. Rules named serialized or atomic
get concurrent tests (CLAUDE.md).

- **The class.** A calendar type has its core fields, protected. An entry
  with `endsAt` before `startsAt` is refused. A future entry is accepted.
  An all-day entry spans whole days in its zone. A calendar view drags a
  native entry, and the move is an ordinary write.
- **Links.** Participants match by email as for events; an ambiguous email
  matches no one. `about` links and rollups show entries on a company.
- **One entry.** Three copies with one key, sent concurrently from three
  connections, make one entry on three calendars. The organizer's copy wins;
  without it, the latest `updated` wins. One guest's withdrawal leaves the
  entry; all withdrawn makes it `cancelled`.
- **Managed.** A person's write to a managed entry's time is refused with
  `entry_managed`; adding an `about` link works. A deleted managed entry
  does not come back with the next copy.
- **Personal events.** A copy with no known participant leaves only a busy
  block: no title, participants or summary stored anywhere. When its guest
  becomes a Person, the next copy makes an entry and removes the block.
- **Disconnect.** Copies freeze and keep their values; busy blocks go;
  another member's live copy still updates a shared entry. A copy with an
  old generation is refused.
- **Scans.** A scan withdraws copies it did not see, but not one changed
  after it began.
- **Busy.** Busy merges blocks and entries, skips cancelled, free and
  declined ones, returns no titles, and marks a calendar stale after 30
  minutes without a complete sync. A resource calendar with a direct entry
  is busy.
- **Reads.** `query_records` on `calendar` spans types by `startsAt`.
  `upcoming` lists the next five, without cancelled ones. The timeline
  shows started entries only.
- **Templates.** A workspace started from Clinic has Appointment as a
  calendar type with `attendance`.

## 12. Open questions

1. **Do past entries count as contact?** Last contact reads events today. A
   meeting that took place with Dana could count too. Recommendation: yes,
   in the last-contact extension, from entries that have ended, are not
   cancelled and that the participant did not decline. Not in this spec.
2. **A trigger before an entry starts?** "An hour before a customer
   meeting, write a brief" needs a time-relative trigger in routines.
   Recommendation: the next routines change, built on `calendar_entries`.
3. **A calendar page?** A page with my week and my team's week.
   Recommendation: later; calendar views and `upcoming` cover v1.

## 13. Deferred

Repeat rules in core, publishing native entries to a provider
automatically, room providers such as Google Workspace rooms, capacity or
overlap rules in core, time-relative routine triggers, a calendar page,
and Outlook and CalDAV providers.
