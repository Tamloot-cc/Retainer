# Calendar display upgrade: spec

Status: **built** 2026-12-11. Both PRs merged and deployed 2026-12-11: PR 1
(display) #367 (`b4332a86`) and PR 2 (interaction) #368 (`256fa5ac`); see §15.

This spec changes how the workspace Calendar page (`/calendar`: Week, Day,
Month and Agenda) draws meetings and how people move around it. It fixes
long events that cover the whole grid, makes the views easier to read, gives
meetings their own colours that work in both themes, and adds a few ways to
pick a date or a time.

It is a web change only. The calendar read (`get_calendar`), the sync and the
data stay as they are. The calendar's data model is in
[calendars.md](calendars.md).

Every statement about today's design was checked against `main` at
`90b4039f`: `packages/web/src/routes/calendars/`, `packages/web/src/ui/calendar.tsx`,
`packages/web/src/ui/colors.ts` and `packages/web/src/palette.css`.

## 1. Where the ideas come from

- **CalendarKit Pro** ([Zesor/calendarkit-pro](https://github.com/Zesor/calendarkit-pro),
  MIT, version 2.0.0, commit `a7794fa`). A React calendar with the same
  views as ours. Most of this spec borrows from it, and §12 lists the code
  we port.
- **Google Calendar**, for the 24-hour rule (§3) and the RSVP styles (§8).
  CalendarKit uses the same 24-hour rule.
- **Macro**'s calendar is our earlier prior art ([calendars.md](calendars.md)).
  It moves any timed event that crosses midnight to the all-day row. We
  don't, because a 22:00–02:00 event belongs in the grid (§3).

We borrow code where it saves work and is small enough to own. We don't add
CalendarKit as a dependency: it renders its own calendar with its own styles,
state and event model, and ours is built on Retainer's components and data.

## 2. Today

What a person sees on `/calendar` now:

- **Long timed events fill the grid.** An event stored as timed, such as
  00:00 Dec 6 to 00:00 Dec 8, is drawn as one tall card across every hour of
  both days. It takes half of each column, so the meetings beside it get
  half the width and their titles are cut ("Maayan…", "*NOW* …"). Only events
  the source marks as all-day go to the all-day row.
- **The all-day row has no limit.** Every lane shows, so a week with many
  all-day events pushes the hours down. A bar that runs past the visible week
  looks the same as one that ends there.
- **Month repeats multi-day events.** A two-day event is a separate block on
  each day. Every timed meeting is a filled block, so a busy month is a wall
  of colour.
- **Week and Day headers are plain text** ("Fri, Dec 11"). Today is a faint
  tint on its column. Headers can't be clicked.
- **Titles are cut even in tall cards.** A card shows its title on one line
  whatever its height.
- **Overlapping meetings share the width without a limit.** Four meetings at
  once give four columns too narrow to read.
- **Busy blocks hide their own label.** A private Busy block is a dashed card
  under the meetings, so its label is covered ("PM · sha.m…").
- **Calendar colours run together.** A meeting takes `categoryColor(calendar.id)`
  from six category colours, four of them greens (forest, sage, olive, teal).
  Two teammates' calendars often look alike, and in Dark Base a week of one
  calendar is a block of dark brown.
- **RSVP isn't shown.** The read returns the member's response (accepted,
  tentative or no response), but the grid draws every meeting the same way.
  Declined meetings never reach the calendar: sync withdraws them
  (`applySourceMode` in `calendars/provider.ts`).
- **A click on a meeting opens the full record sheet.** There is no quick look.
- **A click on free time picks a fixed 30 minutes** for "Ask agent to
  schedule". There is no way to pick a longer range.
- **Getting to a far date means clicking next or previous** many times.
- **Agenda lists meetings only.** It doesn't show when people are free.

## 3. Long events go to the all-day row

**The rule.** An item goes to the all-day row when it is all-day, or when it
is timed and lasts **24 hours or more** (`to - from >= 24 h`). This is
Google's rule and CalendarKit's (`isDayEvent`). A timed item under 24 hours
stays in the grid, even when it crosses midnight.

The rule applies to Busy blocks too: a teammate's private three-day trip is a
Busy bar in the all-day row, not three full columns of grey.

**Which days a long timed item covers.** Its first day is the date of `from`
in the display zone. Its last day is the date of `to - 1 ms`, so an event
ending exactly at midnight doesn't spill into the next day (CalendarKit's
`dayEventSpan`). All-day items keep today's rule: their `dates` are calendar
dates and never move with the display zone.

