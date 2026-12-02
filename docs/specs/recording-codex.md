# Meeting recording and transcription

**Status** — Suggested design, open for discussion.

## Member experience

A member signs in to the Retainer desktop app and chooses a workspace. When the app detects a Zoom or Google Meet call, it offers to record. The member presses **Record**, sees an active recording indicator, and can stop at any time. After the call, they can close the meeting window and follow the upload and transcription status in Retainer.

Once ready, the transcript opens from the completed meeting on the customer's timeline. A scheduled call can also link to its calendar entry. An unscheduled call can be recorded without creating a calendar entry first. An agent with access to the meeting can read the transcript through `get_event_content` and cite the event. A workspace routine can use it to draft notes or follow-up tasks.

## Architecture options

| | Retainer owns recordings (recommended) | Tamloot runs a shared recording service |
| --- | --- | --- |
| Member experience | Sign in with Retainer and record into a workspace. | Same experience. Retainer authenticates the member and authorizes the service on their behalf. |
| Ownership | Retainer owns each recording from creation through deletion, including access, audio storage policy and processing status. A worker performs transcription. | Tamloot owns capture sessions, media and processing jobs. A first-party integration mirrors status into Retainer and delivers the transcript to the CRM event. |
| Main advantage | Desktop, Chrome and iOS share one Retainer API. Self-hosted deployments can supply storage and a transcription provider. | Both products can operate and improve one media pipeline. Retainer can reuse Tamloot's existing operational tooling. |
| Main cost | Retainer takes responsibility for large uploads, recovery, storage and deletion. | Access, incident diagnosis and deletion span both products. Self-hosted recording depends on access to the shared service. |

**Recommendation.** Give Retainer ownership of the recording. All three clients need the same answers about whether audio arrived, who can access it and where the transcript lives. Keeping those answers in Retainer also lets the team change transcription providers without changing the apps. A Tamloot-operated worker could serve as the first processor. Choose the shared-service option if operating one recording backend for both products is a long-term product goal.

## Proposed responsibilities

| Component | Responsibility |
| --- | --- |
| Capture client | Detect or start a meeting, show recording state, capture audio and recover an interrupted upload. Use a stable recording attempt ID across retries. |
| Retainer core | Authenticate the caller, derive the actor from the credential, identify the workspace, authorize access and track the recording. Link it to an optional calendar occurrence and the resulting CRM event. |
| Media storage and transcription worker | Accept a completed provider upload or resumable audio upload, run speech-to-text and return a transcript or a retryable failure. Provider credentials and calls belong in the processing layer. |
| CRM and routines | Store the finished transcript as the event body, make it searchable and expose it to agents under existing event access rules. Let routines decide which summaries or tasks to create. |

A recording needs its own identity before a CRM event exists. It can be uploading, processing or awaiting a retry. A calendar entry describes a scheduled occurrence, and the completed event is what an agent can cite. Keeping those identities distinct allows an unscheduled conversation to follow the same workflow. Retainer already uses event bodies for transcripts imported by Granola. [Calendar design](calendars.md) · [Event content model](../../ARCHITECTURE.md#an-events-full-text) · [Granola import](../../packages/runner/src/granola.ts)

The ordinary attachment API caps files at 25 MiB. Use a media upload path that can resume after interruption and accept a provider upload reference when a desktop SDK handles transfer. Retrying a completed upload or receiving the same provider callback twice must produce one transcript event for that recording. A transcription failure after a successful upload should allow another attempt using the saved audio. [File storage contract](../../packages/server/src/file-storage/contract.ts)

## First release and later clients

1. **macOS first.** Adapt Tamloot's native Mac meeting detection, recording controls and Recall SDK integration. Replace Tamloot sign-in and session creation with Retainer workspace selection and recording creation. Deliver one full path from recording a call to reading its transcript on a CRM event. macOS is the proposed starting platform.
2. **Chrome if needed.** Adapt Tamloot's Google Meet extension for members who want to record from the browser. It already captures Meet audio. Give it the same workspace, recording identity and status flow as desktop. Decide how the clients coordinate when both detect the same call before enabling automatic prompts in both.
3. **iOS later.** Add recording inside the Retainer iOS app, starting with an in-person conversation captured by microphone. Tamloot's segmented uploader and durable upload queue are candidates for reuse.

The existing Tamloot extension can continue importing meetings for people who record in Tamloot. Its current contract covers completed meetings, notes, participants and optional tasks. Adding transcripts to that import would benefit those users independently of native recording. [Tamloot extension spec](extensions-tamloot.md)

## First-release acceptance

- A member can start and stop a Mac recording and see which workspace will receive it.
- A scheduled meeting can link to its calendar occurrence. An unscheduled call produces a transcript through the same flow.
- An interrupted upload or a failed transcription shows a recoverable status. A successful retry creates one completed event, including when completion callbacks arrive concurrently.
- A member can find the completed meeting and read its transcript. An authorized agent can retrieve the same text from the event.

## Decisions before implementation

- **Sharing.** Does pressing Record publish the finished transcript to the workspace, or does the member choose when to share? Decide this before writing transcripts to searchable CRM events.
- **Audio retention.** Is playback part of the first release? How long should audio survive successful transcription, and what should deleting a recording erase? Existing event deletion hides its body but retains the text until workspace deletion, so recording deletion needs an explicit policy. [Event content model](../../ARCHITECTURE.md#an-events-full-text)
- **First processor.** Should hosted Retainer dispatch to a Tamloot-operated worker or call a transcription provider from its own worker? Specify the storage and credentials a self-hosted operator would need for the selected path.
