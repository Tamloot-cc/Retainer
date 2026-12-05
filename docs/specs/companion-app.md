# Companion app: spec

Status: **proposed**, 2026-12-05. Nothing here is built. Section 2 lists what
the product owner decided and what this spec proposes; section 15 lists what
is still theirs to decide.

The companion is a small desktop app for macOS and Windows. It records the
member's meetings into Retainer and shows their meeting schedule. It builds
on [recording.md](recording.md), which already describes the server side of
a desktop recording (its §14, the hand-over from Recall) and how private
clients sign in (its §10.2). Neither is built yet.

If accepted, these documents change:

- `recording.md`:
  - §2: the desktop app is no longer deferred, and it is built with
    Electron.
  - §9: one new route, to change a recording's details (here §9.3).
  - §10.2: what a recorder token can read grows from "entries around now"
    to the member's own schedule (here §9.1).
  - §10.3: the notice for a recorder that starts by itself (here §5.2).
  - §14: audio only, a time limit on Recall's copy, and the metadata read
    from Recall (here §7 and §9.2).
- `calendars.md` §6: the calendar query can return an entry's join link and
  participants (here §9.4). Its §5.3 changes only if the owner decides so
  (here §8.2).
- `ARCHITECTURE.md` 6.1 and `docs/rest-api.md`: the new route.

## 1. The idea on one page

The app sits in the menu bar on macOS and in the tray on Windows. It does
two things.

1. **It records.** When the member joins a call, the app notices, starts
   recording and says so. When the call ends, the recording is processed by
   Retainer and becomes an event in the workspace, with its transcript, like
   every recording. The member can also start a recording by hand, for a
   meeting in a room or a call the app did not notice.
2. **It shows the schedule.** The member's meetings for today and the days
   after, the same ones the web app's Calendar page shows as My calendar,
   each with a button to join.

```
 call app ──▶ Recall's SDK ──audio──▶ Recall ──hand-over──▶ Retainer
 (Zoom, Meet,  (inside the                                  │
  Teams…)       companion)                          event + transcript
                    │                                       │
                    └──── start, details, status ───────────┘
                          (Retainer's public API)
```

Everything else stays in the web app: the transcript, the player, speaker
names, settings, connecting a calendar. The companion links there.

## 2. Decided and proposed

Decided with the product owner on 2026-12-05:

- **Electron, with Recall.ai's Desktop SDK**, on macOS and Windows.
- **Recording starts by itself** when a meeting is detected.
- **Everything Recall knows about the meeting is kept**: attendees and the
  rest (§7).
- **A recording can be started by hand**, and it captures the whole
  computer's sound, not only the microphone. The member can pick which
  meeting it is and who was in it (§6).
- **The schedule is what the web app shows.** The app has no calendar
  connection of its own.
- **The rule that only part of a calendar is kept is looked at again**
  (§8.2). It is a decision about the calendar, not about this app.
- **No Outlook for now.**
- **Lean.** The first release does the two things in §1 and little else.
- **Hosted or self-hosted: whichever is simpler.** This spec proposes hosted
  only (§10).
- **The aim is to replace Tamloot's recording tools over time.** Tamloot's
  apps are not the model for this one: they are read for what went wrong and
  what was measured (§13), and nothing is carried over without a reason.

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
- Few things in the design have states. Each has one owner, and what every
  event does in every state is written down (§12). The state machine audit
  runs before the release (§14.3).

Not in the first release: text during the meeting, pause and resume, video,
Outlook, self-hosted servers, switching workspace without signing in again,
editing the calendar, notes or summaries in the app, a chat with the agent,
and anything about a colleague who is recording the same meeting (§5.4).

## 3. What the member sees

**The tray icon** shows three states: idle, recording, and needs attention
(not signed in, a permission missing, a recording failed, an update
required).

**The window** opens from the icon. It is one narrow panel:

- **Now.** The recording under way: its title, how long it has run, Stop,
  and Don't record (§5.2). With no recording: **Record now** (§6). A
  detected call that is not being recorded shows here with **Record**.
- **Schedule.** Today, then the next six days, as the web app's Agenda
  lists them (§8).
