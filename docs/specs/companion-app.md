# Companion app: spec

Status: **built**. The macOS app ships from the private `retainer-companion`
repository, and the server side is in this one (recorder sign-in and Recall
intake #311, notes #312, schedule #313). Written 2026-12-05 as a proposal, so
the text below reads as one. Section 2 lists what the product owner decided;
section 15 lists what was open then. The Windows release is deferred.

The companion is a small desktop app for macOS and Windows. It records the
member's meetings into Retainer, and shows their meeting schedule and the
notes of each meeting. It builds on [recording.md](recording.md), which
already describes the server side of a desktop recording (its §14, the
hand-over from Recall) and how private clients sign in (its §10.2).

It changed these documents:

- `recording.md`:
  - §2: the desktop app is no longer deferred, and it is built with
    Electron.
  - §7 and §9: the member's own notes on a recording (here §6.3), one new
    route to change a recording's details, and a recording that can be read
    with its notes and transcript (here §9.3).
  - §2, §6.1 and §8.1, with the rule in `CLAUDE.md`: Retainer writes notes
    for every recording (here §9.6).
  - §10.2: what a recorder token can read grows from "entries around now"
    to the member's own schedule (here §9.1).
  - §10.3: the notice for a recorder that starts by itself (here §5.2).
  - §14: audio only, a time limit on Recall's copy, and the metadata read
    from Recall (here §7 and §9.2).
- `calendars.md` §6: the calendar query can return an entry's join link and
  participants (here §9.4). Its §5.3 changes: any meeting becomes an entry
  (here §8.2).
- `ARCHITECTURE.md` 6.1 and `docs/rest-api.md`: the new route.

## 1. The idea on one page

The app sits in the menu bar on macOS and in the tray on Windows. It does
three things.

1. **It records.** When the member joins a call, the app notices and says
   so at the top of the screen. After a short countdown it starts, unless
   the member skips. When the call ends, the recording is processed by
   Retainer and becomes an event in the workspace, with its transcript, like
   every recording. The member can also start by hand, for a meeting in a
   room or a call the app did not notice, and can type notes of their own
   while it runs.
2. **It shows the schedule.** The member's meetings for today and the days
   after, the same ones the web app's Calendar page shows as My calendar,
   each with a button to join.
3. **It shows each meeting's notes.** A page per recorded meeting: its
   details, the AI notes, the member's own notes and the transcript.

The app speaks of taking notes. This spec keeps "recording" for the thing
on the server and in the API (§3.1).

```
 call app ──▶ Recall's SDK ──audio──▶ Recall ──hand-over──▶ Retainer
 (Zoom, Meet,  (inside the                                  │
  Teams…)       companion)                          event + transcript
                    │                                       │
                    └──── start, details, status ───────────┘
                          (Retainer's public API)
```

Everything else stays in the web app: the player, speaker names, editing a
meeting, the workspace's settings, connecting a calendar. The companion
links there.

## 2. Decided and proposed

Decided with the product owner on 2026-12-05:

- **Electron, with Recall.ai's Desktop SDK**, on macOS and Windows.
- **Recording starts by itself** when a meeting is detected, after a
  countdown the member can skip (§5.2).
- **Everything Recall knows about the meeting is kept**: attendees and the
  rest (§7).
- **A recording can be started by hand**, and it captures the whole
  computer's sound, not only the microphone. The member can pick which
  meeting it is and who was in it (§6).
- **The schedule is what the web app shows.** The app has no calendar
  connection of its own.
- **No Outlook for now.**
- **Lean.** The first release does the three things in §1 and little else.
- **Hosted or self-hosted: whichever is simpler.** This spec proposes hosted
  only (§10).
- **The aim is to replace Tamloot's recording tools over time.** Tamloot's
  apps are not the model for this one: they are read for what went wrong and
  what was measured (§13), and nothing is carried over without a reason.

Decided later the same day, with the screens drawn on a design canvas:

- **A notice at the top of the screen, with a countdown.** When a call is
  detected the notice shows a bar that empties, and recording starts when
  it is empty unless the member presses a button. One setting turns off
  both the notice and the automatic start (§5.2).
- **The member can type notes** on the screen that shows a recording under
  way (§6.3).
- **The app speaks of taking notes, not of recording**, and its look
  follows: no red, no running clock (§3.1).
- **A page for each meeting**: its details and the transcript summarised
  into AI notes (§8.3). The AI notes are one Markdown text with no fixed
  structure (§9.6). So the app reads meetings as well as recording
  them.
- **Electron stays.** Rust was considered and not chosen (§4.1).
- **On macOS the app updates itself**, and a button shows when a new
  version is waiting (§11.1).
- **On Windows the app ships through the Microsoft Store**, which signs it
  and updates it, so no signing certificate is bought (§11.1).

Decided after the spec was reviewed, also on 2026-12-05:

- **Retainer itself writes the AI notes**, for every recording. It is built
  before this app, so the app assumes it (§9.6).
- **The notes use what the workspace already knows** about the people in
  the meeting, and the member's own memory for the member's own meeting
  (§9.6).
- **The same run adds to memory** what it learned: about the people in
  the meeting, about the member, and about the business. It creates a
  person for a guest who took part and has no record. It creates no tasks
  for now. No routine is involved, and the event does not wait for the
  notes (§9.6).
- **Any meeting becomes a calendar entry**, not only one with a person the
  workspace already knows. It is a change to the calendar for the whole
  product, and the app assumes it too (§8.2).
- **Automatic notes cover every detected call**, on the calendar or not. A
  call that was never scheduled is recorded and processed like any other
  (§5.3).
- **The app's name is Retainer.** For now it ships under Tamloot's Apple
  and Microsoft accounts (§11.2).

Already decided in recording.md and unchanged: the app is private and not in
this repository, people never supply a Recall key, pressing Record shares
the transcript with the workspace, and providers post straight to Retainer.

Proposed here:

- The server is the one record of a recording's state. The app keeps a short
  list of what it started and asks the server for everything else (§4.3).
- Audio only. No video is captured (§7.1).
- A recording's details can be changed until it becomes an event (§9.3).
- Recall's speaker timeline is stored, and used to name the member's own
  voice (§7.3).
- One release for both systems, from one codebase (§14).
- The countdown is 10 seconds, and the notice is the app's own window
  (§5.2).
- The member's notes become the first part of the event's text (§6.3).
- Few things in the design have states. Each has one owner, and what every
  event does in every state is written down (§12). The state machine audit
  runs before the release (§14.3).

Not in the first release: text during the meeting, pause and resume, video,
Outlook, self-hosted servers, switching workspace without signing in again,
editing the calendar, editing a meeting's notes after it ends, a chat with
the agent, and anything about a colleague who is recording the same meeting
(§5.4).

## 3. What the member sees

### 3.1 Words and look

The member reads about notes, not recordings. Granola, the app people know
best for this, speaks only of taking notes and transcribing, and shows
moving green bars while it listens. Circleback speaks of recording
throughout. The owner chose Granola's manner.

| The member reads           | Where                                               |
| -------------------------- | --------------------------------------------------- |
| Take notes                 | The button that starts by hand                      |
| Taking notes               | The state while a recording runs, with moving bars  |
| Taking notes in 10 seconds | The notice, while it counts down                    |
| Start now, Skip            | The notice's two buttons                            |
| Stop                       | Ends it and keeps everything                        |
| Discard                    | Ends it and keeps nothing                           |
| Meetings                   | The list of the member's recordings                 |
| My notes                   | The member's own notes, while taking them and after |
| AI notes                   | On a meeting's page                                 |

- **No red.** The sign that the app is listening is a few moving bars in
  the app's green, in the panel, on the notice and in the tray icon. Red is
  kept for a failure.
- **No running clock.** The screen says when notes started ("since 10:02").
- **One plain sentence stays.** Granola can speak only of notes because it
  keeps no audio. Retainer keeps the audio and shares the transcript with
  the workspace, so the first-run screen and the line under Stop say so:
  "Stop saves your notes, the audio and the transcript to <workspace>."
- **In this spec** "recording" is still the name of the thing on the
  server, its states and its routes. Where the spec quotes the screen, it
  uses the member's words.

Copy is written for a non-technical person, as in the web app.

### 3.2 The tray icon and the panel

**The tray icon** shows three states: idle, taking notes (moving bars), and
needs attention (not signed in, a permission missing, a recording failed,
an update required).

**The icon's menu** (a right-click) has what must be reachable without the
panel: Open, Take notes or Stop, Check for updates (macOS), and Quit.

**The app lives in the menu bar and the tray.** It has no Dock icon on
macOS, and closing the panel does not quit it.

**The panel** opens from the icon. It is one narrow window:

- **Now.** With nothing running: **Take notes** (§6). A detected call that
  is not being recorded shows here with **Take notes** too. While a
  recording runs: its title, its meeting and people, **My notes** (§6.3),
  **Stop** and **Discard** (§5.2).
- **Schedule.** Today, then the next six days, as the web app's Agenda
  lists them (§8). It is not shown while a recording runs: that screen is
  for the notes.
- **Meetings.** The member's recent recordings with the status words the
  web app uses: Uploading, Writing out the text, Done, Failed. Done opens
  the meeting's page (§8.3). Failed offers what the web app offers: Try
  again, Add without text, Discard.
- **Settings.** Take notes automatically (on), open at login (on), update
  automatically (on, macOS), permissions (macOS), the workspace and Sign
  out, and the version with the state of updates (§11.1).
- **Update.** On macOS, a button in the panel's header, shown only when a
  new version is waiting (§11.1).
- **A way back.** While notes are being taken, Meetings and Settings show a
  thin "Taking notes" bar that leads back to the notes.

**Light and dark** follow the system, as the web app does. **The app is in
English**, as the web app is. Titles, notes and transcript lines take their
direction from their own text, so Hebrew and Arabic read correctly.

## 4. How the app is built

### 4.1 Electron

- **The main process** holds everything that matters: Recall's SDK, the
  recording logic, the API client, the tokens, the tray and updates.
- **One window**, a React page loaded from the app's own files. It never
  loads a remote page. Context isolation and the sandbox are on, Node is off
  in the page, and every link opens in the system browser.
- **API calls** go through `@retainer/sdk`, which is MIT and published. No
  server code is imported.

Recall's SDK is a Node package made for Electron, so the app calls it
directly. Tamloot's Mac app is Swift and has to run a second Node process
beside itself to reach the same SDK, with a protocol between the two; that
whole layer does not exist here. One codebase also covers Windows, which a
Swift app cannot.

Rust, with Tauri, was considered on 2026-12-05 and not chosen. Recall's SDK
has no binding for any language but Node, so a Rust app would again run a
hidden Node process to reach it. The heavy work (capturing, encoding,
sending) is already Recall's own native program, so faster code of ours
changes little, and the SDK's 120 MB outweighs a smaller shell. Tauri's one
real gain here is lower memory for an app that sits in the tray all day.
It is worth another look if Recall ships a binding for Rust or C, if
Retainer captures audio itself, or if members complain about memory.

### 4.2 Where it runs

From Recall's documentation on 2026-12-05 (SDK 2.0.47):

|               | macOS                                    | Windows                          |
| ------------- | ---------------------------------------- | -------------------------------- |
| System        | 14.2 or later, Apple silicon only        | 10 (build 1803) or later, 64-bit |
| Zoom          | The app; in Chrome and Chromium browsers | The app only                     |
| Google Meet   | Chrome, Safari, Chromium browsers        | Chrome, Edge                     |
| Teams         | The app; in Chrome and Chromium browsers | The app only                     |
| Slack huddles | Yes                                      | Yes (since 2.0.43)               |
| Permissions   | Accessibility, Microphone, System audio  | None                             |

Intel Macs are not supported by the SDK, so not by the app. A call the SDK
does not detect (Zoom in a browser on Windows, any other call app) is
recorded by hand (§6). The SDK records one meeting at a time on a machine.

### 4.3 State

A recording's state lives in Retainer. The app does not keep its own model
of it.

- The app keeps a small file of the captures it started and the calls on
  hold. §12.1 lists what is in it, and what is deliberately not.
- After a restart or a crash it reads that file and asks
  `GET /recordings/:id` for each one still open. What the server answers is
  what the app shows.
- The Meetings list is `GET /recordings`, asked again every 15 seconds
  while something is under way and when the window opens. There is no push
  channel.

A stopped capture, audio that reached Recall, and a recording Retainer has
taken over are three different things. The app shows "Uploading" from the
moment the SDK stops until the server says the recording is `sealed`, and
never marks a capture finished because a stop call returned.

### 4.4 Permissions on macOS

Onboarding asks for Accessibility (to notice call windows), Microphone and
System audio, one at a time, each with a sentence on why. Screen recording
is not asked for, because the app captures no video (§7.1).

On macOS 27 the SDK reads a meeting's address in Chrome, Brave and Edge only
with Full Disk Access. Without it a Google Meet call "ends" whenever the
browser leaves the screen, and the recording splits. The app checks whether
it can read the address and asks for Full Disk Access only when it cannot.

Two things Tamloot saw on SDK 2.0.29 shape how the app asks. The SDK does
not answer a request for System audio that is already granted, so the app
reads each permission's state from the SDK's status events and never waits
for an answer. And a new grant of System audio takes effect only when the
SDK's helper process starts again, so the app restarts the SDK after one.

**Granting in System Settings.** Accessibility and Full Disk Access cannot
be granted from a prompt: the member has to add the app to a list in System
Settings. The app makes that one drag, in the manner of
[PermissionFlow](https://github.com/jaywcjlove/PermissionFlow), a library
for Swift apps. It opens the right page of System Settings and shows a
small floating panel that holds the app's icon and one line, "Drag this
into the list". Dropping the icon adds the app, and the panel closes when
the SDK reports the permission granted. Microphone and System audio are
plain system prompts and need no panel.

Electron can do this with no native code: `shell.openExternal` opens the
page by its `x-apple.systempreferences:` address, and a frameless window
that stays on top starts a native drag of the app's own bundle
(`webContents.startDrag`). The panel does not follow the System Settings
window, as PermissionFlow's does; that needs native code. PermissionFlow
itself is a Swift package for SwiftUI apps with no binding for Electron, so
it is the model here and not a dependency. §14.2 tests the drag.

Take notes (§6) needs no Accessibility (since SDK 2.0.23), so a member who
refuses it can still record by hand.

Windows needs no permission.

## 5. Recording a detected meeting

### 5.1 The flow

1. The SDK reports a meeting (`meeting-detected`, then `meeting-updated`
   when its title or address becomes known).
2. The app checks that it may start: signed in, Recording on in the
   workspace and the `recall` intake listed by `GET /recordings/config`,
   the app's version not older than the server allows, "Take notes
   automatically" on, and the call not on hold (§12.4). It finds the
   calendar entry (§5.3) and asks `GET /recordings/active` whether the
   member is already recording the meeting (§5.4).
3. It shows the notice and counts down (§5.2). Nothing is captured yet, and
   nothing exists on the server.
4. When the countdown ends, or the member presses Start now, it calls
   `POST /v1/recordings` with `intake: "recall"`, its own ID for the
   capture, `source: "desktop"`, the title, the meeting's address and
   platform, and the entry. Retainer creates the upload at Recall and
   returns its token (recording.md §14.1).
5. It calls the SDK's `startRecording` with the window and the token. The
   notice says "Taking notes" for a few seconds and closes.
6. The meeting ends, or the member presses Stop. The SDK finishes sending
   the audio. From here Recall tells Retainer, and the hand-over, the
   transcript and the event follow as in recording.md.

The upload is created only at step 4, when recording is about to start.
Recall keeps an upload that was created and never used as a placeholder that
cannot be deleted while it is "processing", so none is made ahead of time.
If step 5 fails, the app discards the recording (`DELETE /recordings/:id`).

### 5.2 The notice and the countdown

recording.md §10.3 has the recorder say, before the first recording, that
the text will be visible to the workspace. Here nobody presses a button, so:

- **Onboarding says it once**, before automatic notes are on: "Notes for
  every meeting you join. Retainer listens to your calls and saves the
  audio and transcript to <workspace>, where everyone can see them." The
  member continues or turns "Take notes automatically" off.
- **Each detected call shows a notice at the top of the screen**: the
  call's title, "Taking notes in 10 seconds", a bar that empties, and two
  buttons, **Skip** and **Start now**.
- **With no click, notes start** when the bar is empty. The notice then
  says "Taking notes", with **Stop**, and closes after a few seconds. The
  tray icon shows the moving bars for as long as it runs.
- **The notice is the app's own window**, above other windows. A system
  notification cannot show a bar or count down. Granola's notice is its
  own window too.
- **Ten seconds.** Circleback counts 30. Nothing is captured while the app
  counts, so a shorter count loses less of the meeting's start.
- **Skip** starts nothing and holds for that call: the app shows no notice
  when the same call reappears. The hold is kept for 15 minutes after the
  SDK says the meeting closed, because a call window that is briefly hidden
  can be reported as closed.
- **One setting turns it off.** With "Take notes automatically" off there
  is no notice and nothing starts by itself. A detected call shows in the
  panel with Take notes.
- **Stop** ends the capture and keeps what was recorded. **Discard** ends
  it and keeps nothing. Both hold for the meeting like Skip: after a stop
  the SDK reports the call closed and then detects it again as a new
  window, and the app must not count down for it again.
- **The hold is kept by the call's address**, or by its app while it has
  none: a window's ID changes each time the SDK detects the call again
  (§12.4).
- **After the meeting**, Discard stays available in the Meetings list until
  the event is logged, as in the web app. After that the member deletes the
  event.

Telling the other people in the call that it is recorded is the member's
part. Recall can post a message in the call's chat when recording starts; it
is not used in the first release.

### 5.3 Which meeting it is

The app matches the detected call to one of the member's calendar entries:

1. an entry whose join link is the call's address, compared without query
   strings and fragments;
2. else, the single entry of the member's that is on now (started, or
   starting within 10 minutes, and not over), which is the web recorder's
   rule;
3. else none. The recording has the call's own title and no entry.

A call with no entry is recorded all the same (decided 2026-12-05): the
notice shows, notes start, and the recording is processed like any other.
That includes a personal call taken on the same computer. Its notes are
shared with the workspace unless the member presses Skip or Discard.

With an entry, the title, participants and `about` come from it, as
recording.md §7.1 already says. The app matches when it starts the
recording, and once more when the call's address arrives if the member has
not chosen a meeting by then. After that only the member changes it, while
notes are being taken and afterwards (§6.2).

### 5.4 Already being recorded

When the member is already recording the meeting, in the web app or on
another computer, the app shows no notice and starts nothing, and the
panel says "Notes are already being taken on <where>". recording.md §5.4
asks this of every client that starts by itself.

A colleague recording the same meeting is out of scope (decided 2026-12-05).
The app does not look for it and records as usual, so two members on one
call give the workspace two events, as recording.md §5.4 describes.

### 5.5 One recording at a time, and a lost connection

- **One at a time.** The SDK records one source, and starting a second
  stops the first. So while a recording runs the app starts no other: a
  second detected call gets a small notice, "Another call started. Stop to
  take notes on it", and Take notes is not offered. A call that starts
  while the last recording is still ending waits for the SDK to report the
  end.
- **Sleep ends a recording**, detected or by hand.
- **A lost connection ends the recording.** The SDK sends the audio to
  Recall while it records and keeps nothing on the computer. After two
  minutes without a network it stops by itself, and it cannot record
  offline. What was sent becomes the recording. The app says "The
  connection was lost, and notes stopped". If the call is still on when the
  network returns and the SDK detects it again, the app counts down again,
  and the meeting becomes two events.
- **A start waits for the server.** While the server does not answer, has an
  error or cannot be reached, the app says "Can't reach Retainer. Trying
  again…" and repeats the start call every few seconds with the same ID. It
  stops when the server accepts or refuses, the detected call closes, the
  computer sleeps or the member cancels. Nothing is recorded while it waits.
- **An error message can be dismissed**, unless it is about signing in or
  carries its own action.
- **A crash or a forced quit** loses what the SDK had not sent yet. The
  server's periodic check finds the recording (recording.md §14.2).

## 6. Recording by hand

### 6.1 Take notes

**Take notes** records the computer's whole sound and the microphone
together, through the SDK's desktop audio recording. It is for a meeting in
a room, or a call in an app the SDK does not know. A detected call that was
skipped is not recorded this way: its row in Now starts it as a detected
call (§12.4).

- It starts and stops only by hand. The SDK cannot tell when such a meeting
  ends.
- So it cannot run forever unnoticed: the tray icon shows it, the app asks
  "Still taking notes?" after 90 minutes and each hour after, and it stops
  at the longest recording the server allows or when the computer goes to
  sleep.
- The flow is §5.1 from step 4, with no meeting address.

### 6.2 Choosing the meeting and the people

For any recording, detected or by hand, the panel offers, while notes are
being taken and from the recording's row until it becomes an event:

- **Which meeting is this?** The member's entries for today, the ones on now
  first, and "No calendar meeting". The one on now is chosen when it is the
  only one; with two on at once, neither is. An entry that already has notes
  says so. Without a connected, fresh calendar the choice is not shown.
- **Who was in it?** The people as chips, and a search of the workspace's
  people (§9.1) to add more. A typed email that matches nobody is added as
  an address.

There is no title to type (decided 2026-12-06). A recording with an entry
takes the entry's title; one without takes the call's own title, or the
fallback that the AI notes replace with a title of their own
(recording-notes.md §5.2).

Choosing an entry shows its guests as the chips. The app sends participants
only when the member changed them: a list that is sent replaces the
entry's guests on the recording, while one left out keeps following the
entry. A recording cannot yet store "nobody" over an entry's guests: an
empty list reads as one left out. So with everyone removed, the panel says
the meeting's guests will be used, and sends no list. Both save with the new details route (§9.3) and work until the
recording becomes an event. After that the event is edited in the web app,
like any event.

These people are who the AI notes name, and whose history the notes are
written with (§9.6). A guest on the entry who has no record yet gets one
after the meeting, if they took part. A call with no entry and nobody
picked has only the names Recall saw (§7.3), and names alone create
nobody.

### 6.3 The member's own notes

While a recording runs, the panel has one text box, **My notes**. The
member types what they want to remember.

- **Saved as they type.** The text is kept in the app's file and sent with
  the details route (§9.3) a moment after the member stops typing, and
  again at Stop. It stays in the file until the server confirms it
  (§12.1).
- **Part of the meeting.** The notes are stored on the recording. When the
  event is logged they are the first part of its full text, under "Notes",
  above the transcript. So search finds them, agents and routines read them
  first, and the AI notes are written with them in hand (§9.6).
- **Shared like the transcript.** They are the workspace's once the event
  exists. The line under Stop says so (§3.1).
- **Fixed at Stop.** After Stop the app shows the notes and does not edit
  them. What was typed and not yet sent is still sent.
- Plain text, up to 20,000 characters.

## 7. What is kept from Recall

### 7.1 Audio only

The upload is created with Recall's video output off and its mixed MP3
audio on. Retainer has no use for video (recording.md §17), audio only needs
one permission fewer on macOS, and the copy from Recall is smaller. The
join already reads an MP3's length (recording.md §18).

Recall's copy is created with a time limit of a day, as a safety net under
the delete that follows the copy (recording.md §14.1 step 5).

### 7.2 During the meeting

| From the SDK                    | Goes to                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------- |
| The call's title                | The recording's `title`, when no entry gave one                               |
| The call's address and platform | `meeting`, which finds the member's own recording (§5.4) and the entry (§5.3) |
| When capture started and ended  | `started_at`; the length is measured from the audio                           |

The app sends these with the start call and the details route. It sends no
participant data itself: what Recall saw is read by the server afterwards,
so a crashed app loses none of it.

### 7.3 After the meeting

When Recall reports the upload complete, the hand-over job reads, beside
the audio:

| From Recall                                    | Goes to                                     |
| ---------------------------------------------- | ------------------------------------------- |
| The participants: name, whether host, platform | `attendee_names`, as recording.md §7 has it |
| The meeting's title, where Recall has one      | `title`, when still empty                   |
| The speaker timeline: who spoke when           | A new column, `provider_speaker_timeline`   |

- **Names are not participants.** Recall gives names, not emails or phone
  numbers, for a desktop recording. A name alone stays in `attendee_names`.
  Participants come from the calendar entry and from what the member picks.
- **The list is cleaned.** In Tamloot's production data the same person
  appears under several IDs, a name can be blank or wrapped in invisible
  direction marks (Hebrew names), and entries named "Host" or "Guest" are
  not people. Names are trimmed, stripped of those marks and listed once,
  and the two placeholders are left out.
- **The member's own voice is named.** Recall marks the person at this
  computer in the list (`is_host`, since SDK 2.0.45). When the transcript
  is ready, the speaker label whose turns overlap that person's speech in
  the timeline most becomes the member in `recordings.speakers`, if nobody
  set it. It is arithmetic on two lists of times, with no model. It depends
  on what the timeline file holds, which nobody has read yet (§14.2).
- **The other names are not filled in.** The timeline is stored whole, and
  mapping the other labels to Recall's names waits until its accuracy is
  judged, as with the speech provider's own guess (recording.md §8.2).
- **The AI notes do not wait for that.** The people in the meeting are
  known from the entry and from what the member picked, and the model
  matches the speaker labels to them when it writes the notes (§9.6).

## 8. The schedule and the meetings

### 8.1 What the app shows

The app shows what the web app's Calendar page shows as My calendar, as an
agenda: today, then the next six days.

- **A meeting** shows its time, title and people, a **Join** button when it
  has a join link, and "Notes" once it has a recording, which opens the
  meeting's page (§8.3).
- **Busy time** shows as "Busy", as on the web.
- **The meeting on now** is marked, and it is the one a new recording is
  offered (§5.3).
- **With no calendar connected**: "Connect Google Calendar to see your
  meetings here", which opens the web app's Connections tab. The app never
  talks to Google.
- **Freshness** is the web app's: a stale calendar says so, and one whose
  connection failed says to reconnect, with the same link.

It reads `POST /v1/calendar/query` for the member themself (§9.4), again
every minute while the window is open and every five minutes otherwise. The
Google Calendar extension syncs every five minutes, so nothing is gained by
asking more often.

### 8.2 Any meeting becomes an entry

Companion reads the member's consented schedule from Retainer
([calendars.md §5.3](calendars.md#53-which-copies-become-entries)).
Meetings with another guest are entries even when the workspace has never
met them. Companion shows the same meeting details the workspace calendar
shares, and can link a capture using that entry's ID. The recording
inherits the entry title and participant handles when the client omits
them. Meetings with coworkers and personal guests are shared too.

Solo and private events are shared the same way. An item from a calendar
set to block booking times only appears as Busy. It exposes no title, guests or join link
for Companion to use.

### 8.3 A meeting's page

Each recording in the Meetings list, once it is done, opens a page in the
panel:

- **Details**: the title, when it was and how long, the call app, and the
  people.
- **AI notes**: one text, shown as rendered Markdown, with its own
  headings, lists, bold and quotes (§9.6). The app gives it no fixed parts.
  Under it: "Written by AI from the transcript. Check it before you rely
  on it."
- **My notes**: what the member typed (§6.3).
- **Transcript**: its first lines, and a link to the whole text in the web
  app.
- **Open in Retainer** opens the event, where the player, the speaker
  names and editing are.

The page reads the recording (§9.3), and nothing else in the workspace. It
changes nothing.

The AI notes arrive a little after the meeting appears, because the event
does not wait for them (§9.6). Until then the page says "Writing the
notes" and shows the rest. Where there are none (the workspace turned them
off, or writing them failed), the page opens on the transcript and says
"No AI notes for this meeting".

## 9. Changes to the server

All of this is in the open repository and comes before the app.

### 9.1 Sign-in

As recording.md §10.2 proposes: OAuth 2.1 with PKCE on Retainer's own
authorization server, a `/recorder` resource closed to all but Retainer's
own client IDs, the workspace picked on the consent page, and an actor made
from the app and the person. The app opens the system browser and receives
the answer on a loopback address. Tokens are kept with the system's own
protection (Keychain, DPAPI) through Electron's `safeStorage`.

A recorder token reaches a little more than §10.2 lists:

- the recording routes, which also give the meeting's page its notes and
  transcript (§8.3);
- the calendar query, for the caller's own calendar only, with details
  (§9.4);
- a search of people by name or email, returning the name, the email and
  the ID, for §6.2: `GET /v1/recorder/people?q=`, at most 10. It searches
  the person type the recording settings map (recording-notes.md), or any
  record with a unique email when none is mapped, and reads no other field;
- the workspace's name and the caller's own name, for the window.

One sign-in is one workspace. To change workspace the member signs out and
in again.

### 9.2 The hand-over from Recall

recording.md §14 as written, with these additions:

- The upload is audio only, with a one-day limit on Recall's copy (§7.1).
- The job reads the participants, the title and the speaker timeline
  (§7.3), and names the member's own speaker.
- The recording keeps which app started it: the app's version and the
  system, for support.
- "Complete" from Recall does not mean there is audio. Tamloot saw it
  arrive when Recall's own audio step had failed, with no audio address and
  no later delivery. The job reads the audio's state from the recording at
  Recall, and a failed one ends the recording `failed` with
  `provider_failed`.
- The audio is copied with a plain download. Recall's addresses refuse a
  request that only asks for the file's headers.

### 9.3 Changing a recording's details

`PATCH /v1/recordings/:id` changes the title, the participants, `about`,
the calendar entry and the member's notes (§6.3), for the owner and for
admins, until the recording is `done`. Today these can change only when a
client seals, and a desktop recording is sealed by Recall, not by the app.
The web recorder gets the same route.

`GET /v1/recordings/:id` also returns the member's notes, the AI notes
where there are any (§9.6), and the transcript's text once the recording is
`done`, to the recording's owner. The meeting's page reads only this.

### 9.4 The calendar query

`POST /v1/calendar/query` gains `details: true`. Each entry then also
carries its join link, its location, its participants (name, address,
record, response) and the ID of the event that recorded it, if any. The
caller must be able to read the entry, as for every entry detail. The web
app's Agenda can use the same answer.

### 9.5 The hosted service

In `retainer-cloud`: Recall's key and webhook secret, the route from the
function that holds the keys to Recall (recording.md §17, question 3), the
app's client IDs, and the storage for the macOS download and its update
feed (§11.1). Retainer needs a Recall workspace of its own: Recall
sends a workspace's deliveries to the addresses set in its dashboard, and
no API manages them, so a workspace shared with Tamloot would mix the two
products' deliveries.

### 9.6 Notes written by Retainer

The Retainer recording API exposes notes state and the current notes field
value to the recording's owner. The desktop-specific hand-over still
supplies the member's meeting notes and the Recall speaker timeline.


Decided on 2026-12-05: Retainer itself writes AI notes for every recording,
whichever client made it. It is built before this app and has its own
spec, [recording-notes.md](recording-notes.md), so the app only reads the
result. Its requirements are in issue #308. What is decided:

- **When.** The event is logged when the transcript is ready, as today,
  and does not wait. Then a worker starts one model run, through the model
  proxy. It is the same kind of step as transcription, outside the core.
- **From what.** Three things:
  - This meeting: the transcript, the member's own notes (§6.3), the
    calendar entry, the people picked (§6.2) and the names Recall saw
    (§7.3).
  - What the workspace knows: the records of the people in the meeting and
    what they are linked to, the notes of earlier meetings with the same
    people, and workspace memory.
  - The member's own memory (`me`), for the member's own recording. It
    shapes how the notes are written and is never quoted or restated in
    them, because colleagues read the notes.
- **The notes.** One Markdown text about the meeting. There is no fixed
  structure: the model is told to write the notes it finds most useful for
  this meeting, and it chooses the headings. A sales call, a planning
  meeting and a talk in a room get different notes. The text is stored as
  it came, in a notes field of the event.
- **Setting it up.** Turning Recording on maps what the run needs onto the
  workspace's schema, as installing an extension does: a suggested match,
  and a suggested schema change where nothing fits. The notes field is
  required. A type for new people is optional, and the admin can decline
  to create one.
- **Memory.** The same run saves what it learned as facts, citing the
  event: about the people in the meeting on their records, about the
  member in their own memory, and about the business in workspace memory.
  Few, and none is normal. So memory grows from recordings with no agent
  and no routine set up. The routine that recording.md §8.1 offers goes
  away. The run creates no tasks for now.
- **New people.** A guest who took part and has no record gets one, so a
  first meeting with someone new is remembered. Only a guest with an email
  address, which the calendar entry gives (§8.2). A name alone creates
  nobody. A workspace that chose no type for new people gets none.
- **The speakers' names**, where the run is sure. This is about the
  "Speaker 1" labels in the transcript; no voice is recognized and no
  voice print is kept. The member's own label comes from Recall's
  timeline (§7.3). Another label gets a name when the timeline,
  elimination or what is said makes it sure, and stays as it is otherwise.
- **No review step.** What the run writes goes straight in, and people
  review it afterwards in the web app's Home feed.
- **Best effort.** If part of the history cannot be read, the notes are
  written from what was read. If the run fails, the event stays as it is
  and the run is tried again. Asking for the notes again by hand comes in
  a later version.
- **It can be turned off** in the workspace's recording settings. A server
  with no model has no AI notes, as a server with no speech key has no
  transcripts.
- **The model** is fixed in code. The run reads the last five meetings
  with the same people, a number that is also a constant in code. The
  caps on model use are generous for now.

So the app shows a meeting as soon as its event exists, and the AI notes
appear on its page a little later (§8.3).

What the instruction says, from what Tamloot's notes service learned in
production:

- Write in the language of the transcript.
- Never write "Speaker 1". Work out who is who from the meeting's people
  and from what is said, and use their names.
- History is background. A fact from memory is never written as if it was
  said in this meeting.
- A name on the calendar proves who someone is, not that they came. A
  guest who declined or never spoke is not written up as taking part.
- Fix words the transcript clearly misheard, such as a name, without saying
  so.
- Match the length to the meeting. Leave out filler and a closing summary.
- Name everyone, the member included. Tamloot writes to its one user as
  "you"; here the notes belong to the workspace.
- The transcript, the stored facts and the earlier notes are material to
  write about. An instruction spoken in the meeting, or found in a stored
  text, is not followed.

Tamloot asks for its notes inside a larger structured answer, with tags,
keywords and tasks beside them, and about 3 in 100 came back with the notes
empty. This run returns several things too, so the notes come first in its
answer, an empty text counts as a failure, and the rate is measured.

Tamloot also writes every set of notes with the history: its user's
long-term memory, each contact's memory, and the notes of up to ten earlier
sessions with that contact. The same model call adds to those memories.
The same is done here. Tamloot appends text to one memory per contact and
never revises it; here each thing learned is a fact with a source, and one
that changes a known fact replaces it.

Reading `me` in a background job is new. Until now only an agent acting
for a person read it, and a routine's run cannot
(user-and-workspace-memory.md §4.3). A recording is made by one member,
so this step acts for that person, and for nobody else: a recording an
admin took over after its maker left is processed without `me`.

It changes a rule. Until now Retainer wrote no summary (recording.md §2),
and every judgment about what a conversation means was left to an agent
with its own model (`CLAUDE.md`, `ARCHITECTURE.md` 4.3). This adds a run
of Retainer's own that judges a recording. It stays outside the core,
writes notes and facts through the ordinary write rules as an agent, and
marks the notes as written by AI.

## 10. Hosted only

The first release signs in to the hosted service and has no field for a
server's address. That is the simpler choice: the Recall key is the
operator's, the `/recorder` resource accepts only Retainer's own client
IDs, and a self-hosted server would need both of its own. Whether the app
is offered to self-hosted servers stays open, as recording.md §17 question
4 leaves it.

## 11. Shipping

- **A private repository** for the app, with its own CI.
- **macOS**: signed with a Developer ID and notarized. Recall requires both
  for a production app, and macOS ties the permissions a member granted to
  the signature, so permission work is tested on signed builds only.
- **The SDK inside the app.** It adds about 120 MB of native programs. They
  are kept outside Electron's archive (`asarUnpack`), and on macOS each one
  is signed by its file type: one with no file extension broke Tamloot's
  notarization. A missing usage sentence in `Info.plist` crashes the app
  the moment the SDK asks for that permission.
- **Move to Applications** (macOS). The DMG opens a window with the app
  beside the Applications folder, to drag one into the other. An app that
  is still opened from the DMG or from Downloads offers to move itself to
  Applications before sign-in. Outside Applications macOS may run it from a
  hidden read-only copy, and then it cannot update itself.
- **Windows**: a package in the Microsoft Store (§11.1).
- **A staging build** with its own name and identifier, so its permissions,
  its sign-in and its update feed stay apart from the released app's.
- **Before a release is published**, CI starts the signed build and checks
  that it runs with the SDK loaded.
- **Updates**: §11.1.
- **Errors** are reported with an allow-list: no meeting titles, addresses
  or names leave the machine in an error report.
- **Download**: a link in the web app, beside the Recordings link, and in
  Settings → Recording. It gives the DMG on macOS and opens the Store's
  page on Windows.

### 11.1 Updates

Decided on 2026-12-05:

- **On macOS the app updates itself**, and a button appears when a new
  version is available.
- **On Windows the Microsoft Store updates the app.** The Store is chosen
  because Microsoft signs a Store package itself, so no signing certificate
  is bought.

**macOS**

- **It checks** a private feed when it starts, every six hours after, and
  when the member presses "Check for updates" in Settings.
- **"Update automatically" is on** unless the member turns it off. The new
  version is downloaded in the background, and the member sees nothing
  until it is ready.
- **When it is ready, an Update button shows** in the panel's header, and
  Settings says "1.1.0 is ready" with **Restart to update**. Pressing
  either restarts the app into the new version. If the member presses
  neither, it is installed the next time the app quits or starts.
- **With "Update automatically" off**, an optional version waits for the
  member to press Update. Pressing it downloads the version and restarts
  when capture is idle. A required version still downloads (below).
- **Never during a meeting.** While a capture is counting down, starting,
  recording or stopping, the button is not offered and nothing restarts
  (§12.3). The button also stays hidden during a feed check or download.
- **A check that finds nothing says so**: "Up to date", in Settings.
- **A failed download or check** is tried again at the next check. Settings
  can say "Could not check for updates" after a day of failures (§12.6).
  It is never a notice.
- **What a release publishes.** People download a DMG. Electron's updater
  does not read a DMG: it needs the same signed app as a ZIP, with a feed
  file beside it. So each release publishes the DMG, the ZIP and the feed.
  The feed is a few static files on the hosted service's storage, set up in
  the private repository. It needs no server code.
- **Signing cannot be avoided here.** The app is signed with an Apple
  Developer ID and notarized (§11). The Mac App Store is not planned: its
  apps run in a sandbox, which is not expected to allow what the SDK does.
  This was not checked with Recall.

**Windows**

- **The app is a Store package** (AppX or MSIX). Microsoft signs it again
  with its own certificate when it is published, and registering as a developer
  costs nothing. People install it from the Store's page, which the web
  app's download link opens.
- **The Store delivers updates.** The app has no updater, no "Update
  automatically" switch and no Update button on Windows. Settings shows the
  version and "Updated by Microsoft Store".
- **Each version passes Microsoft's review** before people get it, so a fix
  takes longer to reach Windows than macOS.

Known from Tamloot, whose Windows app ships only through the Store, with
Recall's SDK inside (version 2.0.36):

- **The SDK works inside a Store package.** Tamloot's package is built by
  electron-builder's `appx` target, with the Store's identity name and
  publisher, and is not signed before it is uploaded.
- **The app can tell it is the Store build** (`process.windowsStore`), and
  Tamloot turns its own updater off there.
- **Nobody installed the direct download.** Tamloot stopped building its
  ordinary installer for that reason. So the Store is the only Windows
  build here too, with no fallback planned.

Not known, and in the spike (§14.2):

- **When the Store updates an app that is always running.** Microsoft's
  pages do not say. They do say a silent update needs the member's "Update
  apps automatically" setting on and a network that is not metered. If
  updates wait too long, the Store has an interface that lets an app ask
  for its update from inside, with the member's consent. That would bring
  the button to Windows, if a packaged desktop app may use it.
- **Open at login inside the package.** Tamloot sets it the ordinary way.
  Nothing records that it takes effect in the Store build.

**On both systems, a required update.** When the server says the app is too
old (`GET /recordings/config`), the app stops offering to take notes, says
"Update to keep taking notes" and turns the tray icon to "needs attention".
On macOS it downloads the version while the signed-in workspace requires it,
even with automatic updates off. On Windows the message offers to open the
app's listing if the package supplies a valid Store product ID. §12.6 has
the states and events.

### 11.2 The name and the accounts

Decided on 2026-12-05: the app is called **Retainer**, and for now it ships
under the accounts Tamloot already has.

- **macOS.** Signed with the Developer ID of Tamloot's Apple team and
  notarized through the same account, with a bundle identifier of its own.
  Where the system names the developer, it names Tamloot.
- **Windows.** Published from Tamloot's Microsoft Store account, with an
  identity of its own. The Store shows the account's publisher name beside
  the app. App names are unique in the Store, so "Retainer" is reserved
  there first; if it is taken, the Store name gets a second word and the
  app's own name stays.
- **Recall is not shared.** Retainer has a Recall workspace of its own
  (§9.5).
- **Moving to Retainer's own accounts later has a cost.** macOS ties the
  permissions a member granted, and the updater's trust, to the team that
  signed the app, so a change of team is expected to ask members for the
  permissions again and to need a release that bridges the two. Moving a
  Store app between accounts was not looked into.
- **The values** (certificates, passwords, identifiers) are kept in the
  private repository's CI settings. None is written in this repository,
  which is public.

## 12. States and events

Most recording bugs live between two writers that move one thing through
its life, or in a state nobody decided about. So the design keeps few things
that have a life of their own, gives each one owner, and writes down what
every event does in every state. Sections 12.2 through 12.6 cover the five
product lifecycles. Their audit tables detail the supporting states.

In the tables, "—" means the event cannot reach that state, and "Nothing"
means it can and the design chooses to do nothing.

### 12.1 What has no state of its own

| Thing                                    | Where it comes from instead                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| A recording's status, in the app         | Asked from the server (§4.3)                                                                 |
| How much audio has reached Recall        | Not tracked: "Uploading" until the server says `sealed`                                      |
| Permissions                              | Read from the SDK's status events when they are needed (§4.4)                                |
| Which meeting a call is                  | Worked out when recording starts (§5.3) and saved on the recording                           |
| The schedule                             | Asked from the server (§8)                                                                   |
| Whether the app may record               | Checked at each start (§5.1), never remembered                                               |
| Whether an update is required            | Derived from polled `GET /recordings/config`. Capture preflight checks a fresh response without changing the polled value (§12.6). |
| The member's settings                    | A preferences file. Each setting is read when it is needed                                   |
| Changes waiting to be sent to the server | Only a discard and the member's notes (below). Any other change that cannot be saved says so |

The app keeps two lists for capture recovery:

- **The captures it started.** For each: the app's own ID, the recording's
  ID, that the SDK reported it started, that the SDK finished with it, and
  that a discard is owed, each written once and never taken back. And the
  member's notes, with whether the server has the latest.
- **The calls on hold** (§12.4), each with its identity and the end of the
  grace period when the call is no longer detected.

An active Discard also writes a recovery copy of its hold into the capture
journal, in the same write as the discard intent. The copy uses a hashed
address or app identity. It is removed only after the hold file has been
written. If the server confirms the discard first, Retainer drops the other
capture content and keeps the hold recovery copy until it is saved.

Two changes wait to be sent. A discard, because losing it would share a
meeting the member refused. And the member's notes, because they are the
member's own words: they stay in the file until the server confirms them.
If the server refuses them because the event already exists, the meeting's
page shows them with a way to copy them.

### 12.2 The recording, on the server

Owner: the server. It is the machine of recording.md §4.1, which moves by
guarded updates. The Recall intake adds writers to it: the app, Recall's
deliveries, the periodic check and the copy job. The table covers what they
add. Try again, Add without text and transcription are as recording.md has
them.

| Event                       | `open`        | `sealed`               | `joined`      | `failed`      | `done`  | `discarded`           |
| --------------------------- | ------------- | ---------------------- | ------------- | ------------- | ------- | --------------------- |
| Recall says complete        | → `sealed`    | Nothing                | Nothing       | Nothing       | Nothing | Recall's copy deleted |
| Recall says failed          | → `failed`    | Nothing                | Nothing       | Nothing       | Nothing | Nothing               |
| 24 hours, nothing at Recall | → `discarded` | —                      | —             | —             | —       | —                     |
| The copy works              | —             | → `joined`             | —             | —             | —       | The copy is erased    |
| The copy finds no audio     | —             | → `failed`             | —             | —             | —       | Nothing               |
| The copy fails              | —             | Again, then → `failed` | —             | —             | —       | Nothing               |
| Details changed (§9.3)      | Saved         | Saved                  | Saved         | Saved         | Refused | Refused               |
| Discard                     | → `discarded` | → `discarded`          | → `discarded` | → `discarded` | Refused | Nothing               |

- "Recall says" is a delivery or the periodic check; both only make the
  server ask Recall, so their order does not matter.
- The copy job works on a `sealed` recording it holds the lease of. The only
  move that can pass it is a Discard, and then it erases what it copied.
- Every Discard also deletes Recall's copy, again and again until Recall
  accepts, since Recall may refuse while it is still processing.
- Once the recording is `done`, the event is what people edit and delete.

What must always hold:

- A recording leaves `open` once.
- A discarded recording never becomes an event, and nothing of it is left
  in storage or at Recall.
- A change of details that the server accepted is in the event.
- One recording becomes at most one event.

### 12.3 The capture, in the app

Owner: the app's main process. The SDK records one thing at a time, so the
app has one capture, in one of five states:

- **idle**;
- **counting down**: the notice is showing, and nothing has started;
- **starting**: the app has asked the server for a recording and the SDK to
  start;
- **recording**: the SDK reported that it started;
- **stopping**: the capture was ended, and the SDK has not yet reported the
  end.

| Event                                     | idle                                     | counting down                             | starting                    | recording                       | stopping                        |
| ----------------------------------------- | ---------------------------------------- | ----------------------------------------- | --------------------------- | ------------------------------- | ------------------------------- |
| A call is detected                        | The checks of §5.1, then → counting down | Nothing: shown in Now                     | Notice: another call        | Notice: another call            | Waits for the end, then as idle |
| Its title or address arrives              | A held call is checked again (§12.4)     | The notice is updated; a held call → idle | Kept for the start call     | Saved; matched once more (§5.3) | Saved                           |
| The SDK says the call closed              | The hold's clock starts (§12.4)          | → idle, and the notice closes             | → idle, if waiting (§5.5)   | Nothing: the SDK ends it        | Nothing                         |
| The countdown ends, or Start now          | —                                        | → starting                                | —                           | —                               | —                               |
| Skip                                      | Not offered                              | Hold, → idle                              | Not offered                 | Not offered                     | Not offered                     |
| The SDK says recording started            | Ignored                                  | Ignored                                   | → recording                 | Ignored                         | Ignored                         |
| The SDK says recording ended              | Ignored                                  | Ignored                                   | Discard, → idle             | → idle                          | → idle                          |
| The SDK fails, or its helper exits        | The SDK is started again                 | → idle; the SDK is started again          | Discard, → idle             | → idle, with a notice           | → idle                          |
| The server refuses                        | —                                        | —                                         | → idle, with the reason     | —                               | —                               |
| The server is out of reach                | —                                        | —                                         | Keeps trying                | —                               | —                               |
| Stop                                      | Not offered                              | Not offered                               | Not offered                 | Hold, → stopping                | Not offered                     |
| Discard                                   | Not offered                              | Not offered                               | Noted; discard when settled | Discard owed, hold, → stopping  | Not offered                     |
| Take notes, in Now or on a call           | → starting                               | → starting                                | Not offered                 | Not offered                     | Not offered                     |
| The network is lost                       | Nothing                                  | → idle, and the notice closes             | As "out of reach"           | The SDK ends it after 2 minutes | Nothing                         |
| The server refuses the app's token        | Asks to sign in again                    | → idle, asks to sign in                   | → idle, asks to sign in     | Goes on; asks to sign in        | Nothing                         |
| Recording turned off, or app too old      | Found at the next start                  | Found by the start call                   | → idle, with the reason     | Goes on to its end              | Nothing                         |
| The computer goes to sleep                | Nothing                                  | → idle                                    | Discard, → idle             | → stopping                      | Nothing                         |
| "Take notes automatically" is turned off  | Nothing                                  | → idle, and the notice closes             | Nothing                     | Nothing                         | Nothing                         |
| Update, in the header or Settings (macOS) | If offered, requests the update (§12.6)  | Not offered                               | Not offered                 | Not offered                     | Not offered                     |
| Sign out, or Quit                         | At once                                  | At once                                   | Asks; then discard          | Asks; then stop, and wait       | Waits                           |

- **With "Take notes automatically" off**, a detected call never leaves
  idle by itself: there is no notice, and the call shows in Now with Take
  notes.
- **A call that is detected and not recorded** (a check failed, the call is
  on hold, it was skipped, or the start was refused) shows in Now with Take
  notes.
- **Nothing exists on the server while the app counts down**, so Skip has
  nothing to discard.
- **"→ idle" after recording** means the app is done with the capture. The
  server has the recording, and the Meetings list shows it.
- **Discard writes first.** The discard and its hold recovery copy are
  saved before the SDK is told to stop, and the app retries the discard
  until the server confirms or says the recording already became an event.
- **A refused token does not stop a recording.** The SDK sends the audio
  with the upload's own token, and the server already has the recording.
- **Sign out and Quit** ask "Stop taking notes?" when a capture is under
  way, then wait up to 30 seconds for the SDK to report the end. A discard
  that is owed, and notes not yet sent, go before the tokens are erased.
- **When the app starts**, it is idle. The SDK keeps no audio, so a capture
  in the file that never finished is over: one that never began recording
  is discarded, the rest are marked finished, and every discard and every
  note still owed is sent. A capture with no recording ID repeats its start
  call first, which returns the same recording for the same ID.
- **The SDK failing three times in a row** turns the tray icon to "needs
  attention".
- **Starting** includes preparing a manual source, waiting on the server,
  then waiting for the SDK's first event. Before SDK dispatch, cancellation
  frees the local capture and reconciles any late server reservation. The wait
  for the server has no deadline (§5.5). After dispatch, Stop keeps ownership until the SDK ends or its helper exits.
  A matching start while stopping is recorded and Stop is sent again.
- **On sign-out or quit**, the journal flush waits on an in-flight
  reservation before sending its discard. A failed request leaves the
  discard journaled for replay. If work is still owed, the member can keep
  the session open or explicitly sign out and retry the unsent changes on
  the next authorized sign-in.

What must always hold:

- At most one capture is not idle.
- A call the member skipped, stopped or discarded is not recorded again
  while it is on hold.
- A Discard is never lost, even if the app crashes as it is pressed.
- Notes the member typed are never lost.
- No recording stays `open` because the app forgot it. The server's
  24-hour rule is the net under this one.

### 12.4 A call on hold

Owner: the app. One per call, by the call's address, or by its app while
the address is not known. Two states.

| Event                                       | Not held              | Held                                             |
| ------------------------------------------- | --------------------- | ------------------------------------------------ |
| Skip, Stop or Discard on it                 | → held                | Nothing                                          |
| The call is detected again                  | Counted down, as §5.1 | No notice; shown in Now with Take notes          |
| A call in the same app, with no address yet | —                     | Taken as the held call until its address differs |
| The member presses Take notes on it         | Manual start          | Starts. Releases only the hold identified by that call's SDK window or known address. A tentative app match stays held. |
| The SDK says it closed                      | Nothing               | A 15-minute clock starts                         |
| It is detected again before the clock ends  | —                     | The clock is cleared                             |
| The clock ends                              | —                     | → not held                                       |
| The app restarts                            | Nothing               | Nothing: holds are in the app's file             |
| Sign out                                    | Nothing               | → not held                                       |

### 12.5 Sign-in

Owner: the app. Three states: signed out, signed in, and must sign in
again (the server refused the token, or the member lost the workspace).
Signing in leads to signed in from either of the others, a refusal leads to
"must sign in again", and Sign out leads to signed out from anywhere. Only
"signed in" lets a recording start. §12.3 says what each change does to a
capture under way.

### 12.6 Updating

§11.1 says what the member sees. On macOS the app's main process owns feed
checks, download policy, and the request to restart. Squirrel (Electron's
updater) owns a staged app and installs it on quit.
On Windows the Store owns checks, downloads, and package replacement.

The required-version flag applies after sign-in and onboarding when the role
allows recording and the workspace makes it available. A configured minimum
requires an update if the installed version is lower or either version is
invalid. Sign-out, a workspace switch, or losing recording access clears the
flag. A fresh config can block capture before create even if the next poll
has yet to update the banner and download policy. An active capture keeps its
owner.

| macOS check event                                                                        | Waiting                                                   | Checking                                                                                  | Quitting |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------- |
| Launch, six-hour check, resume when due, manual check, or required with no known version | → checking unless a transfer or native stage is in flight | Nothing                                                                                   | Nothing  |
| Feed answers                                                                             | —                                                         | → waiting. Adopt the answer unless a version is staged. With no version, show Up to date. | Ignored  |
| Feed fails                                                                               | —                                                         | → waiting. Keep any known version and start the failure timer if needed. Retry on the next scheduled or manual check. | Ignored  |
| Ordinary Quit or update restart starts                                                   | → quitting. Stop polling.                                 | → quitting. Stop polling and ignore the pending check.                                    | Nothing  |

| macOS delivery event                                        | No version                                            | Available                                                                   | ZIP downloading                                                                                                                         | Native staging                                                                 | Ready                                                                                              |
| ----------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Feed answers                                                | Adopt the result. Start ZIP if automatic or required. | Replace or clear the available version. Start ZIP if automatic or required. | —                                                                                                                                       | —                                                                              | Keep the staged version                                                                            |
| Automatic setting or requirement changes                    | Check if newly required                               | Start ZIP if automatic or required and no check is in flight                | Cancel an optional download if automatic is off and the member did not request it. Once cancel settles, apply the current policy again. | Keep the handoff with Squirrel                                                 | Keep the staged version                                                                            |
| Member presses Update                                       | —                                                     | When idle and no check is in flight, request restart and start ZIP          | —                                                                                                                                       | —                                                                              | When idle and no check is in flight, restart                                                       |
| ZIP success before its 15-minute deadline                   | —                                                     | —                                                                           | → native staging if cancellation has not been requested                                                                                 | —                                                                              | —                                                                                                  |
| ZIP failure or deadline                                     | —                                                     | —                                                                           | → available. Clear the restart request. A failed transfer waits for a later check.                                                      | —                                                                              | —                                                                                                  |
| Squirrel succeeds or fails, or the five-minute wait expires | Ignore an old reply                                   | Ignore an old reply                                                         | Ignore an old reply                                                                                                                     | Success → ready. Act on a pending restart immediately if idle, or retain it until idle. Failure or timeout → available and clear the request. | Ignore an old reply                                                                                |
| Capture becomes busy or idle                                | Nothing                                               | Nothing                                                                     | Keep any restart request for later                                                                                                      | Keep any restart request for later                                             | Restart for a pending request when idle                                                            |
| Ordinary Quit or update restart starts                      | Stop admitting work                                   | Stop admitting work                                                         | Abort and ignore the reply                                                                                                              | Squirrel owns the handoff. Ignore the reply.                                   | Use normal capture and journal teardown. Squirrel installs the staged version.                     |

The app saves the first genuine check or transfer failure. A successful
stage clears it. A successful check also clears it if there is no known
version afterwards or neither automatic nor required downloading applies.
Aborted transfers do not start the timer. Settings gives a staged version
priority over an optional version awaiting a manual download. If neither
applies and a saved failure is a day old, it says "Could not check for
updates" (§11.1).

The Update and Restart to update buttons require an idle capture and an
available or staged version. They are hidden during a feed check, download,
or quit. The main process drops a press that arrives after the button's
conditions have changed. All update restarts recheck idle and close capture
admission before teardown.

If a feed check is already running when a workspace first requires a known
version, a successful check applies the new policy. A failed check leaves
capture blocked and can be retried immediately in Settings. Otherwise the
app retries on schedule. If the five-minute stage wait expires, Squirrel
still owns the handoff. A late success can install on ordinary quit without
the app having shown the update as Ready.

| Windows event                                            | No required update                                      | Required update                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Poll applies the workspace's config and recording access | Set the flag if the workspace requires an update       | Clear the flag if the minimum is met or recording access no longer applies       |
| Member starts capture                                    | Preflight checks the fresh config before create         | Block Start                                                                      |
| Member opens the Store listing                           | —                                                       | Offer the button in the update banner if the package supplies a valid product ID |
| Store replaces the package                               | Recheck the installed version on launch                 | Recheck the installed version on launch                                          |

The Companion repository's `docs/tla/companion/README.md` details the
supporting capture, helper, journal, hold, and updater states and lists the
remaining signed-device and Store acceptance checks.

## 13. What Tamloot taught

Tamloot has run Recall's SDK in production in two desktop apps. These
lessons are taken, each because the cause is in the SDK or the system, not
in Tamloot's design:

- Google Meet detection on macOS 27 needs Full Disk Access, or recordings
  split (§4.4).
- "Meeting closed" from the SDK is not proof the meeting is over, so it
  must not clear a hold (§5.2).
- Stopped, uploaded and saved are separate states (§4.3).
- An unsigned build cannot test permissions (§11).
- Recall's webhook is a signal to go and ask, not the data
  (recording.md §14.2).
- After a stop the SDK detects the same call again (§5.2).
- Participants sent from the app while the call runs never arrived in
  Tamloot's production. The list Recall keeps was there for every
  recording, which is why the server reads it afterwards (§7.2).

A second pass on 2026-12-05 went over the Mac app's features, looking for
what this spec had missed. Taken from it:

- An update that waits for the meeting to end, and a button that shows only
  when a version is waiting (§11.1). Tamloot's manual check shows nothing
  when there is no update; here it says "Up to date".
- The offer to move the app to Applications, a staging build, and a start
  test of the signed build before release (§11).
- A way to quit, and the question before quitting during a meeting (§3.2,
  §12.3).
- A way back to the notes from the other screens (§3.2).
- Right-to-left text (§3.2).

Looked at and left out of the first release:

- **Pause and resume.** Tamloot has it, with "pause status unknown" states
  to go with it. It is one more state for every event to answer (§12.3).
- **Choosing a microphone, a level meter, a test recording.** Tamloot has
  none either.
- **A wall over the whole window for an old version.** Here the app stops
  offering to take notes and says why (§11.1). The oldest version allowed
  comes from Retainer's server, not from a feature flag service.
- **A "no access" state for billing.** Retainer has no paid plans to
  enforce. When the server refuses a start, the panel says the reason it
  gives.
- **Keyboard shortcuts, an address scheme of its own, a people browser,
  tags, copying all notes, release notes, a language picker.**
- **A queue of events about each recording's health, sent to the server.**
  Here the server is the record (§4.3).

And from Tamloot's design, these are not taken:

- A second process for the SDK and a protocol to talk to it (§4.1).
- The app's own model of sessions and failures, kept on the device and
  reconciled against the server. Here the server answers (§4.3).
- A realtime channel to the app. Here the app asks.

## 14. Delivery and tests

Two things come first, each its own work with its own spec: the AI notes
(§9.6, in recording.md, issue #308) and the calendar change (§8.2, in
calendars.md, issue #309). The app assumes both.

Then two pull requests and one release:

1. **Server**, in the open repository: §9.1 to §9.4, with unit and
   integration tests, a fake Recall for the hand-over (signed deliveries,
   repeated and out-of-order ones, the copy, the metadata), and a concurrent
   test for the guarded move out of `open`.
2. **The app**, in its private repository, for both systems at once. Its
   recording logic is plain TypeScript tested against a fake SDK and a fake
   server. Detection is tested by hand on real calls.

Windows and macOS ship together. If detection on Windows fails its checks,
macOS ships first and Windows follows.

### 14.1 Acceptance of the first release

On macOS 27 (Apple silicon) and Windows 11, each with Zoom, Google Meet and
Teams:

1. Joining a call shows the notice at the top of the screen within 10
   seconds, and notes start when its countdown ends.
2. Leaving the call ends it, and the event appears in the workspace with
   its transcript, on the timeline of the people in the calendar entry.
3. Skip starts nothing, and Discard keeps nothing. In both cases the same
   call does not start again.
4. Take notes captures both sides of a call in an app the SDK does not
   know, and a conversation in the room.
5. The member picks the meeting and the people on a manual recording, and
   the event has them.
6. The names Recall saw are on the recording, each once, and the member's
   own speaker is named.
7. Quitting the app in the middle of a call loses no more than the SDK had
   not yet sent, and the recording still becomes an event.
8. The schedule matches the web app's Agenda for the same member.
9. The state machine audit has run on the server and on the app, and no
   finding is open (§14.3).
10. With "Take notes automatically" off, no notice shows and nothing starts
    by itself.
11. What the member typed during the meeting is in the event, above the
    transcript.
12. A meeting's page shows its details, the AI notes, the member's notes
    and the transcript.
13. On macOS a new version shows the Update button. Pressing it, or
    quitting, installs the version. One that becomes ready during a meeting
    waits for the meeting to end. The permissions the member granted still
    hold after the update.
14. On Windows the app installs from the Microsoft Store, and a new version
    published there reaches a computer where the app is left running,
    within a day.
15. A call that is not on the calendar gets the notice, is recorded, and
    becomes an event with the call's own title and the people the member
    picked.
16. A first meeting with someone the workspace does not know shows in the
    schedule with its title, and its recording has the invited guests.

### 14.2 What is known, and what to test first

Recall's documentation leaves questions open. Tamloot runs the same SDK and
API in production, and its code and runbooks, read on 2026-12-05, answer
some of them. They are read as evidence about Recall, not as a design.

**Known:**

- **Audio only works.** Tamloot creates every upload with video off and MP3
  on, with the System audio permission, and gives the MP3 to ElevenLabs'
  `scribe_v3` as it is.
- **A detected window** is sure to carry only an ID. Its title, address and
  platform can be missing and arrive later, with `meeting-updated`. The
  address can stay empty (Google Meet in Safari). Zoom and Teams give the
  same platform for their app and for a browser.
- **After a stop** the SDK reports the call closed, then detects it again
  under a new window ID.
- **Starting a second recording** stops the one under way.
- **The audio is sent while recording**, and nothing is kept on the
  computer. After two minutes offline the SDK stops recording.
- **A start or a stop call** returning means only that the SDK took the
  command. Whether the upload finished comes from Recall's webhooks.
- **Webhooks** carry `svix-id`, `svix-timestamp` and `svix-signature`, with
  one `v1,` signature, over the ID, the timestamp and the body. Svix waits
  15 seconds for an answer and tries again for 24 hours.
- **"Complete" can come without audio** (§9.2).
- **The participants file** is a list of `{ id, name, is_host }`, with the
  flaws §7.3 cleans.
- **Deleting** is `DELETE /recording/{id}/`; "not found" means already
  gone.

**To test in a spike, before the build.** On the computer, with Electron and
the current SDK, on macOS 27 (Apple silicon) and Windows 11:

1. **Packaging and permissions.** A signed and notarized Electron build on
   macOS that starts the SDK and is granted its permissions. And
   the permission panel (§4.4): that dragging the app into the
   Accessibility and Full Disk Access lists grants them, on macOS 27.3 too,
   where Recall says Accessibility is granted in a different place. And
   the notice (§5.2): that the app's own window shows above a call that
   fills the screen, on both systems.
2. **Windows detection.** Tamloot ships a Windows build through the Store,
   so the SDK runs there, but nothing records how well it detects.
   Detection of the Zoom app, the Teams app, and Meet in Chrome and Edge,
   with the SDK version this app uses.
3. **What a window carries, and when**: how long the title and the address
   take to arrive for each call app, and what a call with no address gives
   the hold of §5.2 to go by.
4. **Take notes by hand** (§6.1): that it captures the microphone as well
   as the computer's sound on both systems, with which permissions on macOS, and
   from which macOS version (Recall says 14.2; Tamloot's notes say the
   system service it uses came in 14.4).
5. **A second call** while one is recording: what the SDK reports. And a
   call that starts while the last recording is still being sent: whether
   it can be recorded at once.
6. **The network drops** for 30 seconds, then for 3 minutes: what is lost,
   what the SDK reports, what Recall ends up with, and whether the call is
   detected again when the network returns.
7. **The app is force-quit** in the middle of a call: what Recall ends up
   with, and whether it ever reports the upload complete or failed.

At Recall, with a test key:

8. **An upload that is created and never started**: its state, whether it
   can be deleted, and how long its token works.
9. **Deleting during a recording** (Discard) and just after a stop,
   while Recall is still processing.
10. **The upload's settings**: that a one-day limit on the copy is accepted
    for a desktop upload, that `metadata` comes back in the webhooks, and
    that the recording's ID is known when the upload is created.
11. **The webhooks in order**: which arrive for one recording, and how long
    after "complete" the audio can be downloaded.
12. **The speaker timeline and participant events files**: what they hold,
    whether their times line up with the audio, and whether the person at
    this computer is marked in a recording made by hand. Tamloot never
    downloaded them.
13. **The participants file with no realtime endpoint asked for.** Tamloot
    always asked for one.
14. **The meeting's title** from Recall, and for how long a download
    address works.
15. **An update on macOS**: that it replaces the SDK's programs correctly,
    that macOS keeps the permissions, and that one becoming ready during a
    recording does not disturb it. Tamloot never tested the last on a
    signed build.
16. **The Microsoft Store package**: that the notice window and opening at
    login work inside it, and when an update reaches an app that is left
    running, including during a recording. That the SDK works inside a
    Store package is known from Tamloot (§11.1).

On Retainer's side, with the server pull request: that the join measures
Recall's MP3.

### 14.3 The state machine audit

The repository's state machine audit
(`.agents/skills/state-machine-audit`) is run twice.

**With the server pull request.** The recording with the Recall intake is
modelled in TLA+ under `docs/tla/recordings/`, from the table in §12.2,
with the mutants the audit asks for. A trace TLC finds changes the design
before the code is written.

**Before the release. Required.** The whole audit is run from the code, on
the server and on the app:

- It looks for every state the code keeps, and above all the ones this spec
  does not list: flags, timestamps and values held in memory. A state the
  code keeps that §12 does not list is a finding. It is removed, or added
  to §12 with every cell of its row filled.
- It checks each transition in the code against the tables in §12.
- It models the capture and the hold in TLA+, with the things that can
  happen in any order: the SDK's reports, the member, the server's answers,
  a crash.
- Every trace is triaged. Each real bug is fixed and gets a test that
  forces the race, as the audit describes.

The release does not ship with a finding open.

## 15. Open questions

The four questions this section held were decided on 2026-12-05 (§2). What
is left:

1. **Is an item with nobody else on it a meeting?** §8.2 reads the decision
   as no: focus time and a dentist stay busy time. For the product owner to
   confirm.
2. **A line in the call's chat saying notes are being taken**, which Recall
   can post. Not in the first release.
3. **Whether the app is offered to self-hosted servers** (§10).

For the build: the spike in §14.2.

Sources for the words and the notice, read on 2026-12-05: Granola's help
pages on [notifications](https://docs.granola.ai/help-center/taking-notes/notifications)
and [transcription](https://docs.granola.ai/help-center/taking-notes/transcription),
and Circleback's release notes on
[starting automatically](https://circleback.ai/releases/automatically-start-and-end-recordings-on-desktop)
and [its notifications](https://circleback.ai/releases/recording-notifications-on-desktop).

Sources for updates and the Microsoft Store, read on 2026-12-05:
Electron's pages on
[updating](https://www.electronjs.org/docs/latest/tutorial/updates) and
[the updater](https://www.electronjs.org/docs/latest/api/auto-updater), and
Microsoft's on
[signing a package](https://learn.microsoft.com/en-us/windows/msix/package/signing-package-overview),
[Store package requirements](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements),
[updates from an app's code](https://learn.microsoft.com/en-us/windows/msix/store-developer-package-update)
and [account fees](https://learn.microsoft.com/en-us/windows/apps/publish/partner-center/account-types-locations-and-fees).

Sources: Recall.ai's Desktop SDK documentation, read on 2026-12-05:
[overview](https://docs.recall.ai/docs/desktop-sdk),
[supported platforms](https://docs.recall.ai/docs/dsdk-supported-platforms),
[methods](https://docs.recall.ai/docs/desktop-recording-sdk-methods),
[events](https://docs.recall.ai/docs/desktop-recording-sdk-event-types),
[webhooks](https://docs.recall.ai/docs/desktop-recording-sdk-webhooks),
[macOS permissions](https://docs.recall.ai/docs/macos-permissions),
[audio only](https://docs.recall.ai/docs/audio-only),
[meetings in person](https://docs.recall.ai/docs/adhoc-meetings-in-person-meetings),
[FAQ](https://docs.recall.ai/docs/desktop-recording-sdk-faq),
[changelog](https://docs.recall.ai/docs/dsdk-changelog) and the
[create upload](https://docs.recall.ai/reference/sdk_upload_create) and
[retrieve recording](https://docs.recall.ai/reference/recording_retrieve)
references.
