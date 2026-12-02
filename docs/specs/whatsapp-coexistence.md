# WhatsApp Business Coexistence

**V1 implementation and release acceptance**

A workspace connects its existing WhatsApp Business App number through Kapso
and Meta Coexistence. When a customer messages that number, a member opens the
matching Person's Activity timeline, reads the exchange and replies in the
customer's existing chat. Staff can continue using the Business App. Each
eligible message that Kapso makes available appears once in Retainer.

V1 covers one number per workspace, one-to-one text, optional onboarding
history and member-initiated replies. Templates, scheduled or out-of-window
sends, a shared Retainer sender, provisioned numbers, multiple numbers, media
and sends by agents or routines are outside this release.

## Install and verify the number

1. A workspace admin starts **WhatsApp** signup in Extensions. Before
   opening signup, show which chats qualify, which members and agents can read
   them, and that imported conversations are retained on disconnect. Explain
   that Meta unlinks companion devices during onboarding, staff must relink
   supported devices, and existing broadcast lists become read-only. Some
   messages from unsupported clients are visible only in WhatsApp. Setup
   syncs new messages only and offers no history option, because Kapso
   cannot tie history to a setup attempt (see **Onboarding history**). Say
   that earlier chats aren't imported even if the business shares them in
   the app. The setup API rejects a history request. Sending starts
   disabled.