- **Recordings.** The member's recent recordings with the status words the
  web app uses: Recording, Uploading, Writing out the text, Done, Failed.
  Done opens the event in the web app. Failed offers what the web app
  offers: Try again, Add without text, Discard.
- **Settings.** Record meetings automatically (on), open at login (on), the
  workspace and Sign out, permissions (macOS), and the version.

Copy is written for a non-technical person, as in the web app.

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
- The Recordings list is `GET /recordings`, asked again every 15 seconds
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

Record now (§6) needs no Accessibility (since SDK 2.0.23), so a member who
refuses it can still record by hand.

Windows needs no permission.

## 5. Recording a detected meeting

### 5.1 The flow

1. The SDK reports a meeting (`meeting-detected`, then `meeting-updated`
   when its title or address becomes known).
2. The app checks that it may record: signed in, Recording on in the
   workspace and the `recall` intake listed by `GET /recordings/config`,
   the app's version not older than the server allows, automatic recording
   on, and no "Don't record" standing for this meeting (§5.2).
3. It finds the calendar entry (§5.3) and asks
   `GET /recordings/active` whether the member is already recording the
   meeting (§5.4).
4. It calls `POST /v1/recordings` with `intake: "recall"`, its own ID for
   the capture, `source: "desktop"`, the title, the meeting's address and
   platform, and the entry. Retainer creates the upload at Recall and
   returns its token (recording.md §14.1).
5. It calls the SDK's `startRecording` with the window and the token, and
   shows the notice (§5.2).
6. The meeting ends, or the member presses Stop. The SDK finishes sending
   the audio. From here Recall tells Retainer, and the hand-over, the
   transcript and the event follow as in recording.md.

The upload is created only at step 4, when recording is about to start.
Recall keeps an upload that was created and never used as a placeholder that
cannot be deleted while it is "processing", so none is made ahead of time.
If step 5 fails, the app discards the recording (`DELETE /recordings/:id`).

### 5.2 Starting by itself, and the notice

recording.md §10.3 has the recorder say, before the first recording, that
the text will be visible to the workspace. Here nobody presses Record, so:

- **Onboarding says it once**, before automatic recording is on: "Meetings
  you join are recorded. Their text will be visible to everyone in
  <workspace>." The member continues or turns automatic recording off.
- **Each start shows a system notification**: "Recording: <title>", with
  **Stop** and **Don't record**. The tray icon changes for as long as it
  records.
- **Don't record** stops the capture, discards the recording, and holds for
  that meeting: the app does not start again when the same call reappears.
  The choice is kept for 15 minutes after the SDK says the meeting closed,
  because a call window that is briefly hidden can be reported as closed.
- **Stop** ends the capture and keeps what was recorded. It holds for the
  meeting like Don't record: after a stop the SDK reports the call closed
  and then detects it again as a new window, and the app must not start a
  second recording of it.
- **The hold is kept by the call's address**, or by its app while it has
  none: a window's ID changes each time the SDK detects the call again
  (§12.4).
- **After the meeting**, Discard stays available in the Recordings list
  until the event is logged, as in the web app. After that the member
  deletes the event.

Telling the other people in the call that it is recorded is the member's
part. Recall can post a message in the call's chat when recording starts; it
is not used in the first release (§15, question 2).

### 5.3 Which meeting it is

The app matches the detected call to one of the member's calendar entries:

1. an entry whose join link is the call's address, compared without query
   strings and fragments;
2. else, the single entry of the member's that is on now (started, or
   starting within 10 minutes, and not over), which is the web recorder's
   rule;
3. else none. The recording has the call's own title and no entry.

With an entry, the title, participants and `about` come from it, as
recording.md §7.1 already says. The app matches when it starts the
recording, and once more when the call's address arrives if the member has
not chosen a meeting by then. After that only the member changes it, in the
Now panel while recording and afterwards (§6.2).

### 5.4 Already being recorded

When the member is already recording the meeting, in the web app or on
another computer, the app does not start, and says "Already recording on
<where>". recording.md §5.4 asks this of every client that starts by itself.

A colleague recording the same meeting is out of scope (decided 2026-12-05).
The app does not look for it and records as usual, so two members on one
call give the workspace two events, as recording.md §5.4 describes.