**What its bar shows.** The title. A long timed item that doesn't start at
midnight in the display zone shows its start time before the title
("10:00 PM Flight to Tokyo"). Its accessible name keeps the full range from
`meetingTime`, as today.

**Where it changes.** `calendar-model.ts`: one `isDayItem` used by
`allDaySpans` (to place it) and `timedBlocks` (to leave it out), and a span
helper for the first and last day. `meetingsOn` already finds long timed
items on every day they touch.

**The row holds two lanes, then "+N more".** With more than two lanes, the
row shows two. The gutter under "All day" shows "+N more", N being the bars
hidden. Clicking it shows every lane, and it becomes "Show less". The row
goes back to two lanes when the visible dates change.

**Bars that continue show it.** A bar that starts before the first visible
day, or ends after the last one, has a square end with a small arrow on that
side (‹ or ›), mirrored in right-to-left. Its accessible name already says
the full dates.

## 4. Month view

**Multi-day items are one bar.** Each week row draws its all-day and long
items as continuous bars across their days, using the same lane packing as
the all-day row (§3). Up to three lanes per week show. A bar that continues
into the next or previous week has the arrow from §3.

**Timed meetings are rows, not blocks.** Each shows a dot in its calendar's
colour, its start time and its title, on the day's background. No fill. This
keeps colour for the bars and makes a busy month readable. Busy blocks show
as a neutral row ("Busy 11:00 AM") with no dot.

**"+N more" counts everything hidden** on that day: bars below the third lane
and timed rows that don't fit. Its panel lists them all, as today.

**The day number opens Day view.** On the Calendar page, the day number is a
button ("Open Thursday, December 10") that switches to Day view on that date.
Saved calendar views (`routes/views/calendar-view.tsx`) share `CalendarDay`
but keep their behaviour: there the day stays a drop target and the number
stays plain.

## 5. Week and Day grid

### 5.1 Day headers

Each day header shows the short weekday name in small capitals over a large
date number. Today's number sits in a filled circle in the accent colour, as
the Month view already does (`CalendarDay`). The today column tint can then
go, or get fainter; decide when checking colour (§6.3).

In Week view, a day header is a button that opens Day view on that date.

### 5.2 How much a card shows

A card's text follows its height. Port CalendarKit's `blockLayout`:

| Card height | Shows                                              |
| ----------- | -------------------------------------------------- |
| < 22 px     | The title, one line                                |
| < 44 px     | "Title · 9:00", one line                           |
| 44 px +     | The title on up to 3 lines, then the time range    |

A card narrower than 92 px drops the time, so the title keeps the room.
Today's grid is 0.8 px a minute at a 16 px root font, so 30 minutes is
24 px. Compute from the rendered height, not from minutes, so the rule
holds at other font sizes.

This replaces today's `compact` cut-off (`bottom - top < 47` minutes).

### 5.3 Overlapping meetings

Port CalendarKit's `layoutColumns`:

- Meetings in one overlap cluster take columns, as today.
- A card widens into the columns to its right while they are free for its
  whole time. Today a card keeps one column even when the column beside it is
  empty.
- When a cluster needs more columns than fit, the last visible column becomes
  a "+N" button covering the hidden meetings' time. It opens a panel listing
  them, built like Month's "N more" (`MoreEntries`).

How many columns fit: in Day view, 4. In Week view, as many as keep each
column at least 75 px wide, at least 2 and at most 3.

### 5.4 Busy blocks

