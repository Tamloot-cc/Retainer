# LinkedIn messages in workspace Events

**Status** — local preview and server implementation under test, 2026-12-10. Hosted sync requires the Retainer changes below and a capture source that reliably supplies LinkedIn message IDs.

## 1. Member experience

A member opens LinkedIn Messages in their usual Chrome profile. After they start watching in Retainer Companion, the app previews the loaded messages in the conversation they select. The macOS preview uses the existing Automation permission to identify the selected tab in a regular Chrome window. It reads the page through macOS Accessibility, so opening a conversation creates no page save or Downloads entry. Companion leaves Chrome’s tabs, focus, and settings alone.

The member can turn on **Sync to [workspace]** after granting **Allow LinkedIn message sync** when connecting Companion. The destination is the workspace named in the control. Sync covers loaded messages with a stable LinkedIn message ID whose thread header identifies exactly one existing contact in that workspace. The inbox list and its snippets are available for preview. Opening other threads and loading older history remain actions the member takes in Chrome.

Stopping the watcher also stops sync. A sign-out or workspace change cancels pending uploads and requires the member to turn sync on again. Synced events remain subject to the workspace’s Events access and retention rules.

The Accessibility spike read all three loaded message bodies and the contact profile link in one live thread while Chrome was in the background. It found zero stable message IDs in that thread. A fixture showed that Accessibility can expose an HTML element ID when the page supplies one. LinkedIn message attributes stored only on the original HTML were unavailable through Accessibility. Messages without a reliable source ID stay in the local preview.

## 2. Retainer authorization

Extend the native recorder OAuth grant in [Companion app §9](companion-app.md#9-changes-to-the-server) with optional LinkedIn sync consent. The consent page names the selected workspace and shows the unchecked **Allow LinkedIn message sync** option for roles with write access. Changing the selected workspace clears the choice.

Persist the choice on the recorder grant reference as `recorder_linkedin`, defaulting to false. Issue and refresh the dedicated permission claim from that grant. Existing recorder grants keep recording and schedule access according to their original grants. They gain LinkedIn access only after the member reconnects and explicitly allows it. Connected Apps shows the granted permission and continues to support revoking the connection.

`GET /v1/recorder/me` returns `canSyncLinkedIn` when the server supports the feature. Its value reflects the LinkedIn grant and current workspace write access. Companion uses an absent field to show that the server needs an update and a missing grant on a writable connection to prompt reconnection. The general Events endpoints stay outside the recorder token’s route allowlist.

## 3. Existing-contact match

The workspace’s contact binding specifies which record type to search. The candidate must be an active, shared record of that type in the credential’s workspace. Compare the exact LinkedIn `/in/` profile slug against the contact’s links fields or a dedicated LinkedIn URL text field. Normalize the recognized LinkedIn host, trailing slash, and tracking parameters. The member can save a LinkedIn profile URL in one of those fields on a contact they already have.

A match requires one qualifying record. A missing profile link, ambiguous profile or duplicate match keeps the conversation in the preview. The matcher uses the thread header’s profile URL as identity. Display names and message-body links are insufficient to identify the contact.

Before uploading text, Companion checks the profile URL with Retainer. Retainer checks again in the write transaction. A contact that ceases to qualify between those requests produces no event.

## 4. Recorder API and Events

Both routes require a recorder credential with LinkedIn consent and current workspace write access. The credential fixes the workspace and actor. Retainer rechecks the grant and role in the transaction.

| Route | Input | Response |
| --- | --- | --- |
| `POST /v1/recorder/linkedin/contact` | `profileUrl` | `{ matched }` |
| `POST /v1/recorder/linkedin/messages` | `profileUrl` and up to 20 messages with `id`, `text`, optional `threadId`, `sender`, `occurredAt`, and `displayedAt` | `{ matched, created, existing }` |

The server validates URLs and payload limits. Store each accepted message in the workspace’s bound conversation event type with channel `linkedin` and the matched contact as a participant. Store the text via the normal event-body path. When available, the stable LinkedIn thread ID groups the messages under the same conversation in Activity. Use the exact message timestamp when available. Otherwise use first sync time and label the timestamp as such, retaining the displayed time when available. A missing conversation binding requires workspace configuration before import. See [Conversations and activity](conversations-and-activity.md) and [Schema, events and history](schema-events-and-history.md).

Deduplicate by workspace, channel, and a digest of the stable LinkedIn message ID. Serialize competing writes for each source ID. A retry after a lost response returns the existing count, including when the original event has since been retracted. Companion queues pending writes in memory while sync is active. It can retry temporary failures with the same IDs and discards the queue on disconnect or when the member stops.

## 5. Acceptance

- A signed preview reads the loaded thread in ordinary Chrome through the granted macOS permissions. It leaves the selected tab, focus, and Downloads history undisturbed.
- Before sync is enabled, preview captures generate zero Retainer writes. When sync is enabled and the profile lookup finds no unique match, the lookup carries the profile URL only.
- One matched contact receives the correct message events. Repeat capture and concurrent retries create no duplicate events. Other workspaces, private and ambiguous contacts, revoked or older recorder grants, and viewer roles yield no writes.
- Individual messages whose stable ID is unavailable stay local, including when the same text and displayed minute appear twice. A verified source of stable IDs for real LinkedIn threads is required before enabling hosted sync.
- A supported server with the new migration and an updated Companion build are exercised together against a test workspace before rollout. An older server keeps the preview available and shows that sync needs a server update.