### 5.5 One recording at a time, and a lost connection

- **One at a time.** The SDK records one source, and starting a second
  stops the first. So while a recording runs the app starts no other: a
  second detected call gets a notification, "Another call started. Stop the
  current recording to record it", and Record now is not offered. A call
  that starts while the last recording is still ending waits for the SDK to
  report the end.
- **Sleep ends a recording**, detected or by hand.
- **A lost connection ends the recording.** The SDK sends the audio to
  Recall while it records and keeps nothing on the computer. After two
  minutes without a network it stops by itself, and it cannot record
  offline. What was sent becomes the recording. The app says "The
  connection was lost and the recording ended". If the call is still on
  when the network returns and the SDK detects it again, the app records
  again, and the meeting becomes two events.
- **A crash or a forced quit** loses what the SDK had not sent yet. The
  server's periodic check finds the recording (recording.md §14.2).

## 6. Recording by hand

### 6.1 Record now

**Record now** records the computer's whole sound and the microphone
together, through the SDK's desktop audio recording. It is for a meeting in
a room, a call in an app the SDK does not know, or a call the member chose
not to record automatically.

- It starts and stops only by hand. The SDK cannot tell when such a meeting
  ends.
- So it cannot run forever unnoticed: the tray icon shows it, the app asks
  "Still recording?" after 90 minutes and each hour after, and it stops at
  the longest recording the server allows or when the computer goes to
  sleep.
- The flow is §5.1 from step 4, with no meeting address.

### 6.2 Choosing the meeting and the people

For any recording, detected or by hand, the Now panel and the recording's
row offer:

- **Which meeting is this?** The member's entries for today, the ones on now
  first, and "None".
- **Who was in it?** A search of the workspace's people, to add or remove
  participants.

Both save with the new details route (§9.3) and work until the recording
becomes an event. After that the event is edited in the web app, like any
event. Choosing an entry fills the title and the participants from it,
unless the member already set them.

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

## 8. The schedule

### 8.1 What the app shows

The app shows what the web app's Calendar page shows as My calendar, as an
agenda: today, then the next six days.

- **A meeting** shows its time, title and people, a **Join** button when it
  has a join link, and "Recorded" once it has a recording, which opens the
  event.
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

### 8.2 The rule that keeps only part of a calendar

Today a meeting becomes a calendar entry only when one of its guests is
already a record in the workspace (calendars.md §5.3). Every other item is
kept as busy time: its hours, with no title, guests or link.

For this app that rule bites twice. A first call with someone new shows as
"Busy" in the schedule. And when the app records that call, it finds no
entry, so the recording gets no participants from the calendar, although
the invitation named them.

The app shows whatever the web app shows, so this is settled in
calendars.md, in one of three ways:

| Option                                  | The schedule shows                                                               | Cost                                                                                           |
| --------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| A. Keep the rule                        | Meetings with known people; the rest Busy                                        | First meetings stay untitled and unlinked                                                      |
| B. Any meeting with a guest is an entry | Every meeting with someone else; the rest Busy                                   | A private meeting with a guest is seen by the workspace, unless it is marked private in Google |
| C. The owner alone sees the rest        | As today for teammates; the owner sees a title and a link on their own busy time | Retainer stores details of personal items, behind a rule only the owner passes                 |

**Recommended: B.** The rule's aim is to keep personal items out of shared
memory, and "no known guest" was its test for personal. "No other guest" is
a closer test: a dentist appointment or a block of focus time has no guest,
and a first call with a lead has one. Under B the guests of such a meeting
are kept on the entry as addresses that match no record yet, the way an
event keeps an unmatched participant, so a recording of it knows who was
invited. Items marked private in Google stay busy time, as today, and so
does every calendar the member set to "Block booking times only".

C can be added later for the items B leaves as Busy. It is not needed for
recording.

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

- the recording routes;
- the calendar query, for the caller's own calendar only, with details
  (§9.4);
- a search of people by name or email, returning the name, the email and
  the ID, for §6.2;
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