Busy blocks become a neutral hatched band across the full column, behind the
meetings, with no card border. Its "Busy" label shows only when no meeting
covers the band's first 30 minutes. The label is always in the accessible
name ("Busy, 1:00 PM – 6:00 PM, from sha.maayan@gmail.com. Only the time is
shared."), as today.

## 6. Colour

This section says what is decided and what the person building it must work
out, and how to check it. The palette is in `palette.css` and the rules are
in [web-visual-design.md](web-visual-design.md): neutral surfaces, colour for
identity and meaning, AA contrast, both themes checked.

### 6.1 Decided

- **Use our palette, don't port CalendarKit's colour maths.** CalendarKit
  accepts any colour from its host, so it computes a readable fill and text
  for each (`eventColors.ts`). Our colours are a fixed set of tokens,
  already checked for contrast in both themes (`palette.test.ts`). Calendar
  colours come from that set.
- **One colour per calendar, used everywhere it appears:** cards, all-day
  bars, Month bars and dots, Agenda dots, the teammate chips and the sync
  status list. One function, `calendarColors(calendars, member)`, returns
  them all. Today each place calls `categoryColor(id)` on its own.
- **A meeting on several calendars takes the member's own calendar's colour**,
  as today (`calendarItems` orders the member's calendar first).
- **Pink means today, now, selection and focus.** No calendar colour may be
  confused with the accent: the today circle, the current-time line, the
  focus ring and the selected entry must stand out from every calendar
  colour in both themes.
- **Busy and "only the time is shared" stay neutral.** No hue, in every view.
- **Colour is never the only signal.** Accessible names carry the calendar's
  name (`meetingTitle`), as today. RSVP states (§8) also differ by shape:
  an outline or stripes.

### 6.2 To work out

1. **Which colours calendars can take.** Today: forest, teal, coral, sage,
   amber and olive. Blue and violet exist in `palette.css` and only routines
   use them. Four of the six are greens. Pick the calendar set from all
   eight, ordered so the first three or four are easy to tell apart side by
   side (a likely start: blue, coral, teal, violet, amber, olive, forest,
   sage). Check the order on a real week with your calendar and two
   teammates, in both themes.
2. **How colours are assigned.** Today a hash of the calendar ID decides, so
   two of three calendars can share a colour. Keep it stable for a calendar
   (it must not change when the page reloads or when another teammate is
   added) but avoid collisions among the calendars on screen. A suggested
   rule: the member's own calendar gets a fixed colour; every other calendar
   starts from its hash and, if a calendar with a lower ID already took that
   colour, moves to the next free one. Past eight calendars, colours repeat;
   names still tell them apart.
3. **The member's own calendar colour.** It is the colour seen most. It
   should be calm, not compete with the accent pink, and not read as success
   green. Blue is a candidate: no object uses it. Decide by looking at a
   dense week.
4. **Fill strength in Dark Base.** Cards use the category tokens:
   `--category-*-bg` behind `--category-*-fg` text. In Dark Base the `bg`
   tokens are deep tints (coral is `#463027`), and a week of them is heavy.
   CalendarKit mixes 14% of the colour into the background in light mode and
   26% in dark. Compare the existing tokens with a lighter mix such as
   `color-mix(in srgb, var(--category-fg) 18%, var(--background))` on a busy
   week. Prefer the existing tokens if they pass. If a new mix is needed, add
   it as a named role in `palette.css` for both themes (for example
   `--calendar-*-fill`), not as inline colours in components.
5. **What separates two back-to-back cards of the same colour.** Today: a
   2 px start stripe in the `fg` colour (`border-s-2`). CalendarKit: a 1 px
   outline at 30% of the colour, no stripe. Pick one look for timed cards,
   all-day bars and Month bars. Two touching cards must stay visibly separate
   in both themes.
6. **Today's column tint** once the header has the today circle (§5.1):
   remove it, or keep it fainter than any calendar fill.
7. **Light mode on white.** Check the light tints on the white canvas and
   next to the hour lines, so pale cards don't fade into the grid.

### 6.3 How to check it

- Every text colour on every fill it sits on: at least 4.5:1, in both themes.
  This includes the RSVP variants (§8) and the hover state. Add the calendar
  set to `palette.test.ts`.
- Dots, bar edges and stripes that carry meaning: at least 3:1 against the
  surface behind them.
- The accent (today circle, now line, focus ring) against every calendar fill:
  clearly distinct.
- Screenshots, light and Dark Base: Week, Day and Month with your calendar and
  two teammates, a long event, overlapping meetings, a Busy block and each
  RSVP state. Look at them before deciding items 1 to 7.

## 7. The meeting card

In Week, Day and Month, a click on a meeting opens a small card beside it,
anchored so it never covers the meeting. It shows:

- the calendar colour dot and the title;
- the date, the time range and the length ("Tue, Dec 8 · 3:00 – 5:00 PM ·
  2 hr"), "All day", or the date range for a long item;
- the calendar names;
- the member's response, when there is one (§8);
- the location and a Join link, when the record has them;
- **Open**, which opens the record sheet as a click does today.

The title, times, calendars and response come from the calendar read. The
location and the Join link are not in it (the read returns them only to
Companion), so the card reads them from the entry record with the same query
the record sheet uses. The card opens at once and adds them when they arrive;
opening the sheet afterwards is then instant.

Busy blocks don't open a card: they aren't buttons today and have nothing more
to show.

Keyboard: Enter on a meeting opens its card with focus on **Open**. Escape
closes it and returns focus to the meeting. The card is a Radix popover, like
Month's "N more" panel.

Agenda keeps opening the record sheet directly: its rows already show the
time and the calendars.

**On phones** (calendar width under 48rem), the card opens as a bottom sheet
instead of a popover, with the same content. The web app has no bottom sheet
yet, so this adds one to `packages/web/src/ui/`, built on Radix Dialog like
`Sheet`:

- It slides up from the bottom edge, at most 85% of the screen tall, and
  scrolls inside when its content is longer. **Open** stays in view at the
  bottom.
- It is modal: the calendar behind is dimmed. A tap on the dimmed area, the
  close button or Escape closes it, and focus returns to the meeting.
- Targets are at least 44 px. It keeps clear of the phone's home bar
  (`env(safe-area-inset-bottom)`).
- It slides in only when motion is allowed (`motion-safe`), like `Sheet`.

**Open** closes the bottom sheet and opens the record sheet, which is full
width on phones as today.

## 8. RSVP on the grid

The member's response changes how a meeting is drawn, as in Google Calendar:

| Response    | Drawn as                                                     |
| ----------- | ------------------------------------------------------------ |
| Accepted    | The calendar fill (§6)                                       |
| No response | The background with a 1 px border and text in the colour     |
| Tentative   | Stripes of the fill over the background, text in the colour  |

Declined meetings don't need a style: sync withdraws them, so they never
reach the calendar (§2).

It applies to timed cards, all-day bars and Month (where only the dot and
the text change, since Month rows have no fill). The response is added to the
accessible name ("No response" or "Tentative", the labels
`record-calendar.tsx` already uses). Accepted adds nothing.

`Meeting` gains `response`, from the entry on the calendar whose colour the
meeting uses. A meeting with no response (organized by the member, or from a
source that doesn't say) is drawn as accepted.

## 9. Choosing a time, a date and a free slot

### 9.1 Drag over free time

With the agent available (`canSchedule`), pressing on free time in Week or Day
and dragging down or up draws a selection in that column, snapped to 15
minutes, with its time range on it. Releasing opens "Ask agent to schedule"
with that range. Escape during the drag cancels it.

A click without a drag keeps today's behaviour: 30 minutes from the slot
clicked. Only a mouse drags; on touch or with a pen, a drag scrolls and a
tap picks 30 minutes, as today. (Planned for a pen too; PR 2 found browsers
pan for a pen before a handler runs, see §15.) The keyboard path (the grid's button, which picks
9:00) stays.

The selection stays in one day. Daylight-saving days keep today's handling:
`scheduleDraft` asks for another time when a wall time is skipped or
repeated.

### 9.2 Jump to a date

The period title in the header ("Dec 6 – 12, 2026") becomes a button that
opens a small month picker. Picking a date moves the view to it and keeps the
period. Today and the dates now shown are marked. The picker has its own
previous and next month buttons and starts on Sunday, like the calendar.

### 9.3 Free time in Agenda

Agenda shows the free gaps of each day between the meetings, as in
CalendarKit's Flow layout (`selectFlowDay`): a quiet row such as "Free · 2 hr"
in its place among the meetings, with a **Schedule** button that opens "Ask
agent to schedule" with 30 minutes from the gap's start. **Schedule** shows
only when `canSchedule`.

- A gap is time when nobody on the page is busy: the member and every teammate
  added. Busy times come from the requested `availability[].busy` intervals, which include
  private Busy blocks and leave out meetings marked free in their source
  (`show_as = 'free'`), so those don't block a gap.
- Only gaps of at least an hour, between 8:00 and 20:00 in the display zone,
  count. Both are fixed: Retainer has no working hours, and none are
  planned.
- Gaps show only when availability is complete for every calendar on the page
  (`availability[].coverage`). Otherwise Agenda says so, as it does today,
  and shows no gaps: an unknown calendar is never shown as free.
- Days already past, and the part of today before now, show no gaps.
- Days with no meetings now show too, as one free gap, so the week can be
  planned from Agenda.

## 10. Not in scope

- **Working hours and days off**, and shading the time outside them.
  Retainer has no working hours, and none are planned.
- **Drag or resize to change a meeting.** The source calendar holds meetings;
  editing would mean writing changes back to it. Scheduling stays with the
  agent.
- **Recurring rules, an event form, typed quick-create.** The agent does
  scheduling.
- **Themes, languages, place search, a resource timeline, CalendarKit's Focus
  and Flow layouts** (only Flow's free gaps are borrowed, §9.3).
- **Saved calendar views and a person's Calendar tab**
  (`routes/views/calendar-view.tsx`, `record-calendar.tsx`). They keep their
  look, except where they share a component that changes for everyone, such
  as the colour function (§6.1).
- **Dimming past meetings.**

## 11. Accessibility

Keep what the calendar does today (named buttons, day headings, focus return,
reduced motion) and add:

- "+N more" in the all-day row and "+N" in a cluster are buttons named with
  what they show ("Show 3 more all-day events", "Show 2 more meetings from
  2:00 PM").
- Day headers and Month day numbers that open Day view are named with the full
  date.
- The meeting card, its bottom sheet, the date picker and the drag-select
  follow the shared popover and dialog patterns: focus moves in, Escape
  closes, focus returns.
- Every new state works in both themes and passes the checks in §6.3.

## 12. Porting and credit

Ported from CalendarKit Pro (MIT, Copyright (c) 2024 Zesor), adapted to our
date strings, display zone and `Meeting` type:

| CalendarKit                  | What we take                                  | For  |
| ---------------------------- | --------------------------------------------- | ---- |
| `src/core/allDay.ts`         | `isDayEvent`, `dayEventSpan`, lane packing    | §3–4 |
| `src/core/overlap.ts`        | `layoutColumns`: widening and the "+N" cap    | §5.3 |
| `src/components/EventBlock.tsx` | `blockLayout`: text by card size           | §5.2 |
| `src/core/models/lists.ts`   | `selectFlowDay`: free gaps between meetings   | §9.3 |

CalendarKit's lane packing in `allDay.ts` is itself credited to its PR #1 by
@HannanSolo; keep that line.

Each ported file starts with a comment naming the source, as
`ui/section-nav.tsx` does for Fumadocs. Add CalendarKit Pro to
`packages/web/THIRD_PARTY.md` with its MIT licence text. The rest (styles,
the card, the picker, drag-select) is our own code on our components; the
screenshots guide the look, nothing is copied.

## 13. Tests

Unit tests in `calendar-model.test.ts` and new tests next to the ported code:

- **The 24-hour rule:** exactly 24 hours goes to the row; 23 h 59 min stays in
  the grid; 22:00–02:00 stays in the grid; 00:00 Dec 6 to 00:00 Dec 8 covers
  Dec 6 and 7 only; a long item that starts at 10:00 covers its first day; a
  long Busy block goes to the row; all-day dates don't move with the zone.
- **Spans across a visible range:** continues before, after, and both.
- **Lanes:** more than two lanes collapse; the hidden count is right.
- **Month:** a bar crossing weeks splits per week; "+N more" counts hidden
  bars and rows together.
- **Overlap:** widening into a free column, the cap per view, the "+N" range.
- **Card text by size:** the three sizes and the narrow case.
- **Colours:** stable for a calendar across reloads and teammate order; no
  collision among up to eight calendars on screen; the own calendar's fixed
  colour; contrast for every text and fill pair in both themes.
- **RSVP:** each response is drawn and named; a meeting on two calendars takes
  the response of the calendar it is coloured by.
- **Free gaps:** gaps from several calendars' busy times; the hour minimum;
  the 8:00–20:00 window; no gaps with incomplete availability; none in the
  past.

Browser tests (`pnpm test:web`, real Postgres, as today's calendar tests):
the CityKids case end to end (a two-day timed event shows as one bar in Week
and Month), the meeting card opening and closing with the keyboard, the
bottom sheet at phone width,
drag-select opening the schedule dialog with the range, the date picker, and
light and Dark Base screenshots of Week and Month for review.

## 14. Delivery

Two PRs, web only, each shipped on its own:

1. **Display** (§3 to §6 and §8): the 24-hour rule, the all-day row, Month
   bars and rows, headers, card text, overlap, Busy bands, colour and RSVP.
   Colour decisions (§6.2) are made in this PR, with the screenshots, and
   recorded in a "Built" section here.
2. **Interaction** (§7 and §9): the meeting card and its bottom sheet on
   phones, drag-select, the date picker and free time in Agenda.

## 15. Built

### PR 1: Display

What PR 1 built (§3 to §6 and §8), and the colour decisions §6.2 left open.
They were made from light and Dark Base screenshots of Week, Day and Month
with the member's calendar and two teammates, a two-day timed event (the
CityKids case), a long flight, overlapping meetings, Busy blocks and each
RSVP state (`packages/server/e2e/calendar-display.spec.ts` takes them; set
`CALENDAR_SCREENSHOTS` to keep them).

**Colour decisions (§6.2)**

1. **Which colours calendars take: all eight, in the order blue, coral,
   teal, violet, amber, olive, forest, sage** (`CALENDAR_COLORS` in
   `ui/colors.ts`). The first five sit far apart in hue; the four greens come
   last. Teammates' colours varied between screenshot runs (their IDs are
   random). One run gave two teammates forest and sage, which were hard to
   tell apart side by side, so calendars now start on the first five (see
   2) and reach the greens only when those are taken. Blue and violet were
   the closest remaining pair, still easy to tell apart in both themes.
2. **How colours are assigned: the spec's suggested rule, with the hash
   limited to four colours** (`calendarColors` in `calendar-model.ts`). The
   member's own calendar has a fixed colour (one of them, if the member has
   several); every other calendar starts from a hash of its ID over coral,
   teal, violet and amber, and moves to the next free colour in order when
   one with a lower ID took it. The colour
   doesn't depend on the order calendars arrive or teammates are added, and
   up to eight calendars never share one. A newly added teammate can move
   another calendar's colour only when the two collide and the new one has
   the lower ID; that is the price of having no stored colours.
3. **The member's own calendar is blue.** It is calm, no object uses it, and
   it is far from both the accent pink and success green. In a dense week it
   reads as "mine" without competing with the today circle or the
   current-time line.
4. **Fill strength in Dark Base: the existing `--category-*-bg` tokens.**
   Compared on the same week with `color-mix(in srgb, var(--category-fg) 18%,
   var(--background))`, the mix turned every fill nearly grey on black:
   olive, amber and sage cards lost their hue and calendars got harder to
   tell apart. A full week of the existing blue was not heavy, and the tokens
   already pass contrast, so no new token was needed.
5. **What separates two touching cards: today's 2 px start stripe in the
   colour, plus a 1 px gap.** One look for timed cards, all-day bars and
   Month bars. CalendarKit's 30% outline also kept touching cards apart in
   both themes, but with an outline on every card a no-response meeting
   (§8, drawn as an outline) differed from an accepted one only by its fill.
   With the stripe, accepted cards have no outline and no-response cards do,
   so the two read apart at a glance. Tentative cards add a 30% outline so
   their stripes have an edge.
6. **Today's column tint is removed.** The today circle in the header, the
   pink weekday and the current-time line mark today; a tint only muddied
   the calendar fills over it.
7. **Light mode on white: passes.** The pale fills stand off the white
   canvas and the hour lines, helped by the start stripe; Busy hatching stays
   lighter than any fill. The 30% outline variant also held up on white.

`palette.test.ts` checks every calendar colour in both themes: text on its
fill, on the hover fill (10% of the colour mixed in), and on the background
and surface (no response, tentative and Month rows); and the accent at least
30° of hue away from every calendar colour and at 3:1 on every fill.

**Other choices made while building**

- **Month rows.** A Month day holds four rows: its week's bar lanes (up to
  three), then timed meetings. When everything doesn't fit, it shows three
  rows and "N more", counting hidden bars and timed rows together. A week
  with three lanes therefore lists its timed meetings in "N more".
- **Card text by size** is measured on the rendered card (a
  `ResizeObserver`), so it holds at any root font size. "Title · 9:00" shows
  the start time; a tall card shows the full range under the title.
- **Week overlap columns** come from the measured column width (75 px each,
  2 to 3); Day view fits 4. A card is drawn at least 28 minutes tall, and
  overlap is worked out on the drawn size, so short cards never cover each
  other.
- **Busy bands** keep their full accessible name; the "Busy" label shows
  only when no meeting covers the band's first 30 minutes, as §5.4 says. A Busy bar
  in the all-day row and a Busy row in Month are neutral hatching too.
- **A long timed item's start time** shows only on the segment where it
  starts, not on its continuation into the next week.

### PR 2: Interaction

What PR 2 built (§7 and §9), and the choices made while building it.

- **The meeting card** is `MeetingPeek` in `routes/calendars/meeting-card.tsx`.
  It wraps every meeting button in Week, Day, the all-day row and Month. On
  a desktop it is a Radix popover on the meeting's right, flipping to the
  left when there is no room, so it never covers the meeting. Enter or a
  click opens it with focus on **Open**; Escape closes it and focus returns
  to the meeting. **Open** hands focus to the record sheet, which returns it
  to the meeting when it closes.
- **The when line** reads "Wed, Mar 20 · 3:00 – 4:00 PM · 1 hr". An all-day
  item reads "Tue, Dec 8 · All day", or its first and last dates when it
  covers several. A long timed item reads its full range and length.
- **Location and Join** come from the entry record, through `useRecord`
  (the record sheet's own query and cache key). The card opens at once and
  adds them when they arrive. The web schema carries no field IDs, so the
  card reads the protected calendar fields by name (`location`,
  `conferenceLink`). Only `http` and `https` links are shown as Join.
- **The "N more" panels** in Month and in a Week cluster still open the
  record sheet directly. They already list the time and title, and a card
  opening from inside a popover would stack two panels.
- **Phones.** The card opens as `BottomSheet` (`ui/bottom-sheet.tsx`) when
  the window is under 48rem, the same test the page uses to open on Agenda.
  The page provides it once (`PhoneLayout`), not each card. The sheet is
  modal and slides up only with motion allowed. It is at most 85% of the
  screen tall, its close button and **Open** are 44 px, and it keeps clear
  of the home bar.
- **Drag over free time** is `FreeTimeSelect` (`free-time-select.tsx`),
  replacing the day column's button. The maths is pure, in `drag-select.ts`.
  **Only a mouse drags, not a pen** (a change from §9.1): browsers decide
  to pan for touch and pen at the press, before any handler runs
  (`touch-action`), so a pen drag on an iPad or an Android tablet scrolled
  the grid and was cancelled. With a pen, as on touch, a drag scrolls and a
  tap picks 30 minutes. A press must move 4 px to become a drag. Both ends snap outwards to 15
  minutes, so the slot pressed is always in the range, and the range is at
  least 15 minutes. The selection shows its time range while dragging.
- **The date picker** is `MonthPicker` (`ui/month-picker.tsx`), opened from
  `CalendarHeader`'s title. Six weeks from Sunday. Today has the accent
  circle and the dates in view are tinted. Arrow keys move by day and week,
  Home and End to the week's ends, Page Up and Page Down by month. Picking
  keeps the period.
- **Free time in Agenda** comes from `freeGaps` (`free-gaps.ts`, ported from
  `selectFlowDay`), over every requested `availability[].busy` interval. A gap already
  under way starts at the next quarter hour, so **Schedule** offers a clean
  start time. The 8:00 and 20:00 limits are wall times in the display zone,
  corrected on daylight-saving days.
- **Tests:** unit tests next to each file, and
  `packages/server/e2e/calendar-interaction.spec.ts` for the card from the
  keyboard, the bottom sheet at phone width, drag-select into the schedule
  dialog, the date picker and Agenda's free gaps.
