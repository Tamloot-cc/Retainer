# Recording and transcription: spec

Status: **built**. The first pull request (§16.3) shipped on 2026-12-02
(#280), and sign-in for private clients (§10.2) and the hand-over from Recall
(§14) on 2026-12-05 (#311). Text during the meeting (§6.4) is not built. §18 lists what the build changed or
added. The live run against ElevenLabs on the hosted service is still to do.
Section 2 lists what the product owner decided and what this spec proposed.
Revised the same day after a comparison
with a second, shorter draft, since removed: the calendar link (§7.1), two
recordings of one meeting (§5.4), the sharing decision (§10.3) and the
acceptance list (§16.1) come from it.

A fresh review against the code followed (2026-12-02). It added the `failed`
status (§4.1), how jobs and webhooks find a recording (§4.2), signed
addresses (§5.6), the actor (§7), the limit on full text (§7) and what each
kind of deletion erases (§11). Tamloot's two specs for leaving Hookdeck
(§15) then replaced several assumptions about ElevenLabs and Recall with
what Tamloot measured in production (§6.2, §14.2).

A second review with two short tests followed the same day. An uploaded
file that stops arriving is never joined (§5.3), every request to the speech
provider is saved before it is sent (§6.2), the player takes its length from
the recording (§12), and the open questions on seeking and on routines are
narrower (§17).

It changed these documents:

- `ARCHITECTURE.md`:
  - 1.3, memory: two new tables, and the event a recording becomes (here §4
    and §7).
  - 2.1, deletion: deleting an event erases its recording's audio (here
    §11).
  - 4.3 and 10, with the rule in `CLAUDE.md`: transcription joins extensions
    and routines as a place a model may be called (here §6.1).
  - 6.1, REST: the new routes (here §9).
  - 8, layers: a `recordings` folder in the core (here §16).
- `docs/files.md`: file storage learns to join parts, to sign addresses that
  last longer, and to serve part of a file (here §5.2 and §5.6).
- `docs/specs/extensions-model-calls.md` §3: a speech route on the model
  proxy, with its own token and usage (here §6.2).
- `FRONTEND.md` (a Recordings list, a player on the event page, here §12)
  and `docs/rest-api.md`.

The write rules and the actor types do not change.

## 1. The idea on one page

A member records a meeting. When it ends, the meeting is an event in the
workspace: on the timeline of the people who took part, with its transcript as
the event's full text, found by search and read by agents like an email body
or a Granola transcript. The audio plays from the event page.

```
 client ──parts──▶ Retainer ──join──▶ one audio object ──▶ speech provider
 (web, desktop,     (upload while                               │
  extension, iOS)    recording)                            transcript
                                                                │
                              event + full text ◀───────────────┘
                              (timeline, search, get_event_content)
```

Retainer does three things: it takes the audio, has it transcribed, and logs
the event. It does not decide what the meeting means. Summaries, tasks and
record updates are written by agents and routines that read the transcript
(§8), as for every other event.

Every client records the same way, through one public API (§9). The web app
has a recorder of its own (the microphone, and uploading an audio file). The
desktop app, the Chrome extension and the iOS app are private and use the
same API.

## 2. Decided and proposed

Decided with the product owner on 2026-12-02:

- **Built into Retainer.** Recording is a core capability, not an extension
  and not a standalone app.
- **The desktop app, the Chrome extension and the iOS app are private.** They
  are not in this repository.
- **The desktop apps capture through Recall.ai's Desktop SDK** (§14), on
  macOS and Windows.
- **People never supply a Recall.ai key.** The key is the operator's.
- **No webhook gateway.** Tamloot is moving off Hookdeck, and Retainer does
  not use it or anything like it: providers post straight to Retainer
  (§14.2).
- **What the desktop app is built with (Electron, Swift) is put aside.** It
  does not change this spec.
- **The macOS app is deferred.** The first release is the server and the web
  recorder. The private clients come after it.
- **Pressing Record shares the finished transcript with the workspace**
  (§10.3). It is the simpler of the two options. Sharing after a review is
  looked at again when active users ask for it.
- **The build may use Tamloot's production ElevenLabs account** (§16.3).

Proposed here:

- A recording becomes an event once, when processing ends, with the
  transcript as its full text (§7).
- Audio is uploaded in parts while recording and joined without transcoding
  (§5).
- Transcription is a worker step outside the core that calls a speech
  provider through the model proxy (§6).
- The event is logged before AI notes are generated. The notes worker can add a summary when the workspace has mapped a notes field (§8).
- Private clients sign in with their own OAuth resource (§10.2).
- Audio arrives in one of two ways, parts or a hand-over from Recall, and is
  treated the same from then on (§5, §14).

Considered and not chosen:

- **A hosted extension.** Extensions are background jobs. They cannot receive
  an upload, and a feature every workspace should have would need an install,
  an approval and a binding plan first.
- **A standalone recorder service.** It would repeat identity, tenancy,
  storage and deletion, and Tamloot already is that product.
- **Tamloot as the engine.** Its data belongs to one user, workspace-wide
  credentials wait on its access model, and a self-hosted Retainer could not
  record.

## 3. What is public and what is private

| Public, in this repository                         | Private                    |
| -------------------------------------------------- | -------------------------- |
| The recording API, the upload, the join            | The desktop apps           |
| Transcription and the event                        | The Chrome extension       |
| The web recorder (microphone, audio file upload)   | The iOS app                |
| The player and the transcript on the event page    | The operator's Recall key  |
| The hand-over from Recall (§14)                    |                            |

Private clients use only the public API. No route exists for them alone. So a
self-hosted Retainer has the whole feature through the web app, and the
private apps add ways to capture: a call on the desktop, a tab in Chrome, a
room on a phone.

## 4. Data model

Four tables in the core, all under row-level security by `workspace_id`:
the three below and `recording_settings` (§18).

**`recordings`**: one row per recording.

| Column                      | Holds                                                        |
| --------------------------- | ------------------------------------------------------------ |
| `id`, `workspace_id`        |                                                              |
| `owner`, `actor`            | The recorder and actor. Customer calls have no person owner.  |
| `client_recording_id`       | The client's own ID; makes starting idempotent               |
| `source`                    | `web`, `upload`, `desktop`, `extension`, `ios`, `call`        |
| `intake`                    | How the audio arrives: `parts` (§5) or `recall` (§14)        |
| `provider_ref`              | Recall's IDs for the upload, when the intake is `recall`     |
| `status`, `error`           | §4.1; `error` says why a recording is `failed`               |
| `lease`                     | Which worker holds it, and until when (§4.2)                 |
| `transcript`                | `pending`, `ready`, `failed`, `off`                          |
| `started_at`, `duration_ms` | From the client                                              |
| `title`, `participants`     | What the client knows; used when logging (§7)                |
| `attendee_names`            | Names with no email or phone; never participants (§7)        |
| `about`, `meeting`          | The records it concerns; the meeting's address and platform  |
| `calendar_entry`            | The calendar entry it is a recording of, if any (§7.1)       |
| `media_type`, `audio_key`   | The joined audio (§5.2)                                      |
| `audio_bytes`               | Its size                                                     |
| `audio_sha256`              | Its hash                                                     |
| `partial`                   | True when the server sealed it without the client (§5.3)     |
| `speakers`                  | Who each speaker label is (§8.2)                             |
| `provider_speaker_names`    | The provider's own guess at names; stored, not used (§8.2)   |
| `turns`, `language`         | The transcript as timed turns, and the detected language     |
| `attempt_id`                | The current request to the speech provider (§6.2)            |
| `event_id`                  | The event it became                                          |

A [voice agent](voice-agents.md#10-the-result) records a call as a
two-channel WAV using the same upload and seal workflow. For Twilio,
the runtime captures the inbound Media Stream for one channel and the
audio it plays to the caller for the other. The conversation supplies the
event identity, and the workspace's recording settings govern whether
audio is saved.

**`recording_parts`**: `(recording_id, index)`, `bytes`, `sha256` and the
object key, one row for every part address issued.

**`transcription_attempts`**: one row for every request sent to the speech
provider: its own ID, the recording, the provider's IDs once they are known,
the seconds of audio and how it ended. The row is written before the request
is sent (§6.2), and it is also the usage record.

The audio is not a `files` row. Files are attached through field values and
capped at 25 MiB, and a workspace's event type may have no files field. The
audio belongs to the recording and has its own quota (§13).

### 4.1 Status

| Status      | Means                                        | Leaves when                                    |
| ----------- | -------------------------------------------- | ---------------------------------------------- |
| `open`      | Parts are arriving                           | It is sealed (§5.1, §5.3) or discarded         |
| `sealed`    | The list of parts is fixed                   | The join job stores one audio object, or fails |
| `joined`    | One audio object; transcription is running   | The event is logged, or a step fails           |
| `failed`    | A step failed for good; `error` says which   | Try again, Add without text, or Discard        |
| `done`      | The event is logged                          | Never                                          |
| `discarded` | Cancelled, or sealed with no audio. No event | Never                                          |

- **`failed`** keeps what the recording has so far. `error` is one of
  `missing_parts`, `join_failed`, `provider_failed` (Recall),
  `transcription_failed`, `cannot_log` or `owner_left` (§7).
- **Try again** returns the recording to the step that failed, `sealed` or
  `joined`.
- **Add without text** logs the event with no transcript. It is offered
  when the audio is stored and only transcription failed.
- **Discard** is allowed in `open`, `sealed`, `joined` and `failed`. It
  erases everything the recording has: every part it was issued an address
  for, sent or not, the joined audio, the turns, and the copies at the
  speech provider and at Recall.

With the `recall` intake there are no parts: `sealed` means Recall reported
the upload complete, and the copy from Recall is the join (§14.1).

Each move is one guarded update (`where status = …`) in a transaction.
Sealing is idempotent: the same list of parts returns the same answer, a
different list is `409 already_sealed`.

### 4.2 Jobs and webhooks

Retainer has no shared job table: each feature queues its own work. A
recording row is its own queue entry. Its status says which job is due, and
the lease on the row keeps two workers off it. Workers find due recordings
through a discovery function for the executor role, as the other features'
workers do.

A provider's webhook arrives with no workspace, and row-level security
hides every recording from it. One narrow `SECURITY DEFINER` function
resolves an ID from the delivery (Recall's upload, or the attempt ID
Retainer gave the speech provider, §6.2) to the recording and its
workspace, and returns nothing else.

## 5. Upload

### 5.1 Parts

A recording's audio is one stream, sent as numbered parts while the meeting
is still going.

1. `POST /v1/recordings` starts it and returns its ID. Starting again with
   the same `client_recording_id` returns the same recording.
2. For each part the client sends its index, size and SHA-256 and gets a
   signed upload address (§5.6). An address cannot overwrite an object.
   Asking again for the same index and hash is a retry; a different hash is
   `409 part_conflict`.
3. `POST /v1/recordings/:id/seal` sends the full list of parts and the
   duration. Retainer checks the list against the parts it issued addresses
   for: index, size and hash. It does not read storage during the request;
   the join job checks the stored bytes (§5.2).

A part is at most 8 MiB. A recording has at most 2,000 parts, 300 MiB and 8
hours; speech at 64 kbit/s is about 29 MB an hour. So a live part must hold
about 15 seconds or more, or 8 hours do not fit in 2,000 parts; the web
recorder makes parts of 20 seconds or 8 MiB, whichever comes first. Uploading a finished
audio file is the same protocol with `source: "upload"`: the client slices
the file into parts. There is no single-file upload, in the web app or
anywhere else.

Bytes count against the recording's limit and the workspace's quota (§13)
when a part's address is issued, and stop counting when the part is erased.
A request past the recording's limit is `413 recording_too_large`. Past the
quota it is `429 storage_quota_exceeded`, also when starting. The client
then seals what it has sent and tells the member.

**The parts are consecutive slices of one audio file.** A live recording is
fragmented MP4 with AAC, which is preferred, or WebM with Opus. An uploaded
file may be in any format the speech provider reads (MP3, M4A, WAV, Ogg and
others), and is sliced byte by byte. A part alone need not play. This is
what makes the join cheap.

One recording is one run of the recorder. Pausing and resuming stays in the
same file. A recorder that starts over in the middle of a meeting, such as
a reloaded tab or a restarted app, begins a new file that cannot be
appended to the old one, so it starts a second recording. Both name the
same meeting (§5.4), and the meeting becomes two events.

### 5.2 Join

Joining is concatenation, with no transcoding and no ffmpeg. `FileStorage`
gains one operation, `join(partKeys, targetKey)`: the S3 adapter streams the
parts into one multipart upload, and the local byte service appends them. It
returns the size and SHA-256 of the whole object. The storage worker runs
it.

The job checks each listed part as it appends it: that it is stored, with
its size and hash. A listed part that has not arrived is waited for, up to
10 minutes, and the client may still send it. After that the recording is
`failed` with `missing_parts`. When the audio is stored, every part the
recording was issued an address for, listed or not, is queued for erasure
through the existing deletion obligations.

### 5.3 A client that never seals

A crashed client, a closed laptop or a dead phone leaves a recording `open`.
After 24 hours with no new part and no seal, the worker seals it. The owner
or an admin can do the same at once with **Finish now** (§12). A seal by
the server names no list: the join job takes the unbroken run of stored
parts from index 0 and marks the recording `partial`. With no stored part
the recording is `discarded`. A client that kept its parts on disk and
returns within the 24 hours uploads the rest and seals normally.

This recovery is for live capture only. A live recording is written so that
it can be cut anywhere: what arrived plays up to the cut. An uploaded file
is not. An M4A commonly keeps the index that makes it playable at its end,
and the start of one does not open at all (tested: the first 60,000 bytes of
an 88,785-byte M4A fail with "moov atom not found"). So the server never
seals a recording whose source is `upload`, and Finish now is not offered
for it. The client sends the missing parts when the member returns (§12), or
the member discards it. After 24 hours with no new part it is `discarded`.

### 5.4 Two recordings of one meeting

The desktop app and the Chrome extension can both notice the same call, and
two colleagues on one call can both press Record. Two recordings are the
same meeting when they name the same calendar entry or the same meeting
address.

Starting a recording never fails for this reason. The answer to
`POST /v1/recordings` lists the workspace's other `open` recordings of the
same meeting started in the last 8 hours, each with its owner and source. A
client must show it: "Dana is already recording this meeting", or "Already
recording on your Mac". A client that offers to record by itself when it
detects a call does not offer when the list holds the member's own
recording.

If both run to the end, the workspace gets two events. Retainer does not
merge them: events are never merged, and the member deletes the one they do
not want.

### 5.5 Protocols considered

- **tus, and the IETF resumable upload draft that grew from it.** An open
  standard for resuming an upload, with client libraries. The server must
  receive the bytes itself. The hosted API runs as functions with small
  request limits, so audio should go straight to storage.
- **S3 multipart upload.** Signed parts sent straight to S3 and joined by
  S3. Tamloot's iOS app records this way today, in 8 MiB parts. Tamloot built
  the segment protocol to replace it, so that committed audio survives
  pauses, interruptions and the app being killed
  (`docs/superpowers/plans/2026-09-15-ios-segment-upload-resilience-v2.md`
  in its repository). Every part but the last must be at least 5 MiB, about
  10 minutes of speech, so little reaches the server while the meeting is
  going. Local storage has no such thing.
- **HLS or DASH segments.** Each segment is a small playable file. Joining
  them needs remuxing, where slices of one file join by concatenation.
- **WebRTC, WHIP, or audio over a WebSocket.** A live stream to a media
  server, which must hold a connection for the whole meeting. Only text
  during the meeting needs it, and that is not in this spec. Tamloot's
  Chrome extension touches WebRTC only to capture: it records the audio
  Google Meet receives and the member's own microphone, then uploads over
  HTTPS like any client.

The parts protocol is the shape of S3 multipart without its size floor: the
client asks for a signed address per part, sends the part straight to
storage with its hash, and seals with the list. It follows Tamloot's segment
protocol, which is built for its iOS app (behind a switch that is still
off) and planned for its web recorder.

Text during the meeting, planned for later, is a second channel beside the
upload, from the client to the speech provider (§6.4). The upload stays the
record.

### 5.6 Signed addresses

File storage signs an upload address for 5 minutes and a download address
for 60 seconds, and refuses anything longer. Recording needs three kinds
that last an hour:

- **A part's upload address.** A phone may send a part in the background
  long after it asked for the address.
- **The playback address.** A person listens for a while and jumps around.
- **The address the speech provider reads from** (§6.2).

Playback also needs the local byte service to answer requests for part of a
file, which it does not do today, and to allow a request longer than its 30
seconds. These are changes to file storage, for recordings only. Files keep
their limits.

The speech provider has to reach the address. A self-hosted server on a
private network has no such address, so `RETAINER_SPEECH_SEND=bytes` (§13)
makes the transcribe job send the audio itself.

## 6. Transcription

### 6.1 The rule

Today: Retainer's core never calls a model; extensions and routines may.
Proposed wording:

> Retainer's core (writes, conflict resolution, search, consolidation) stays
> deterministic and calls no model. Extensions, routines and the transcription
> of recordings may call one, through the model proxy.

Transcription turns audio into text. It makes no judgment about what was
said, writes through the same event path as any source, and the core folders
never import the speech client or its job. A Retainer without a speech key still records, stores and
plays audio, and logs the event without a transcript.

### 6.2 The speech route

The model proxy gets a speech route with three calls: start a job from an
audio address, fetch its result, and delete the provider's copy. The key is
`RETAINER_SPEECH_API_KEY`. On the hosted service only the `model` function
holds it, as with the model key.

The proxy admits only a token minted for an extension or routine run today.
The transcribe job mints a speech token for one recording in the same way,
good for the speech route and nothing else.

- **Provider.** ElevenLabs Scribe, which Tamloot uses today: the batch
  model `scribe_v3`, with speaker labels on and the language detected from
  the audio. The three calls are the whole interface, so another provider is
  one more implementation. `infer_speaker_names` is on, and its result is
  only stored (§8.2).
- **The audio does not pass through Retainer again.** The provider reads it
  from a signed address (§5.6), sent as `source_url`; the older
  `cloud_storage_url` is deprecated. ElevenLabs takes MP4, AAC and
  WebM audio, up to 15 hours.
- **Job.** Every request to the provider is an attempt. The `transcribe`
  job writes the attempt's row (§4) before it sends anything. It then starts
  the provider job in its asynchronous mode, with the attempt's ID as
  `webhook_metadata`, which the provider returns in its delivery, and saves
  the provider's IDs from the answer. When `RETAINER_SPEECH_WEBHOOK_ID` is
  set, the request names that webhook; without it ElevenLabs delivers to
  every webhook the account has, which matters when the account is shared.
  A start the provider refuses with a clear answer is tried three times.
  Then the job waits for the result, as follows.
- **A start with no clear answer is not sent again.** After a timeout, a
  dropped connection or a server error, the provider may have accepted the
  audio. A second request would transcribe it twice, charge twice and leave
  a transcript Retainer holds no ID for. The recording waits on the attempt
  it has.
- **The webhook is a hint.** Asynchronous mode needs a webhook registered
  with ElevenLabs, and ElevenLabs switches off one that keeps failing, so
  Retainer has a route that answers. It checks the signature
  (`ElevenLabs-Signature`, a timestamp and an HMAC, at most 30 minutes old),
  finds the attempt by the ID in the delivery (§4.2) and marks its recording
  due. When the answer to the start was lost, the attempt has no provider ID
  yet, and the route saves the `request_id` from the delivery. It reads
  nothing else. A delivery for an attempt that is no longer the recording's
  current one, because the recording was tried again, discarded or passed
  its deadline, only queues the delete of that attempt's transcript. A
  delivery for a long meeting is too large for the hosted service to accept
  at all (about 2.4 MB an hour against a 6 MB limit), and that is fine.
- **The result is fetched by its ID.** The job asks every minute for the
  first hour, then every 5 minutes. Until the result exists the provider
  answers "not found", for a job still running and for one that failed
  alike, so only a deadline can end the wait: after 6 hours the recording
  is `failed` with `transcription_failed`, its audio is kept (§4.1), and a
  result that arrives later is dropped.
- **What a lost answer can still cost.** An attempt with no provider ID
  cannot ask for its result; it waits for a delivery to bring the ID, under
  the same deadline. Two cases never get a usable one: a meeting too long
  for its delivery to be accepted, and, if the test in §17 fails, any
  delivery, because the documentation does not say that the `request_id`
  fetches a transcript. Such a recording fails at the deadline, and Try
  again starts a new attempt. The lost attempt may have been charged, and
  its transcript stays at the provider, where Retainer cannot delete it.
- **Turns, not words.** The result's word-by-word data is about 2.4 MB an
  hour, too much to pass back through a hosted function. The speech route
  reads the words itself and returns turns: consecutive words with one
  `speaker_id` make a turn, starting at its first word. It does not use the
  subtitle formats, because with `infer_speaker_names` on they label lines
  with the guessed names instead of the speaker IDs (tested 2026-12-02), and
  the guess must not reach the turns (§8.2).
- **Deleting the provider's copy.** When the turns are stored, Retainer asks
  the provider to delete the transcript. That call does not cover the audio
  the provider read. For a job that never returned, the delete is sent
  again 24 hours later, because a job still running answers "not found" and
  stores its transcript afterwards.
- **Usage.** The attempts table is the usage record: the workspace, the
  recording and the seconds of audio. Model usage counts tokens, which do
  not fit. An attempt counts once it is sent, whether or not its answer
  arrived. The hosted service may cap hours a month per organization in
  `organizations.limits`; null means no cap, as on a self-hosted install.
  Past the cap, recordings are still stored and logged, without text.

### 6.3 Turning it on

Recording is on by default for newly created workspaces. To start recording,
the workspace needs its contact and conversation bindings and the server needs
file storage. Existing workspaces keep their saved setting, or stay off if they
never set it. An admin can change it in Settings. The switch explains that
audio goes to ElevenLabs for transcription when a speech key is configured.
Without a speech key, recordings are stored without a transcript.

### 6.4 Text during the meeting (planned, not in this release)

Live text is planned for later. It is a second channel beside the upload,
and nothing in the first release has to change for it.

What ElevenLabs offers, from its documentation on 2026-12-02:

- **A WebSocket**, `wss://api.elevenlabs.io/v1/speech-to-text/realtime`,
  with the model `scribe_v3_live`.
- **Clients connect directly.** The server mints a single-use token that
  lasts 15 minutes, and the client opens the socket with it. The key stays
  on the server.
- **Raw audio in.** PCM at 8 to 48 kHz, or µ-law at 8 kHz. Not the AAC or
  WebM that parts carry.
- **Two kinds of text out.** Partial text that later partials replace, and
  committed text that no longer changes. A segment is committed by the
  client, after a silence, or when the model judges the speaker has
  finished.
- **Speakers.** With `diarize=true` words carry speaker labels, which can be
  revised: a later event may merge two labels into one.
- **Limits.** A session has a time limit, so a long meeting reconnects.
  Silence is billed like speech.

The design that follows:

- **The client talks to ElevenLabs.** Retainer adds one route that mints the
  token for a recording. Its servers hold no socket, which suits the hosted
  service, where the API runs as short-lived functions.
- **The client encodes twice**: raw audio to the socket, compressed parts to
  Retainer.
- **Live text is for the screen.** The stored transcript stays the batch one
  made from the uploaded audio (§6.2): it has the whole meeting even when
  the socket dropped, and its speaker labels are settled. So a meeting with
  live text is transcribed twice and billed twice.
- **Desktop is different.** Recall's SDK holds the audio there (§14), so
  live text on the desktop goes through what Recall offers. Not looked into.

`GET /recordings/config` (§9) is where a client will learn whether live
text is available.

Sources: ElevenLabs' guides for
[client-side streaming](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/client-side-streaming),
[realtime diarization](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/diarization)
and [realtime events](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/event-reference),
and the [realtime](https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime)
and [batch](https://elevenlabs.io/docs/api-reference/speech-to-text/convert)
API references.

## 7. The event

A recording becomes an event once, when it reaches `done`: the transcript is
ready, or transcription is off, or a person chose **Add without text** after
it failed (§4.1). So a new recording event has its full text whenever it is
going to have one, and a routine or an agent that reacts to a new event can
read it straight away (§8). Between the end of the meeting and the event,
for as long as transcription takes, the recording shows in the Recordings
list and in the client.

- **Type.** Recording uses the [workspace's conversation binding](minimal-workspace-schema.md).
  The schema engine ensures the event type can be logged with only its title.
  Logging captures the event and notes field IDs in the same transaction.
  A customer call uses the event type chosen by its published agent version.
- **Identity.** `channel: "recording"`, `externalId`: the recording's ID, and
  `occurredAt`: when recording started. An event may not be in the future,
  so a start time ahead of the server's clock is replaced by the server's.
- **Actor.** What the credential that started the recording gives, kept on
  the row: the person, for a session or a person's own key; an agent made
  from the app and the person, for a private app's token, as for every OAuth
  token (`ARCHITECTURE.md` 7.3). The event is logged later, by a job, so the
  job first checks that the owner can still write in the workspace. If not,
  the recording is `failed` with `owner_left`, and an admin's Try again logs
  it with the admin's own actor.
- **Title.** The client's title (the calendar event or the meeting's name),
  else "Recording" with the date and time. The event is logged without a summary; the notes worker can add one later.
- **Participants and `about`.** Participants are emails, phone numbers and
  record IDs only. Those are what `log_event` matches, and one that is none
  of them fails the whole write, so they are checked when the client sends
  them, at start and at seal. A name with nothing else, from a client or
  from Recall, stays on the recording in `attendee_names` for people and
  agents to read. `about` holds the records the member picked before or
  after recording.
- **Full text.** The transcript, one line per turn:
  `[00:12:05] Speaker 1: …`. It is stored in `event_bodies` in the same
  transaction and is immutable like every body. A body holds at most 256,000
  characters, the limit for every event's full text, which is roughly four
  to five hours of speech. A longer transcript is cut at the end of a turn,
  its last line says so, and the whole of it is read from the recording
  (`GET /recordings/:id/transcript`). Search covers the body.
- **Details.** The event's `event` details gain
  `recording: { id, durationMs, transcript, partial, calendarEntry }`.

The event is logged through the service behind `log_event`, so its initial
values, its participant matching and its place in search and timelines are
those of any event.

A recording logged without text can be transcribed later (§9). The body is
stored then, as the event's first body, so nothing is replaced. Nothing
announces it either: a routine that ran when the event was logged does not
run again (§17).

### 7.1 The calendar entry

A calendar entry is a meeting that is planned; the event is the meeting that
happened. A recording of a scheduled meeting names its entry, at the start
or when it is sealed. The web recorder and the private clients offer the
entries the member takes part in that are on now.
The offer includes first meetings with guests unknown to Retainer. Busy-only
sources offer no entry or meeting details.
Companion uses its consented member schedule and sends the entry's ID.


- The title, participants and `about` come from the entry where the client
  sent none, including unresolved guest addresses. A linked entry's title
  takes precedence over Recall's detected title. An explicit recording
  title takes precedence over the entry.
- The event's details carry the entry's ID, the entry's page shows the
  recorded meeting, and the event page links back.
- The link lives on the recording. The event model gets no new kind of
  link, and deleting the entry leaves the event as it is.

A call that was never scheduled is recorded the same way with no entry.
Nothing creates one for it.

## 8. After the transcript

### 8.1 AI notes and memory

[Recording notes](recording-notes.md) run after the event and transcript are
available. The recording keeps the notes destination captured during event
logging. An admin can opt into creating records for eligible guests using
the current workspace contact binding. The job can write a
summary, name unnamed speakers and save facts citing the event. Recordings
continue to log normally when the notes feature is unavailable or disabled.

A routine watching the mapped notes field starts after the notes are written.
A routine watching for a new recording event starts as soon as it is logged.
The complete transcript remains available through `get_event_content` and
the recording transcript route.

### 8.2 Who said what

The transcript labels speakers (Speaker 1, Speaker 2), not names.
`recordings.speakers` maps a label to a record or a plain name. A person sets
it on the event page, AI notes fill labels that are still unnamed, and an agent that has read the transcript sets it with
the `name_speakers` tool (`PUT /v1/recordings/:id/speakers`). The stored text
keeps the labels; `get_event_content` returns the map beside it, and the web
app shows the names.

**The provider's guess is stored and not used.** ElevenLabs can name
speakers from what is said in the meeting: introductions, greetings, people
addressed by name. Retainer asks for it (`infer_speaker_names`) and keeps
the answer in `provider_speaker_names`. Nothing reads it: it does not fill
`speakers`, the web app does not show it, and no API or tool returns it. It
is kept so its accuracy can be judged later against the names people and
agents set, before deciding whether to use it.

### 8.3 Customer calls

A published customer voice conversation can upload a `call` recording
through its runtime credential. The recording belongs to the agent and
admins can see it before the event exists. Channel 0 holds the caller and
channel 1 holds the agent. The speech job requests multichannel transcription
and keeps those speaker identities. The conversation supplies the event's
identity, summary and details. After the event exists, its normal access
rules also control playback and transcript reads.

## 9. API

All under `/v1`, with the caller's own access.

| Route                             | Does                                             |
| --------------------------------- | ------------------------------------------------ |
| `POST /recordings`                | Start a recording                                |
| `POST /recordings/:id/parts`      | A signed upload address for one part             |
| `POST /recordings/:id/seal`       | Fix the list of parts and the duration           |
| `POST /recordings/:id/finish`     | Seal a live recording with what arrived (§5.3)   |
| `DELETE /recordings/:id`          | Discard, before the event is logged (§4.1)       |
| `POST /recordings/:id/retry`      | Try a failed step again (§4.1)                   |
| `POST /recordings/:id/log`        | Add without text, after a failure (§4.1)         |
| `GET /recordings`                 | List, with status                                |
| `GET /recordings/:id`             | One recording                                    |
| `GET /recordings/:id/transcript`  | The whole transcript, in pages (§7)              |
| `POST /recordings/:id/playback`   | A signed address to play the audio (§5.6)        |
| `POST /recordings/:id/transcribe` | Transcribe a logged recording that has no text   |
| `PUT /recordings/:id/speakers`    | Name the speakers (§8.2)                         |
| `DELETE /recordings/:id/audio`    | Erase the audio; keep the event and transcript   |
| `GET /recordings/config`          | What this server supports, for clients           |

Starting takes the client's ID, the source, the media type and the start
time, and optionally a title, participants, `about`, the meeting and the
calendar entry. Its answer lists other recordings of the same meeting
(§5.4). Sealing may update the title, participants, `about` and the calendar
entry.

`GET /recordings/config` returns the limits, the accepted formats, the
intakes that are available, whether recordings are transcribed, and the
oldest client version the server still supports. Installed apps update more
slowly than the server, so a client asks before it offers to record.

The SDK gets the same calls. Agents read recordings as events, so MCP gets
one tool only, `name_speakers` (§8.2), and the speakers map in
`get_event_content`.

## 10. Access

### 10.1 Who can do what

- **Record.** Anyone with `write` in the workspace: editors and admins.
- **Before the event exists.** The owner and workspace admins see the
  recording. One thing is visible to every member: that a meeting is being
  recorded, by whom and from which app (§5.4).
- **After.** Whoever can see the event (§7.2 of the architecture) can read
  the transcript and play the audio. There is no separate recording
  permission.

### 10.2 How clients sign in

- **The web app** uses the session, or the key in key mode.
- **Private clients in accounts mode** use OAuth 2.1 with PKCE on the
  authorization server Retainer already runs, with a new resource,
  `<origin>/recorder`. Like the CLI's `/cli` it is closed to registration:
  only Retainer's own client IDs may use it. Like MCP's, its consent page is
  where the person picks the workspace. The token works on the recording
  routes and on a narrow lookup of people and of the member's calendar
  entries around now (to choose who and which meeting a recording is about),
  and nowhere else. Its actor is an agent made from the app and the person
  (§7), and it records only while the person has `write`. Each login shows
  under Connected apps and can be disconnected.
- **Key mode.** A person's own user key.

### 10.3 Sharing

Does pressing Record share the finished transcript with the workspace, or
does the member choose after reading it? It matters because a logged event
is searchable by every member and agent that can see it.

- **Decided: Record shares.** A recorded meeting is workspace memory, like
  a meeting on the shared calendar and like the meetings the Tamloot
  extension imports. The recorder says so before the first recording:
  "Everyone in <workspace> will be able to read the text." On a server that
  writes out no text it says "Everyone in <workspace> will be able to open
  the recording."
- **Not built: share after review.** The transcript would be ready but
  seen only by its owner, and the event logged when they press Share. It
  fits the design as one more wait before `done`. It costs a step after
  every meeting, and recordings nobody shares never reach the workspace. It
  is looked at again when active users ask for it.

Recordings that stay private for good are not in this spec.

## 11. Deletion and keeping audio

- **Discard**, before the event exists, erases everything the recording has
  (§4.1).
- **Deleting the event** erases the audio, in the same transaction, through
  the deletion obligations files use. The transcript is hidden as any event
  body is, and so are the turns on the row; both stay stored until the
  workspace is deleted, like every body. Erased audio cannot be brought
  back.
- **Deleting an event type** deletes its events (`ARCHITECTURE.md` 2.1), so
  it erases the audio of every recording that became one. The confirmation
  says how many.
- **Erase the audio only** (`DELETE /recordings/:id/audio`) keeps the event
  and its transcript.
- **Keep audio** is a workspace setting: forever (the default), 30 days or 90
  days after the recording. The worker erases audio that is due.
- **Deleting the workspace** erases its audio and any parts. The cascade
  that queues a workspace's files for erasure is a trigger on `files`;
  audio and parts are not files, so both new tables get the same trigger.
  Provider copies still owed a delete outlive the cascade too: the removal
  keeps them in `transcript_deletions` for the transcription worker (§18).
- **The provider's copy** of the transcript is deleted when the turns are
  stored. The provider's delete call does not cover the audio it read, and
  an attempt whose answer was lost may leave a transcript Retainer cannot
  delete (§6.2).

## 12. Web app

- **Settings → Recording.** On or off with the notice (§6.3), the event type
  recordings become (§7), and how long audio is kept (§11). The workspace
  destination is read-only here. AI notes settings control enablement,
  voice-agent overrides, guest creation and instructions.
- **Recordings.** A page of its own (`/recordings`), linked from the sidebar
  and the command menu. At the top, **Start recording** records the
  microphone, for a meeting in a room, and **Upload audio** takes a file.
  Both use the parts API; parts wait in IndexedDB until they are sent, so a
  closed tab loses nothing that was recorded. Before it starts, the recorder
  names the workspace that will receive the recording, offers the calendar
  entry that is on now (§7.1) and says when someone is already recording the
  meeting (§5.4). While recording, the same place shows the time, the
  microphone level and **Stop recording**; leaving the page does not stop
  it.
- **The list.** Below the recorder: the member's own recordings, and for
  admins everyone's: Recording, Uploading, Writing out the text, Done,
  Failed. Once a recording is done its page is the event, and the row opens
  it. Actions: Finish now (live recordings only, §5.3), Discard, Try again,
  Add without text. The sidebar link shows a mark while a recording is under
  way, being processed or has failed.
- **Event page.** A player, the transcript with a click on a line jumping to
  that moment, and speaker names that can be edited. The player plays what
  the browser can; an uploaded file in another format is offered as a
  download. It shows the length saved with the recording, not the one the
  file reports: a joined WebM reports none (§17).

Copy is written for a non-technical person: "Writing out the text", not
"transcribing".

## 13. Hosted and self-hosted

Recording needs file storage (`RETAINER_FILE_STORAGE`). Without it the
routes answer `503 recording_unavailable` and Settings says why.

| Setting                          | Default | Means                                        |
| -------------------------------- | ------- | -------------------------------------------- |
| `RETAINER_SPEECH_API_KEY`        | unset   | Without it, no transcripts (§6.1)            |
| `RETAINER_SPEECH_WEBHOOK_SECRET` | unset   | Checks that a webhook is ElevenLabs' (§6.2)  |
| `RETAINER_SPEECH_WEBHOOK_ID`     | unset   | The account's webhook to deliver to (§6.2)   |
| `RETAINER_SPEECH_SEND`           | address | `bytes` sends the audio itself (§5.6)        |
| `RETAINER_RECORDING_MAX_BYTES`   | 300 MiB | One recording                                |
| `RETAINER_RECORDING_QUOTA_BYTES` | 10 GiB  | Stored audio per workspace (about 350 hours) |
| `RETAINER_RECALL_API_KEY`        | unset   | Without it, no hand-over from Recall (§14)   |
| `RETAINER_RECALL_WEBHOOK_SECRET` | unset   | Checks that a webhook is Recall's (§14.2)    |

The hosted wiring (the speech and Recall keys, the storage worker's
permission to join, schedules) lives in `retainer-cloud`. So do its alarms:
on a recording that is `failed`, and on a job that has been due for more
than 15 minutes. The server logs a line for each, for those alarms to
count:

- `Recording failed: <id> (<error>)`, an error, whenever a recording fails.
- `Recording jobs overdue: the oldest has been due for <n> s`, a warning,
  on each pass of the jobs that finds one waiting longer than that
  (`retainer_recordings_overdue()`).

A failed recording is also where people see it, in the Recordings list,
with Try again (§4.1).

## 14. Desktop: a hand-over from Recall

The desktop apps, on macOS and Windows, capture through Recall.ai's Desktop
SDK. The SDK finds the meeting, records it and uploads the audio to Recall's
cloud. So the desktop apps send no parts. Recall hands the finished audio to
Retainer, and from the stored audio object on, a desktop recording is like
any other.

The Companion uses this intake. Its first-party OAuth client selects a
workspace at consent. The existing parts intake continues to serve the web
recorder.

### 14.1 The flow

1. The app calls `POST /v1/recordings` with `intake: "recall"`. Retainer
   asks Recall for an upload and returns its token. Recall's key never
   leaves the server. The recording is `open`.
   Retainer serializes the bounded allocation call on that recording's row
   so a concurrent retry reuses the saved upload. The workspace's recording
   budget lock is released before this call.
2. The SDK records and uploads. The app shows what the SDK tells it.
3. Recall tells Retainer that the upload is complete (§14.2). The recording
   is `sealed`.
4. A job copies the audio from Recall into Retainer's storage and reads the
   names of the people Recall saw in the meeting into `attendee_names` (§7).
   This is the join: the recording is `joined`, and
   transcription and the event follow as in §6 and §7.
5. Retainer asks Recall to delete its copy.

A failed upload at Recall sets the recording `failed` with
`provider_failed`, and the member sees it in the Recordings list.

### 14.2 Webhooks without a gateway

Recall posts straight to a Retainer route, with no service in between.

- **Checked.** Recall signs each delivery through Svix: an ID, a timestamp
  and an HMAC over both and the body. Retainer checks the signature, refuses
  a timestamp more than 5 minutes off, and answers 401 to anything else.
  Nothing is stored and no body is logged. Two secrets are accepted while
  one is being replaced.
- **A signal, not the data.** In one transaction Retainer finds the
  recording (§4.2) and marks it due, then answers 200. Any failure before
  the commit answers 5xx, and Recall sends it again, for up to 24 hours.
  The job asks Recall for the upload's state and acts on that.
- **Safe to repeat.** A repeated, late or out-of-order delivery only marks
  the row due again. What protects the recording is the guarded move
  (§4.1), keyed by Recall's own ID for the recording: "complete" moves it
  out of `open` once, and a late "failed" cannot touch a recording that has
  already moved on. There is no table of delivery IDs; it would not stop a
  different, stale delivery about the same recording.
- **Missed deliveries.** A recording whose intake is `recall` and that is
  still `open` an hour after it started is checked against Recall by a
  periodic job, every 10 minutes until it is 8 hours old. After 24 hours
  §5.3 seals it, and with no audio at Recall it ends `discarded`.

Tamloot puts Recall's deliveries on a queue with a dead-letter queue,
because its handler does the work from the delivery itself. Here a delivery
only marks a row due and the periodic check recovers a lost one, which is
how Tamloot treats ElevenLabs' webhook. The recording row is the durable
record, and a recording that cannot proceed is `failed`, where people see
it.

### 14.3 Where it works

The hand-over needs `RETAINER_RECALL_API_KEY`. The hosted service sets it. A
self-hosted Retainer without it answers `intake: "recall"` with
`503 recall_unavailable`, and `GET /recordings/config` does not list the
intake, so the desktop app says recording is not available on that server.
The web recorder, the Chrome extension and the iOS app use parts and work
everywhere.

## 15. Tamloot

**Reuse.** Tamloot's backend is Python on its own tables and is not ported.
What carries over, from `tamloot-monorepo`:

- the segment upload protocol and its shared test cases
  (`backend/services/src/segment_recordings/protocol.py`,
  `backend/conformance/segment-manifest-v3.json`), the model for §5;
- the iOS upload kit (`ios/TamlootUploadKit`), the Meet capture in the
  Chrome extension (`frontend/apps/extension/src/stenographer`) and the Mac
  wrapper around Recall's SDK (`macos/sidecar`), for the private clients;
- the lessons in its transcription runbooks
  (`backend/services/docs/transcription-failures.md`);
- its two specs for leaving Hookdeck
  (`docs/superpowers/specs/hookdeck-to-aws/`): the transcription lifecycle,
  with what ElevenLabs does measured in production, and the webhook
  transport, with each provider's signature and retry rules. §6.2 and §14.2
  follow them.

**The Tamloot extension** keeps importing Tamloot sessions until the private
clients ship. Retiring it is a separate decision.

## 16. Delivery and tests

Three pull requests:

1. **The public feature.** The tables, the API and SDK, the join and the
   longer-lived addresses in both storage adapters, the speech route, the
   worker jobs, the event, Settings, the web recorder, the Recordings list,
   the player, and a call for routine code to read an event's full text
   (§17). A new `recordings` folder in the core, beside `calendars`
   and `files`: it holds the rows, the statuses, the logging and the
   erasure, so the reads that build event details and the deletion of an
   event can reach it. The speech client stays in `model` and the jobs in
   `worker`. `scripts/check-layers.mjs` lets `worker` reach the speech
   route, and no core folder imports either.
2. **Sign-in for private clients** (§10.2), when the first one is ready.
3. **The hand-over from Recall** (§14), when the desktop app starts.

The desktop apps, the Chrome extension and the iOS app follow in their own
repositories. §16.3 is the order of the work.

### 16.1 Acceptance of the first release

- A member starts and stops a recording in the web app and sees which
  workspace will receive it. Uploading an audio file gives the same result.
- A scheduled meeting links to its calendar entry. An unscheduled one
  produces a transcript through the same flow.
- An interrupted upload or a failed transcription shows a status the member
  can recover from. A successful retry creates one event, also when two
  completions arrive at the same moment.
- A member finds the meeting on the timeline and reads its transcript. An
  agent with access reads the same text from the event.
- Starting to record a meeting that someone is already recording says so.

### 16.2 Tests

Beyond the usual unit and integration layers against real Postgres:

- **Concurrent**, because these are described as idempotent or guarded: two
  starts with one client ID; two seals; a seal racing the server's own seal;
  two requests for one part; the quota under parallel starts; a discard
  racing the join; two members starting the same meeting.
- **Status.** Every move in §4.1, and that no other move is accepted. Each
  `error`, with Try again, Add without text and Discard from it.
- **Deletion.** Discard at each status, an event, an event type and a
  workspace: no audio or part is left in storage.
- **Webhooks.** A repeated delivery, one out of order, one for an unknown
  ID, and one with a bad signature.
- **Storage.** The join in the Docker file-storage tests (`pnpm test:docker`)
  and against the S3 adapter's signed requests.
- **Uploads.** A file upload that stops is never joined: Finish now is
  refused, and the timeout discards it.
- **Transcription.** A fake provider for success, slow jobs, failure and
  retry; one live run against the real provider before release. A lost
  answer: the fake provider accepts the job and drops its response, the
  worker restarts, then the delivery arrives. One request was sent, one
  event is logged, and the provider's copy is deleted.
- **Web.** Playwright: record with a fake microphone, close the tab, return,
  finish; play and jump from the transcript. Returning cannot add to the
  interrupted file (§5.1): the recorder sends the parts it saved and seals
  them, with Finish in the Recordings list.

### 16.3 Build plan

The first release is one pull request here and one in `retainer-cloud`. It
is not split further: the pieces do not stand alone, it is one migration,
and each migration is a slow hosted deploy with the API in maintenance.
Sign-in for private clients and the hand-over from Recall come later, and
are one pull request if the desktop app is the first private client, since
it needs both.

**Before the build.** Nothing is waiting. Sharing is decided (§10.3). The
checks in step 1 and the live run use Tamloot's production ElevenLabs
account, which the product owner allowed. That account's webhooks are
Tamloot's, so Retainer registers one of its own there and names it in every
request (`RETAINER_SPEECH_WEBHOOK_ID`, §6.2). A delivery that names no
attempt of Retainer's is answered and ignored.

**The first pull request, in this order.** Each step ends with its tests
from §16.2 passing.

1. **Two quick checks, before any product code**, because their answers
   change the join. They show that the direction is right and that the
   pieces work, nothing more: no long recordings and no stress tests. A
   short joined recording plays and seeks in Chrome and in Safari (§17,
   item 1). One live run at ElevenLabs on a short joined file that was never
   remuxed, sent as `source_url`, which also shows what `infer_speaker_names`
   returns and whether a delivery's `request_id` fetches a transcript (§17,
   item 2). If either fails, the join gains the remux step, and the hosted
   storage worker needs ffmpeg: say so in `retainer-cloud` before step 3.
2. **Tables and statuses.** The three tables, row-level security, the
   discovery and webhook-lookup functions, the workspace cascade, and the
   `recordings` folder with its guarded status moves (§4).
3. **Storage.** `join`, the longer-lived addresses and requests for part of
   a file, in both adapters (§5.2, §5.6).
4. **The API and SDK for audio.** Start, parts, seal, finish, discard, list
   and config, with the limits and the quota (§5, §9, §13).
5. **Jobs.** The join job, the server's own seal, and erasure (§5.2, §5.3,
   §11).
6. **The event.** Logging once, the calendar link, the actor, the ways
   logging fails, and every kind of deletion (§7, §11). From here a server
   with no speech key works end to end.
7. **Transcription.** The speech route and its token, attempts, the
   `transcribe` job, the webhook route, turns, the long-transcript limit,
   and deleting the provider's copy (§6, §7). The rule in `CLAUDE.md` and
   `ARCHITECTURE.md` changes in this step (§6.1).
8. **The web app.** Settings, the recorder for the microphone and for a
   file, the Recordings list, the player and the transcript, and naming
   speakers (§12).
9. **Agents and routines.** `name_speakers`, the speakers map in
   `get_event_content`, the routine call that reads an event's full text,
   and AI notes (§8).
10. **Documents.** The ones listed at the top of this spec, and this spec's
    status.

**The `retainer-cloud` pull request.** The speech key and webhook secret,
the webhook's registration at ElevenLabs, the storage worker's permission to
join, the schedules for the jobs, and the alarms (§13). It settles how the
hosted functions reach ElevenLabs (§17, item 3). The pull request here
merges first, and this one follows the same day. Between the two a hosted
recording would wait unprocessed; with no users yet, that is harmless.

**Then.** The live run against ElevenLabs on the hosted service, the Hebrew
listening test (§17, item 8), and the acceptance list (§16.1).

## 17. Open questions

No product decision is waiting: sharing is decided (§10.3). These are for
the build to settle:

1. **Seeking in joined audio.** Settled 2026-12-02 for short recordings. Sixteen
   seconds of speech recorded in Chromium 159 as fragmented MP4 with AAC and
   as WebM with Opus, one part a second, joined by concatenation and served
   with byte ranges: Chrome 158 and Safari 27.2 loaded both, sought to 3 and
   to 10 seconds and played on. The WebM reports no length, so the player
   takes it from the recording (§12). The join stays a concatenation, with
   no ffmpeg. How seeking behaves in a long recording is learned in use; if
   it fails, the join gains the step Tamloot's worker has: a remux with
   ffmpeg (a stream copy, no re-encoding) and a duration check
   (`backend/services/src/segment_recordings/worker.py`).
2. **The providers' interfaces.** Tamloot has run these in production:
   asynchronous jobs through a registered webhook, fetching a result by its
   ID, deleting the transcript, and Recall's signed deliveries. Tested on
   2026-12-02 with the same two joined files, never remuxed: `scribe_v3`
   read each from `source_url` and transcribed it, with two speakers and
   the language detected; the transcript fetched by its ID, and the delete
   made it answer "not found". `infer_speaker_names` returns
   `speaker_names`, a map from `speaker_0` to a name, and also puts the
   names into the subtitle formats, so turns are built from the words
   (§6.2). One thing is still open: whether the `request_id` a delivery
   carries is the ID that fetches and deletes a transcript, which decides
   whether a delivery can rescue a lost answer (§6.2). Answering it needs a
   webhook registered in the account, so the hosted live run checks it,
   after `retainer-cloud` registers Retainer's. One risk is open on
   Tamloot's side too: whether a run of deliveries too large to accept
   makes ElevenLabs switch the webhook off.
3. **Reaching outside providers on the hosted service.** The hosted `api`
   and worker functions have no route to the internet. Which function runs
   the `transcribe` job and the calls to Recall, and how it reaches the
   function that holds the keys, is settled with `retainer-cloud`.
4. **Private apps and self-hosted servers.** §14.3 lets an operator set
   their own Recall key, and §10.2 lets only Retainer's own client IDs sign
   in. Whether the private apps are offered to self-hosted users at all, and
   how such a server would learn their client IDs, is a product question for
   when they ship.
5. **Reading the transcript from a routine.** Settled and built:
   `retainer.events.content(id, after?)` reads an event's full text a page
   at a time, with a recorded meeting's speakers (§18).
6. **Event at the end of processing, or at the end of the meeting.** §7 logs
   it once the transcript exists, so reactions to a new event can read it.
   Logging at seal would put the meeting on the timeline sooner, and would
   need a second signal for "the transcript arrived".
7. **A transcript that arrives after the event.** A recording logged
   without text and transcribed later gets its body with no change that a
   routine can react to (§7). If that matters in practice, storing a body
   becomes a record change.
8. **Hebrew.** ElevenLabs lists Hebrew in its 10 to 20 percent word-error
   band, below its best languages. Tamloot ran two Hebrew broadcasts through
   it, to check how turns are built, not how accurate the text is, and
   broadcast audio is cleaner than a meeting. Listen to real Hebrew meetings
   before release. The three-call
   interface (§6.2) is what lets another provider be tried.

Not in this spec: text while the meeting is still going (planned, §6.4), a
bot that joins meetings, phone calls, video, summaries written by Retainer,
recordings only their owner can see, and recognising a person by their
voice.

## 18. As built

What the first pull request changed or added, against the text above.

- **Settings are a table.** `recording_settings` holds enablement and
  retention per workspace. The settings response shows the workspace schema's
  recording destination. The admin update route changes feature settings.
- **More routes.** `GET /recordings/active?calendarEntry=…|meetingUrl=…`
  lists the recordings of a meeting under way, for the recorder (§5.4).
  Event details carry `recording`: its ID, saved length, transcript state,
  whether it is partial, its calendar entry and whether the audio is kept.
- **Rows.** `recordings.part_count` is how many parts the seal listed;
  it is null after a seal by the server, which joins the unbroken run of
  stored parts (§5.3). The owner is the person's user ID, or `key:<actor id>` in key
  mode. Participants use `log_event`'s shape: `handle`, `recordId`, `role`.
- **Quota.** A part stops counting against the quota when it is queued for
  erasure, not when its bytes are gone.
- **The local byte service** allows requests of up to 5 minutes, for long
  joins and slow part uploads.
- **Deletion.** An `AFTER UPDATE OF deleted_at` trigger on `records` erases
  a recording's audio when its event is deleted, so every path that deletes
  an event, an event type's deletion included, erases it in the same
  transaction.
- **Status moves take their times from the database.** A recording's due
  and sealed times are the database's clock, so an API server whose clock
  runs ahead never leaves a recording waiting.
- **The speech route** is `model/speech.ts`, served at `/speech/*` under the
  model proxy's base URL, in process and in the hosted `model` function.
  Its token is a new `RunTokens` kind (`issueSpeech`, `verifySpeech`). The
  worker calls it over HTTP through `extension-runtime/speech.ts`, the
  contract both sides import, so `scripts/check-layers.mjs` needed no
  exception. `RETAINER_SPEECH_ORIGIN` names the route's base URL when it is
  not served by this server's API (the hosted `model` function); setting it
  or the speech key turns transcription on. In `bytes` mode the route
  fetches the audio itself and uploads it.
- **Deliveries** arrive at `POST /hooks/speech`, outside `/v1`. A delivery
  larger than 16 MiB is refused unread.
- **The monthly cap** is `organizations.limits.transcriptionHoursPerMonth`,
  set with `retainer-ops org limit --transcription-hours`, and counted from
  the attempts that reached the provider. Past it a recording is logged
  without text (`transcript: off`).
- **Refusals.** After the third clear refusal the recording fails with
  `transcription_failed` and its refused attempts are closed, so Try again
  gets three more.
- **Agents.** `name_speakers` takes the event's ID, since agents know
  events, and returns every speaker. `get_event_content` returns
  `speakers` as a list in order of first appearance: the key
  (`speaker_0`), the label the text uses (`Speaker 1`), the name and the
  record. The workspace agent does not get `name_speakers`, and the
  restricted API's allowlist does not open the recording routes.
- **Routines** read an event's full text with
  `retainer.events.content(id, after?)`: the same pages as
  `get_event_content`, and null for an event with no full text.
- **After the local review** (2026-12-02), with tests for each:
  - The join's target is saved on the row (`audio_key` of a `sealed`
    recording) before storage is called, so a join whose answer is lost is
    erased by the next try, by discard or by the workspace cascade. The API
    shows no audio for a recording until it is joined.
  - Claims name the storage the recording was started on; a worker with
    other storage leaves it alone.
  - The transcribe job checks under lock that the recording is still
    waiting for text, with the same audio, before it writes an attempt; it
    signs the audio's address first, so a signing failure sends nothing. A
    sent attempt is polled even after its audio is erased. A worker that
    lost its lease leaves the current attempt alone.
  - A speech token opens one call (`start`, `result` or `delete`) on one
    target: the provider's ID, or the SHA-256 of the audio address.
  - The monthly cap counts what was sent or is being sent, never a refused
    attempt, and admissions in one organization wait for each other. The
    sealed length is the client's word: it is charged as given, unless the
    stored size is more than the highest plausible bitrate allows (8 Mbit/s
    for video, 1411 kbit/s for lossless audio, 320 kbit/s otherwise), so an
    honest recording is never overcharged or refused. A web recording the
    server sealed, with no saved length, is charged by its size at the
    recorder's 64 kbit/s. Since #281 the join measures the length (below),
    so the client's length counts only when the audio cannot be read.
  - A join that gives up (`join_failed`) erases its target: the recording
    has no audio to show or play.
  - The owner's write access is checked again in the transaction that logs
    the event, and a disabled person cannot log.
  - The writer and allowance functions answer only for the workspace in
    scope.
  - Once the event exists it decides who sees the recording, owners and
    admins included: a deleted event's transcript is hidden from everyone,
    and the recording leaves the list.
  - Deliveries are read with a byte cap whether or not they say their
    length, and the signature is checked over the bytes.
  - `docker/compose.files.yml` passes the speech settings and the run key
    pair, and points the storage worker at the API's speech route once a
    speech key is set.
  - The web recorder saves every second of audio on its own, holds a Web
    Lock per recording so another tab cannot finish it, keeps a discard the
    server has not confirmed, keeps saved recordings per member, stops at
    the limits and seals what was sent, renews the playback address, and
    lists past the first page.