`PATCH /v1/recordings/:id` changes the title, the participants, `about` and
the calendar entry, for the owner and for admins, until the recording is
`done`. Today these can change only when a client seals, and a desktop
recording is sealed by Recall, not by the app. The web recorder gets the
same route.

### 9.4 The calendar query

`POST /v1/calendar/query` gains `details: true`. Each entry then also
carries its join link, its location, its participants (name, address,
record, response) and the ID of the event that recorded it, if any. The
caller must be able to read the entry, as for every entry detail. The web
app's Agenda can use the same answer.

### 9.5 The hosted service

In `retainer-cloud`: Recall's key and webhook secret, the route from the
function that holds the keys to Recall (recording.md §17, question 3), and
the app's client IDs. Retainer needs a Recall workspace of its own: Recall
sends a workspace's deliveries to the addresses set in its dashboard, and
no API manages them, so a workspace shared with Tamloot would mix the two
products' deliveries.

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
- **Windows**: a signed installer, so SmartScreen does not block it.
- **Updates**: the app checks a private feed and installs an update at the
  next start. It never restarts during a recording. When the server says
  the app is too old (`GET /recordings/config`), the app stops offering to
  record and says "Update to keep recording".
- **Errors** are reported with an allow-list: no meeting titles, addresses
  or names leave the machine in an error report.
- **Download**: a link in the web app, beside the Record button, and in
  Settings → Recording.

## 12. States and events

Most recording bugs live between two writers that move one thing through
its life, or in a state nobody decided about. So the design keeps few things
that have a life of their own, gives each one owner, and writes down what
every event does in every state. Four things have states. Everything else
is worked out when it is needed.

In the tables, "—" means the event cannot reach that state, and "Nothing"
means it can and the design chooses to do nothing.

### 12.1 What has no state of its own

| Thing                                    | Where it comes from instead                                            |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| A recording's status, in the app         | Asked from the server (§4.3)                                           |
| How much audio has reached Recall        | Not tracked: "Uploading" until the server says `sealed`                |
| Permissions                              | Read from the SDK's status events when they are needed (§4.4)          |
| Which meeting a call is                  | Worked out when recording starts (§5.3) and saved on the recording     |
| The schedule                             | Asked from the server (§8)                                             |
| Whether the app may record               | Checked at each start (§5.1), never remembered                         |
| Whether an update is required            | Read from `GET /recordings/config`                                     |
| Changes waiting to be sent to the server | None. A change that cannot be saved says so, and the member tries again |

So the app's file holds only two lists:

- **The captures it started.** For each: the app's own ID, the recording's
  ID, that the SDK reported it started, that the SDK finished with it, and
  that a discard is owed. Each is written once and never taken back.
- **The calls on hold** (§12.4), each with when it was stopped and when the
  SDK last said it closed.

A discard is the one change that waits to be sent, because losing it would
share a meeting the member refused.

### 12.2 The recording, on the server

Owner: the server. It is the machine of recording.md §4.1, which moves by
guarded updates. The Recall intake adds writers to it: the app, Recall's
deliveries, the periodic check and the copy job. The table covers what they
add. Try again, Add without text and transcription are as recording.md has
them.

| Event                       | `open`          | `sealed`                | `joined`        | `failed`        | `done`  | `discarded`           |
| --------------------------- | --------------- | ----------------------- | --------------- | --------------- | ------- | --------------------- |
| Recall says complete        | → `sealed`      | Nothing                 | Nothing         | Nothing         | Nothing | Recall's copy deleted |
| Recall says failed          | → `failed`      | Nothing                 | Nothing         | Nothing         | Nothing | Nothing               |
| 24 hours, nothing at Recall | → `discarded`   | —                       | —               | —               | —       | —                     |
| The copy works              | —               | → `joined`              | —               | —               | —       | The copy is erased    |
| The copy finds no audio     | —               | → `failed`              | —               | —               | —       | Nothing               |
| The copy fails              | —               | Again, then → `failed`  | —               | —               | —       | Nothing               |
| Details changed (§9.3)      | Saved           | Saved                   | Saved           | Saved           | Refused | Refused               |
| Discard                     | → `discarded`   | → `discarded`           | → `discarded`   | → `discarded`   | Refused | Nothing               |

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
app has one capture, in one of four states:

