# Records that block time

Status: **built** December 22, 2026.

An appointment in Retainer should make its practitioner busy, so nobody books
over it. This is the third step of
[member fields](member-field.md#12-what-this-unlocks-on-the-calendar), after
[objects on the Calendar page](calendar-objects.md). It also lets a voice agent
offer the free times of the member a customer chooses.

## 1. Today

Checked in the code at `d7ac8de1`.

- **Records never count as busy.** `readObjectItems` is for display only.
- **Busy time hangs off a synced calendar** (`calendars[].busy`). A member who
  never connected one has no row, so there is nowhere to put their records.
- **`find_times` reads one member**, its `accountOwner`, who must have a
  connected Google calendar and allow the use.
- **Two callers can book the same time.** Each action checks that the slot is
  free, but nothing makes the second wait for the first.
- **A slot is checked again by every action that uses it.** Once records block
  time, an agent that creates the appointment and then the Google meeting
  would find its own appointment in the way (§5.4).
- **The `clinic` template's Appointment has no end or duration**, so it could
  not block any time.

## 2. Decisions

| Question | Decision |
| --- | --- |
| Whose time? | One fixed member, or the members in a `member` field on the object |
| Is it on by default? | No. A person or agent sets it. The `clinic` template sets it for new workspaces |
| No end or duration on a record? | It blocks nothing, and the page says so |
| Date-only records? | They block their whole days, in the workspace's time zone |
| Hidden statuses, such as cancelled? | They don't block |
| Linked to a synced meeting? | The meeting decides, for each member whose calendar has it (§4.3) |
| No member, or one who left? | It blocks nobody, and the page says so |
| Does Retainer refuse overlapping records? | No. People and agents can still double-book on purpose. Only a voice agent's booking is refused (§5.4) |
| A member with no synced calendar? | Coverage stays `unknown`. A voice agent can be told that Retainer holds their whole schedule (§5.1) |

## 3. The setting

The object's `calendar` mapping gains one optional property:

```ts
blocks?: { field: string } | { member: string }
```

- `field` is an active `member` field on the same object. With several
  members, the record takes the time of each.
- `member` is one member's ID or email, stored as the ID. `me` is refused.
- With a date-time `start`, `blocks` also needs `end` or `duration`. A date
  `start` doesn't, because a date already covers a day.

The schema engine checks and stores it like the rest of the mapping: field
references as universal IDs, and a referenced field cannot be deleted until
the mapping changes. `mapCalendarFields` must carry the new property, or
saving an unrelated setting would drop it.

A fixed member is checked only when the setting is written. If they leave
later, the schema stays valid, so unrelated schema changes keep working.
`describe_schema` gives the member's name beside the ID, with `left` when it
applies. Without accounts there are no members, and `blocks` is refused with
`members_unavailable`.

## 4. Busy time

### 4.1 Which records block

A record blocks a member when all of these hold:

- It is live. An event also follows the current activity rules of record lists.
- Its status is not one of the mapping's hidden values.
- It has a length: an End after Start, a positive Duration, or a date-only Start.
- The member is in `blocks` and still has access to the workspace.

Times follow [calendar-objects.md](calendar-objects.md) §2, with one
difference. Dates and midnights use the **workspace's time zone**, not the
display zone. Otherwise the same day off would block different hours depending
on who asked.

### 4.2 Where it is returned

`availability[]` gains `busy`, and `calendars[].busy` is **removed**:

```ts
availability: Array<{
  kind: 'member' | 'calendar'; id: string;
  coverage: 'complete' | 'unknown'; reason?: …;
  busy: Array<{ start: string; end: string }>; // merged, clipped to the range
}>
```

- For a member, `busy` merges all their readable calendars and the records
  that block them. For a calendar, it is that calendar's own busy time.
- It is present for a member who never connected a calendar. The records that
  block their time are then their whole schedule, so coverage is `complete`.
  Without any object that blocks time, it is `unknown` with `missing`. A
  calendar that is disconnected, still syncing or stale stays `unknown`.
- It holds times only. No record ID, title or object name, also with
  `busyOnly`, so a fenced Job and a recorder token learn nothing new.
- `calendars[].busyBlocks` and `entries` stay as they are, for display.

**Why remove the old field.** Code that checks a free time reads
`calendars[].busy` today, including Job plans. If it stayed, that code would
keep working and miss every appointment. Without it, the code fails where
someone can see it. The Companion reads only `busyBlocks` and `entries`.

`coverage` keeps its meaning: whether the member's synced calendars are known.
The rule for callers doesn't change: a time is free only when coverage is
`complete` and nothing in `busy` overlaps it.

### 4.3 A record linked to a synced meeting

The mapping's `entry` names the meeting. For each blocked member, look for that
entry on one of their connected calendars, whatever its time:

- **Found and not cancelled:** the calendar decides, and the record adds
  nothing. If the meeting moved, was declined or is marked free, the record's
  old time must not stay blocked.
- **Not found, cancelled, or the calendar is disconnected:** the record blocks.

A locally deleted meeting whose provider copy is still live can still decide
the time. Copies whose identifying link was removed for privacy cannot be matched.

This lookup must not reuse the display rule, which only knows the entries inside
the requested range. A meeting moved to next month would otherwise leave its old
time blocked.

### 4.4 One owner

`packages/server/src/calendars/` owns this. One function returns the blocked
intervals for a set of members and a range, from the same row reader as
`readObjectItems`, so display and blocking can't drift apart. The calendar
query and voice agents call it. Nothing is stored: a changed record or setting
applies to the next read.

## 5. Voice agents

### 5.1 `find_times` for several members

`find_times` takes exactly one of `accountOwner`, as today, or `members`:

```ts
members: Array<{ member: string; calendar: boolean }>  // 1 to 20, each once
```

- **`calendar: true`** reads the member's synced calendars and their records.
  It needs a connected calendar and the member's consent, exactly as
  `accountOwner` does ([voice-agents.md](voice-agents.md) §8.6).
- **`calendar: false`** means their records in Retainer are their whole
  schedule. It never reads their calendar, so it needs no connection or
  consent. The check refuses it when no object blocks time. The publish screen
  says "Dr. Levi: Retainer records only". If that member has a connected
  calendar, or connects one later, the agent's page and `check_voice_agent`
  warn that it is not being read.

`accountOwner` also counts records that block that member. Existing agents get
that without a new version.

All members in one action share its hours, length and notice. Practitioners
with different hours get one `find_times` action each.

### 5.2 Choosing

The tool gets an optional `member` argument: a handle (`m1`, `m2`), with the
names in its description, like a listed member binding.

- **With a member**, it offers that member's times.
- **Without one**, it searches everyone, for "whoever is free first". When two
  are free at the same time, it offers the one listed first.
- For a listed search, each offered slot includes the member's name. Legacy searches keep the original slot result shape. The limit stays five slots.
- The candidate times are worked out once and tested against each member, so
  twenty members don't cost twenty searches.

**One member's problem doesn't stop the others.** If someone has left, revoked
consent, lost their connection or has unknown coverage, they are left out, and
the result names them in `unavailable`. If the member the customer chose is
one of them, the action is refused and says who else to offer. With `members`,
the agent pauses for account or member loss only when no listed member across
all its listed searches can be used. `invalidCustomerVersion` follows the same
rule. Unknown sync coverage refuses that lookup and recovers after a fresh sync
without requiring a new publication. `accountOwner` keeps today's pause.

### 5.3 Booking with the chosen member

A slot already holds whose time it is. The `slot` binding gains a part:

```json
{ "source": "slot", "argument": "slot", "part": "member" }
```

It is allowed only for a `member` field in `create` and `update`. The
appointment is then always with the person whose time was offered. A separate
`member` binding could name someone else, because handles count positions in
each action's own list. The check warns when a booking uses `find_times` with
`members` and fills the member field any other way.

It also warns when a `create` takes its times from a slot but the object
doesn't block time: the booking will not hold it.

### 5.4 Two callers, one time

- **Lock, then check, then write.** A `create` or `update` that uses a slot
  takes a transaction lock on the workspace and the slot's member before it
  checks the slot, and holds it until the record commits. The second caller
  waits, sees the first booking and gets `slot_unavailable`. Several slots lock
  in member order. The lock comes after the action's record locks.
- **What it covers.** Bookings by voice agents that write a record which blocks
  time. An extension tool alone is queued and calls Google later, so two
  Google-only bookings can still collide, as today.
- **Its own booking is not a conflict.** A slot remembers the records this
  conversation wrote with it. Later `tool` actions with the same slot ignore
  those records. A `create` still checks all records, so a parent can't book
  two children into one time.
- **Rescheduling.** An `update` ignores only its own write target, so moving a
  second appointment onto the first appointment's time is refused.
- **Create the record first, then the Google meeting.** The other order fails:
  the new meeting syncs at once and makes the slot busy. The guide says this.

### 5.5 Limits

- An extension tool still uses one fixed account. A booking with Dr. Levi can
  hold Dr. Levi's time in Retainer but can't create the meeting in their
  Google calendar, unless the agent has a tool action for that account.
- A record and a Google meeting made in one conversation are not linked.
  Cancelling the record leaves the meeting busy until it is cancelled too.
- A Job can place calls only with an agent whose accounts all belong to the
  Job's own member. Listing a colleague with `calendar: true` rules that out;
  `calendar: false` doesn't.
- A preview reads the tester's own calendar and `calendar: false` members. The
  others are named in `unavailable`.

## 6. The Calendar page

- **Schema, Calendar panel:** **Blocks the time of**, with Nobody, a member, or
  one of the object's member fields. When a date-time Start has no End or
  Duration, it says one is needed. The status choice says hidden records don't
  block time.
- **An open record card** says "Blocks Dana Levi's time", or why not: no one is
  assigned, the person left, or it has no end. This shows only on objects that
  block time.
- **Free gaps in Agenda** use `availability[].busy` for the calendars on the
  page, including hidden layers. Unknown coverage always prevents free gaps.
- `objectItems[]` gains `blocks`, the member IDs whose time it takes, and
  `notBlocking`: `no_member`, `member_left` or `no_length`. The response adds
  the `members` name map ([member-field.md](member-field.md) §4.3). When a
  linked meeting decides for a member (§4.3), that member is not in `blocks`.
  `assignedMembers` contains current assigned member IDs independently of
  `blocks`, even for markers and linked records. Objects without a blocks
  setting omit this field. An empty list means no current member.

The page displays blocking objects' records for the signed-in person
(including without a synced calendar) and added teammates, plus records
without current members. Objects with no blocks setting and key mode display
all records. Personal layer toggles change what is drawn and preserve busy
intervals. Home's Today still lists synced meetings only.

## 7. Templates and existing workspaces

- **`clinic`:** Appointment gets `endsAt`, a date-time, and a calendar setting:
  `startsAt`, `endsAt`, hide `cancelled`, blocks `practitioner`. Without
  accounts, the setting is kept without `blocks`.
- **Existing workspaces** don't change. An agent proposes the setting. A clinic
  with one practitioner can use a fixed member and needs no new field.

## 8. For agents and Jobs

| Surface | Change |
| --- | --- |
| Schema changes, in MCP, REST, SDK and CLI | `calendar.blocks` in `create_object` and `update_object` |
| `get_calendar`, `POST /v1/calendar/query`, `retainer calendar` | `availability[].busy`; `calendars[].busy` removed |
| Jobs | The same shape in the generated types and the agent's `get_calendar` |
| Guides | The schema guide stops saying records never affect free/busy. The Jobs and voice guides use `availability[].busy`, `members`, `part: "member"` and record-first booking |
| Chat agent prompt | Free means complete coverage and nothing in `availability[].busy` |

## 9. Delivery

One PR. No migration: the mapping and voice definitions are JSON.

1. Shared types, the engine check, presentation and `describe_schema`.
2. Blocked intervals and the new response, with every reader moved.
3. Voice agents: `members`, choosing, `part: "member"`, the lock and own bookings.
4. Web: the panel, the card and Agenda, with Hebrew.
5. The `clinic` template, guides, `ARCHITECTURE.md`, `FRONTEND.md`,
   [calendars.md](calendars.md) §6, [voice-agents.md](voice-agents.md) §8 and
   the API docs.

Published voice versions with `accountOwner` must keep loading and working.

**At deploy:** find published Job plans that read `calendars[].busy` and update
them. They fail on that line until then.

## 10. Acceptance

**The setting**

- A field that isn't a `member` field, and a date-time Start with no End or
  Duration, are refused. Renaming the field keeps the setting, and changing
  another setting keeps `blocks`.
- After a fixed member leaves, an unrelated schema change still applies.

**Busy time**

- An appointment makes its practitioner busy, and each of several members.
  Cancelling, deleting, reassigning or moving it changes the next read.
- A record with no end, no member or a member who left blocks nobody, and
  `notBlocking` says which.
- A day off blocks the same instants whatever `objectTimeZone` is asked for,
  including on a day the clocks change.
- A linked meeting that moved out of the range, was declined or is marked free
  leaves the record's old time free. A cancelled one, or a disconnected
  calendar, leaves the record blocking.
- A member with no calendar gets `busy` from records and `complete` coverage.
- A fenced Job sees times and no record details. Another workspace's records
  never appear.

**Voice agents**

- Each listed member's times differ as their schedules do. With no choice,
  slots name their member. One member's disconnected calendar leaves the others
  bookable.
- `calendar: false` never reads that member's calendar, even when connected.
- A colleague with `calendar: true` must consent before publishing.
- Two conversations confirm one slot at the same time: one appointment exists,
  and the other caller is offered another time. Run concurrently on Postgres.
- With two listed members, disconnecting one's calendar doesn't pause the agent
  or turn callers away. Disconnecting both pauses it.
- One conversation creates the appointment, updates it and then calls the
  Calendar tool, all with one slot. A second `create` with it is refused.
- An agent published before this change still books, and now avoids records
  that block its account owner.

**Web and agents**

- Playwright, in English and Hebrew: set the panel, see the card's text for a
  blocking and a non-blocking record, and see the free gap close.
- An agent does the whole workflow over MCP: sets `blocks`, creates an
  appointment and reads the member as busy.
- The logged-in `retainer calendar` command reads record blockers without
  elevation. A CLI viewer can query availability, and recorder-only expanded
  meeting details stay restricted.

## 11. Later

- Statuses that show but don't block, such as a request not yet confirmed.
- Working hours per member, instead of per action.
- Creating the meeting in the chosen member's own calendar, linked to the record.
- Rules that refuse or warn about overlapping records.