- **Follow-ups (#281):**
  - The join measures the audio's length from the bytes it already streams
    (music-metadata, MIT: a WebM's block times, an MP4's header, a WAV's
    data size, MP3 and AAC frames; nothing is decoded) and keeps it as the
    recording's `durationMs`, in place of the length the client sent. A
    file it cannot read, or a length past the eight-hour limit, keeps the
    client's length. Some of its parsers keep every metadata tag they read,
    so it reads at most 64 MiB of any file except WebM and Ogg, which it
    knows by their first bytes and must read to the end. Past the limit it
    keeps only a WAV's header length; a longer MP3, FLAC, MP4 or other
    file keeps the client's length. The cap's plausible bitrate floor stays, against a forged
    header.
  - A workspace removed for good keeps its provider deletes: just before
    its delete, the removal copies every transcript still owed one (a
    delete due, or a job still at the provider) to `transcript_deletions`,
    which the cascade cannot reach. The transcription worker deletes each,
    once more a day after its job, then forgets it, through its discovery
    role (the API's role cannot claim them), for at most 30 seconds a pass.
    A delivery that arrives during the deletion grace period saves only its
    request ID, which may be the only reference to a copy whose start
    answer was lost; the removal waits for it and keeps it.
  - `GET /v1/recordings?outstanding=true` lists only recordings still under
    way or failed (`sealed`, `joined`, `failed`, or `done` with text
    pending); the Recordings link's mark reads it, so it counts every one,
    however old.
  - The files Compose test transcribes through a fake provider on the host:
    the audio address, the signed delivery, the result and the delete.
- **Companion intake (§14):** configuration reports `recallRegion`, and
  the first-party `/recorder` OAuth resource caps recording permissions by
  current workspace membership. Recall failures can also move an open
  recording directly to `failed`. The signed delivery wakes the provider
  check, and cleanup is retained independently from the recording row.
- **Still to check live:** whether a delivery's `request_id` fetches a
  transcript (§17 item 2), on the hosted service with Retainer's own
  webhook.