- **idle**;
- **starting**: the app has asked the server for a recording and the SDK to
  start;
- **recording**: the SDK reported that it started;
- **stopping**: the capture was ended, and the SDK has not yet reported the
  end.

| Event                                 | idle                                   | starting                    | recording                       | stopping                       |
| ------------------------------------- | -------------------------------------- | --------------------------- | ------------------------------- | ------------------------------ |
| A call is detected                    | The checks of §5.1, then → starting    | Notice: another call        | Notice: another call            | Waits for the end, then as idle |
| Its title or address arrives          | A held call is checked again (§12.4)   | Kept for the start call     | Saved; matched once more (§5.3) | Saved                          |
| The SDK says the call closed          | The hold's clock starts (§12.4)        | Nothing                     | Nothing: the SDK ends it        | Nothing                        |
| The SDK says recording started        | Ignored                                | → recording, with the notice | Ignored                        | Ignored                        |
| The SDK says recording ended          | Ignored                                | Discard, → idle             | → idle                          | → idle                         |
| The SDK fails, or its helper exits    | The SDK is started again               | Discard, → idle             | → idle, with a notice           | → idle                         |
| The server refuses or is out of reach | —                                      | → idle, with the reason     | —                               | —                              |
| Stop                                  | Not offered                            | Not offered                 | Hold, → stopping                | Not offered                    |
| Don't record                          | Not offered                            | Noted; discard when settled | Discard owed, hold, → stopping  | Not offered                    |
| Record now, or Record on a call       | → starting                             | Not offered                 | Not offered                     | Not offered                    |
| The network is lost                   | Nothing                                | As "out of reach"           | The SDK ends it after 2 minutes | Nothing                        |
| The server refuses the app's token    | Asks to sign in again                  | → idle, asks to sign in     | Goes on; asks to sign in        | Nothing                        |
| Recording turned off, or app too old  | Found at the next start                | → idle, with the reason     | Goes on to its end              | Nothing                        |
| The computer goes to sleep            | Nothing                                | Discard, → idle             | → stopping                      | Nothing                        |
| Sign out, or Quit                     | At once                                | Asks; then discard          | Asks; then stop, and wait       | Waits                          |

- **A call that is detected and not recorded** (a check failed, the call is
  on hold, or the start was refused) shows in Now with Record.
- **"→ idle" after recording** means the app is done with the capture. The
  server has the recording, and the Recordings list shows it.
- **Don't record writes first.** The discard is saved in the app's file
  before the SDK is told to stop, and it is sent until the server confirms.
- **A refused token does not stop a recording.** The SDK sends the audio
  with the upload's own token, and the server already has the recording.
- **Sign out and Quit** ask "Stop recording?" when a capture is under way,
  then wait up to 30 seconds for the SDK to report the end. A discard that
  is owed is sent before the tokens are erased.
- **When the app starts**, it is idle. The SDK keeps no audio, so a capture
  in the file that never finished is over: one that never began recording
  is discarded, the rest are marked finished, and every discard owed is
  sent. A capture with no recording ID repeats its start call first, which
  returns the same recording for the same ID.
- **The SDK failing three times in a row** turns the tray icon to "needs
  attention".

What must always hold:

- At most one capture is not idle.
- A call the member stopped or refused is not recorded again while it is on
  hold.
- A Don't record is never lost, even if the app crashes as it is pressed.
- No recording stays `open` because the app forgot it. The server's
  24-hour rule is the net under this one.

### 12.4 A call on hold

Owner: the app. One per call, by the call's address, or by its app while
the address is not known. Two states.

| Event                                        | Not held            | Held                                           |
| -------------------------------------------- | ------------------- | ---------------------------------------------- |
| Stop or Don't record on its recording        | → held              | Nothing                                        |
| The call is detected again                   | Recorded, as §5.1   | Not recorded; shown in Now with Record         |
| A call in the same app, with no address yet  | —                   | Taken as the held call until its address differs |
| The member presses Record on it              | —                   | → not held, and recording starts               |
| The SDK says it closed                       | Nothing             | A 15-minute clock starts                       |
| It is detected again before the clock ends   | —                   | The clock is cleared                           |
| The clock ends                               | —                   | → not held                                     |
| The app restarts                             | Nothing             | Nothing: holds are in the app's file           |
| Sign out                                     | Nothing             | → not held                                     |