2. Create a setup attempt bound to the workspace, initiating
   admin, selected history mode, expiry and Kapso customer and setup-link IDs.
   Restrict the link to `allowed_connection_types: ["coexistence"]`. The
   account holder can complete Meta signup in the Business App even if a
   different person started setup in Retainer. Keep provider keys on the
   trusted server. [Kapso setup links](https://docs.kapso.ai/docs/platform/setup-links/create-and-configure)
3. Treat the browser redirect as a cue to refresh settings. Verify completed
   setup, Coexistence mode, project, customer and number against authenticated
   provider evidence tied to the current attempt. A number-created notification
   identifies a customer and number but carries no setup-link ID. If using
   that notification as proof, dedicate its customer to the attempt and verify
   completion of its link server-side. Reject expired, superseded and mismatched
   attempts. Repeat completion of a verified attempt returns its existing
   result. [Kapso connection detection](https://docs.kapso.ai/docs/platform/setup-links/detect-connection)
4. The admin reviews the registered extension's workspace grants and schema
   bindings after verification. Approval claims the canonical number and queues
   the pinned installation setup in one transaction. The installation becomes
   active when that run verifies the source and binds its callback. Allow one active connection per
   workspace and one claim per canonical business number. A claim held for
   pending cleanup also blocks activation. Store the provider phone-number
   ID for routing.
   If another workspace holds the claim, report that the number is unavailable
   without identifying its owner.

Settings show the verified number, connection state, independent replies
toggle and live-sync issues. A failed or expired signup offers a fresh link.
A lost provider binding moves the connection to **Needs attention**, suspends
imports and sends, and offers reverification. Keep the claim during recovery.

## Admit live messages and history

During the registered installation setup run, prepare an opaque Retainer
callback URL and generate a signing secret in the extension secret broker for
this connection generation. Reuse them when retrying this setup. Register the
verified business number's Kapso webhook for `whatsapp.message.received`,
`whatsapp.message.sent` and `whatsapp.message.failed` with buffering
disabled. Activate only after the subscription and signing material are bound.
A reconnect gets a fresh URL
and secret. [Extension platform](extensions.md) · [Kapso webhook configuration](https://docs.kapso.ai/api/platform/v1/webhooks/create-webhook.md)

For each delivery, the URL selects the binding. Verify the signature over
the raw body and check the event's business phone-number ID against that
binding. Persist the delivery identity, generation, WhatsApp message ID and
the signed body fields needed by the worker (origin, direction and, for a
failure, status and error code). Return **HTTP 200 within 10 seconds** once
the receipt and job commit. An identical authenticated replay returns 200
without a second job. The WhatsApp manifest selects HTTP 200 for this route.
Other providers use the platform's default HTTP 202. The verifier returns
bounded signed evidence and the provider phone-number identity. Ingress
checks that identity against the verified source and saves the evidence on
the platform receipt in the same transaction as the registered job.
If an unexpected batch arrives, reject the whole delivery and surface the
subscription configuration error. Supporting batches requires durably queuing
every eligible item before acknowledging the envelope. [Kapso webhook acknowledgment](https://docs.kapso.ai/docs/platform/webhooks/overview)

The worker fetches the message by ID using the binding's verified provider
phone-number ID. Verify its identity, direction and counterparty. Use the
persisted origin when lookup omits it. Conflicting evidence, or an unknown
origin on both inputs, cannot admit content or advance a reply window.
Recheck the generation at commit. Retry transient lookup failures through
the queue. Keep raw callbacks, bodies, credentials and
setup links out of application logs. [Kapso message lookup](https://docs.kapso.ai/api/meta/whatsapp/messages/get-message-by-id.md)

| Input | Import rule | Effect on reply window |
| --- | --- | --- |
| Live customer text | Import using the sender as counterparty. | Advance on qualifying inbound contact. |
| Business App text echo | Import using the recipient as counterparty. | None. |
| Retainer send acceptance or echo | Merge by provider message identity. | None. |
| Onboarding history | Apply both consent checks and the same per-message matching rules. | None. |
| Failure for a tracked send | Update the attempt by provider message ID. | Apply the window-closed rule below for error `131047`. |
| Group, media, delivery receipt or other unsupported content | Exclude from Conversation text. | Only a verified live one-to-one inbound customer message may advance the window. |

**Live recovery.** Kapso can exhaust its delivery retries or pause a webhook.
In both history modes, the registered extension schedule scans Kapso's
Platform message list with the verified `phone_number_id` filter, and scan again when a webhook resumes.
Verify each row's number ID and origin. For live messages, require a provider
message time within this generation's active interval. Start each scan at
the newest page and work back through the last completed scan's boundary.
Keep the new boundary separate from the saved in-progress page cursor until
the whole interval commits. On the first scan, cover all rows that could
belong to the generation. A delayed row can carry an older message timestamp,
so use the provider's listing order to track coverage. Reuse the webhook
admission and deduplication rules. If a boundary disappears, rescan the
available interval. Surface incomplete coverage if Kapso no longer has it.
[Kapso delivery policy](https://docs.kapso.ai/docs/platform/webhooks/advanced) · [Platform message list and origin fields](https://docs.kapso.ai/api/platform/v1/messages/list-messages.md)

**Onboarding history.** Classify `history_sync` as history on every path.
A new-only connection discards it. Kapso starts synchronization after
signup. Meta allows a one-time history request within 24 hours of onboarding.
Retainer pages the resulting data. Require both the admin's choice on this
attempt and authenticated evidence that Meta released the item for this
attempt. Bind rows to a provider sync request or an equivalent onboarding
scope whose isolation Kapso confirms. A number-scoped list, an old
`history_sync` row or a successful request acknowledgment alone cannot prove
that association. If Kapso cannot supply it, show **History unavailable**
and keep live sync running. An uncertain start must be reconciled with
Kapso before asking the business to onboard again.

**Status (2026-12-02, [#279](https://github.com/Tamloot-cc/Retainer/issues/279)).**
Kapso confirmed in writing that it cannot supply this evidence. It records
Meta's history request ID and the share, decline (`2593109`) and progress
signals per phone connection, not per setup attempt, and exposes none of
them through its API or webhooks. After a number is deleted and
reconnected, Meta can resend overlapping history, and Kapso cannot tell it
apart from the earlier attempt. Retainer therefore offers no history
option, rejects `history: true` at setup and drops every `history_sync`
row. The rules in this section and the next apply only if a provider later
supplies attempt-scoped evidence.
[Kapso signup and sync](https://docs.kapso.ai/docs/how-to/whatsapp/connect-whatsapp) · [Meta history synchronization](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users#synchronizing-whatsapp-business-app-data)

Show the count of distinct eligible history messages imported for this
connection, for example **12 messages imported** or **No eligible messages
received yet**. Commit each history page's eligible items before advancing
its cursor. Replaying a page is safe. A repeated cursor marks the scan
stalled and offers resume from its checkpoint. A terminal page ends that
scan. Late history follows the same consent, matching and deduplication
rules. Report **History complete**
or **Sharing declined** only with explicit evidence for this attempt. If
Kapso supplies eligible items without a terminal status, show the count and
**Completion unconfirmed**. A failed import offers resume while the
provider permits it, or explains when new onboarding
is required. Live sync continues independently.

For every message, extract the counterparty's phone from a provider field
documented as a phone number. Convert international digits to international
dialing form and use the same normalization as Retainer's CRM phone
identifiers. Require exactly one distinct, live Person with that identifier
in the workspace at commit time. For a first-seen message, the provider
timestamp must also fall within that Person's continuous period as the
number's unique CRM match. Track when the unique match starts and ends as
CRM identifiers change, including edits, merges and deletion. Use existing
CRM evidence for earlier periods only where it establishes continuity.
Skip messages before the first provable match or at a reassignment boundary
too coarse to resolve. Serialize the final match and insertion with CRM
changes to the same identifier, including a second Person gaining the number.
Skip missing, unmatched or ambiguous numbers. Never infer a phone from an
opaque WhatsApp user ID or create a Person from a contact or history payload.

## Conversation identity, storage and access

Resolve Person, Conversation and its `message` medium through workspace
schema bindings. Surface an actionable settings error if a required binding
is missing. Write through the event and assertion APIs with the installation
credential's Actor. Use the existing event-body storage and authorized
content reads described in the [Activity spec](conversations-and-activity.md)
and [Gmail extension spec](extensions-gmail.md).

- Identify a message by workspace, stable verified business number and
  provider message ID. Use the same key across history, live delivery, send
  responses, echoes and same-number reconnects. Discard messages lacking a
  reliable identity. Store plain text, direction, original provider timestamp,
  business number, counterparty and matched Person with provenance.
- Give each continuous Person/number association its own stored event-body
  thread within the workspace and business number. Each message is a citable
  event in that thread. Activity and direct content reads open the same set
  of messages. Preserve the original association on replay. A reassignment
  starts a new thread even if the number later returns to its former owner.
  Display direction, timestamp and sender number. Order by original time
  with provider message ID as a stable tie
  breaker. Use the latest included message for the Activity date.
- Serialize message insertion and Conversation updates. Replays, out-of-order
  batches and simultaneous sends must preserve earlier evidence and citations.
  Member and agent reads, including direct content reads, enforce existing
  workspace and record access. Honor event deletion and suppression on replay.

## Reply from Activity

Show the business number, recipient and a plain-text composer on the matched
Conversation. **Send** submits the Conversation ID, text and a client-generated
request ID under the member's session. Derive both numbers from the Conversation.
If a customer writes from a secondary number, reply to that exact number even
if their primary number changes. Refuse if the Conversation's period as
the unique match has ended. The composer and server both reject blank text
and messages longer than 4,096 characters.
Require a human workspace member with write access to the Person and access to
the Conversation. Expose no agent tool or routine action for this operation.

At dispatch, recheck the member's authorization, active generation, replies
toggle, unique Person match, recipient opt-in and any opt-out for this
business. In the composer, show **Consent needed**, **Opted in** or
**Withdrawn**. A member with write access to the Person and access to the
Conversation can record when and how the customer gave or renewed consent,
or record a withdrawal, even while Send is disabled. Require the member's
session for these actions. Keep the member Actor, recording time and evidence in the
workspace's consent history for that business/recipient pair. Enable Send
only with current affirmative evidence for this Person/number association.
A withdrawal blocks the pair until a member records later affirmative
evidence. Reassignment requires fresh opt-in. A CRM match or an open window
alone establishes no consent.
[WhatsApp Business Messaging Policy](https://business.whatsapp.com/policy)

Track the latest verified live inbound one-to-one customer message for this
generation and Person/number association, using the provider's message time.
A media message can qualify even though its content is excluded from the
timeline. V1 observes message events only. Calls, history and outbound echoes
cannot open the Retainer composer. Ignore future-dated times and keep the
latest valid time across out-of-order events.
Require the current time to be strictly before that timestamp plus 24 hours.
If the window is closed or unknown, disable Send and show **Continue in WhatsApp
Business** with the recipient's number for the manual handoff. Preserve the
draft and report the reason if eligibility changes while composing. If Meta
rejects a send with window-closed error `131047`, mark the attempt failed.
Use the failed attempt's dispatch time as a cutoff for its generation and
Person/number association. Keep the greatest cutoff across failures. Show
the handoff until a qualifying inbound has a provider timestamp strictly
after that cutoff. This preserves a window opened after dispatch even when
the failure arrives later. Serialize this check with inbound updates.
[Meta customer service window](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages#customer-service-windows)

| Send outcome | Server and UI behavior |
| --- | --- |
| Pending | Persist one attempt per workspace and request ID before dispatch. Repeated clicks return its status. Reject reuse with a different member, Conversation or body. |
| Accepted | Persist the provider message ID and append the outbound evidence once. Either the echo or response may arrive first. Show **Accepted** without implying delivery. |
| Failed after acceptance | Show **Failed** on the original attempt and outbound event. Retain its text for the member. Persist authenticated failure status by generation, number and provider message ID so it can join a tracked attempt even if it arrives before the send response. Late acceptance or a sent echo cannot reverse a confirmed failure. Apply the same status transition to provider status recovered after a missed failure callback. |
| Failed before acceptance | Keep the draft and show the failure. A deliberate retry starts a new attempt and repeats all checks. |
| Outcome unknown | After a timeout or worker crash around dispatch, preserve the draft and disable retry. Show **Checking send status** only while the server can look up a known message ID or correlate a provider result to an identifier saved before dispatch. Without that evidence, show **Send unconfirmed** and direct the member to check the Business App. An echo with similar text and time may appear on the timeline but cannot resolve the attempt. After checking the Business App, the sender or a current workspace admin can acknowledge the unknown result and authorize new requests. The original request ID stays bound to its attempt. |

Recheck the provider status of tracked accepted sends while delivery is
unresolved. A failure can update a message that predates the live scan
checkpoint. Only a correlated failure can change that attempt or its reply
window. [Kapso failed-message payload](https://docs.kapso.ai/docs/platform/webhooks/message-events#whatsapp-message-failed)

## Disconnect and reconnect

Before confirmation, explain that disconnect stops imports and replies while
existing Conversations retain their normal access and deletion controls.
Serialize disconnect with provider dispatch. Once disconnect takes effect,
queued sends cannot reach Kapso, and queued imports cannot commit. A request
already handed to Kapso may still succeed. Preserve its attempt for outcome
reconciliation without dispatching again. Retire the webhook binding, cancel
pending work and invalidate the generation immediately. Reject late callbacks
to the retired URL.

Keep the old provider resource IDs on this connection so the registered
uninstall job can clean up the exact generation. Show **Disconnected · provider cleanup pending** while removing
Retainer's webhook and releasing its Kapso number connection. An accepted
teardown request may finish asynchronously. Check provider state before
retrying an uncertain request. Retain the number claim until provider
cleanup is confirmed and retire the cleanup job atomically with releasing
the claim. Before provider release, Retainer retries any missing Activity
entry using the already accepted human send record and the original thread.
New provider imports remain disabled. During that interval, attempts to activate the same number in
any workspace must wait. A stale cleanup job must never act on a newer binding.
Workspace deletion also moves an installed number into cleanup. If the
workspace is restored after extension cleanup expired or was unavailable,
Disconnect can requeue cleanup once the release is available again.
If a workspace is purged after its cleanup deadline, the hashed number claim
survives without a workspace or connection reference. The operator must
confirm release with Kapso before removing that claim.

Cancelling an unapproved signup keeps the attempt while Kapso can still
complete its link. If Kapso reports a failed signup with an active link,
Retainer revokes that exact link and rechecks the link and its dedicated
customer's numbers. On retry, Retainer confirms cleanup before releasing a
number it can claim. If another workspace holds the number claim, Retainer
retires the losing attempt
without touching the provider connection. The workspace can start a new
signup with a different number.

Workspace deletion also cancels unapproved signups. Purge retains each
unconfirmed signup's opaque attempt, customer, link and phone IDs in
`whatsapp_signup_cleanups` for operator reconciliation. A known number's
hash remains in `whatsapp_number_claims` if there is no competing claim.
Those rows contain no raw numbers, signup URLs, or credentials.

1. Use the migration role to look up the attempt in `whatsapp_signup_cleanups`.
   If the customer ID is missing, find the Kapso customer by the exact
   external customer ID in `attempt_id`.
2. Check the recorded setup link and provider binding under that customer.
   Confirm the setup can no longer complete. If a number remains attached,
   verify that its provider ID and owner still match this exact signup
   before releasing it. A provider number that now belongs to another
   customer must be left alone.
3. After Kapso confirms the release, remove that attempt's cleanup row as
   the migration role. Remove its hash from `whatsapp_number_claims` only
   within the same transaction, with both references null and only when
   there is no other unresolved signup for that hash.

Reconnect requires fresh provider verification. A verified same-number
reconnect in the same workspace reuses message and Conversation identities,
starts a fresh live-sync interval and imports no onboarding history. Other
workspaces receive neither earlier evidence nor window or consent state.

## Publication

Build the first-party artifacts and select the `whatsapp` bundle in the
operator's catalog, executable registry, runner and verifier configuration.
Use the publicly reachable HTTPS origin for callbacks. The runner invokes pinned
Retainer runtime routes for provider operations. In Compose, the trusted API
reads `KAPSO_API_KEY` and calls Kapso directly.

Hosted Retainer keeps its API in private subnets. In retainer-cloud, provision
`dist/lambda/kapso.handler` as an IAM-only Lambda outside the VPC, with
`KAPSO_API_KEY` and `RETAINER_PUBLIC_ORIGIN`. Add IAM and Lambda VPC endpoint
permissions for the API and extension-control functions to invoke that exact
function. Configure their `RETAINER_WHATSAPP_KAPSO_FUNCTION` with its
identifier. Route `/extensions/hooks/{proxy+}` to extension-control in
API Gateway and the deployment route map. Grant no database access to the
egress function. Keep the bundle out of customer catalogs until
the hosted path and real-provider acceptance are verified.

## Verification and release acceptance

- **Unit tests** cover inbound and outbound counterparty selection, normalized
  phone matching, history consent, unsupported content and the exact 24-hour
  boundary. Reordered callbacks cannot move a window backward or extend it
  from an outbound message. A future timestamp cannot open the window. Cover
  unknown and conflicting origin, a call, qualifying inbound media,
  whitespace-only text, 4,096 characters and 4,097 characters.
- **Postgres integration tests** race two number claims, overlapping history
  and live writes, send acceptance and echo, and disconnect against queued
  dispatch and import. Assert one claim, one visible message and isolation
  across workspaces. Exercise stale setup callbacks, duplicate submit,
  uncertain outcomes, deletion and number reassignment. Interrupt a history
  page before its cursor advances and replay it. Deliver late history after an
  empty scan in both history modes. Delay provider cleanup across same- and
  cross-workspace reconnect attempts, then replay the old callback and job.
  After a number moves from Alice to Bob, first deliver a message sent
  before the move. Assert it never appears under Bob, including through
  direct content pagination. Race reassignment with import and verify Bob
  inherits neither Alice's opt-in nor her reply window. Let provider retries
  expire with history disabled, then interrupt and resume a live scan while
  webhooks continue. Assert each eligible live message appears once and history
  stays excluded. Reconnect with sharing declined after an earlier approved
  import and verify no previously unseen history is admitted from the old sync.
- **Web tests** cover settings, new-only setup without a history option, recovery
  actions, manual handoff and draft retention. Attempt direct sends with a
  revoked role, disabled replies, ambiguous recipient, opt-out and expired or
  unknown window. Each must fail before provider dispatch. Reply to a
  secondary number after the primary changes. Simulate a provider window
  rejection and a lost send response without a correlation ID. Verify the
  handoff, preserved draft and disabled retry in the respective states.
  Record first consent, withdraw it, then renew it in Activity. Verify each
  change also takes effect on direct send requests. Deliver a failure before
  the acceptance response and after it. Deliver a delayed `131047` after a
  newer inbound and verify the failed attempt and open composer independently.
- **Provider acceptance** uses a real Business App number and a separate
  customer phone. Verify continued use of the app, capture of inbound text
  and a staff reply from the app, optional history and one Retainer reply
  received in the same chat and shown once in Activity. Verify unbuffered
  signed deliveries and number-scoped lookup for both directions, including
  Business App echoes. Record redacted field-level evidence for a live
  inbound, app echo, history row and asynchronous failure across webhook,
  lookup and list responses. Verify the scope of history consent on reconnect
  before enabling history. Withhold one live callback and recover the message
  by listing in new-only mode. Replay a committed delivery and verify Kapso
  records both original and duplicate as HTTP 200 successes within 10 seconds.
  Inject an unexpected batch and verify rejection. Demonstrate correlation
  after a lost send response before enabling automatic reconciliation for that case.
  Verify the unmatched, ambiguous and group cases produce no CRM content.