### 12.5 Sign-in

Owner: the app. Three states: signed out, signed in, and must sign in
again (the server refused the token, or the member lost the workspace).
Signing in leads to signed in from either of the others, a refusal leads to
"must sign in again", and Sign out leads to signed out from anywhere. Only
"signed in" lets a recording start. §12.3 says what each change does to a
capture under way.

## 13. What Tamloot taught

Tamloot has run Recall's SDK in production in two desktop apps. These
lessons are taken, each because the cause is in the SDK or the system, not
in Tamloot's design:

- Google Meet detection on macOS 27 needs Full Disk Access, or recordings
  split (§4.4).
- "Meeting closed" from the SDK is not proof the meeting is over, so it
  must not clear a Don't record choice (§5.2).
- Stopped, uploaded and saved are separate states (§4.3).
- An unsigned build cannot test permissions (§11).
- Recall's webhook is a signal to go and ask, not the data
  (recording.md §14.2).
- After a stop the SDK detects the same call again (§5.2).
- Participants sent from the app while the call runs never arrived in
  Tamloot's production. The list Recall keeps was there for every
  recording, which is why the server reads it afterwards (§7.2).

These are not taken:

- A second process for the SDK and a protocol to talk to it (§4.1).
- The app's own model of sessions and failures, kept on the device and
  reconciled against the server. Here the server answers (§4.3).
- A realtime channel to the app. Here the app asks.

## 14. Delivery and tests

Two pull requests and one release:

1. **Server**, in the open repository: §9.1 to §9.4, with unit and
   integration tests, a fake Recall for the hand-over (signed deliveries,
   repeated and out-of-order ones, the copy, the metadata), and a concurrent
   test for the guarded move out of `open`. The calendar change of §8.2, if
   decided, is its own pull request against calendars.md.
2. **The app**, in its private repository, for both systems at once. Its
   recording logic is plain TypeScript tested against a fake SDK and a fake
   server. Detection is tested by hand on real calls.

Windows and macOS ship together. If detection on Windows fails its checks,
macOS ships first and Windows follows.

### 14.1 Acceptance of the first release

On macOS 27 (Apple silicon) and Windows 11, each with Zoom, Google Meet and
Teams:

1. Joining a call starts a recording within 10 seconds and shows the
   notification.
2. Leaving the call ends it, and the event appears in the workspace with
   its transcript, on the timeline of the people in the calendar entry.
3. Don't record discards it, and the same call does not start again.
4. Record now captures both sides of a call in an app the SDK does not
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

1. **Packaging and permissions.** A signed and notarized Electron build
   that starts the SDK and is granted its permissions, on both systems. And
   the permission panel (§4.4): that dragging the app into the
   Accessibility and Full Disk Access lists grants them, on macOS 27.3 too,
   where Recall says Accessibility is granted in a different place.
2. **Windows, all of it.** Tamloot shipped a Windows build, but nothing
   records how the SDK behaved there. Detection of the Zoom app, the Teams
   app, and Meet in Chrome and Edge.
3. **What a window carries, and when**: how long the title and the address
   take to arrive for each call app, and what a call with no address gives
   the hold of §5.2 to go by.
4. **Record now**: that it captures the microphone as well as the
   computer's sound on both systems, with which permissions on macOS, and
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
9. **Deleting during a recording** (Don't record) and just after a stop,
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

For the product owner:

1. **The calendar rule** (§8.2). Recommended: B.
2. **Does automatic recording cover every call, or only calls on the
   calendar?** The decision is every detected call. That includes a
   personal call on the same computer, and its text is shared with the
   workspace unless the member presses Don't record. An alternative keeps
   the decision as the default and adds a setting, "Only meetings on my
   calendar". And whether the app posts a line in the call's chat saying it
   is recorded, which Recall can do.
3. **The app's name**, and whose Apple and Windows signing identities it
   ships under.

For the build: the spike in §14.2.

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
