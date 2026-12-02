# WhatsApp Business Coexistence

**Proposed specification · v1**

A workspace connects its existing WhatsApp Business App number through Kapso
and Meta Coexistence. When a customer messages that number, a member opens the
matching Person's Activity timeline, reads the exchange and replies in the
customer's existing chat. Staff can continue using the Business App. Each
message, whichever app sent it, appears once in Retainer.

V1 covers one number per workspace, one-to-one text, optional onboarding
history and member-initiated replies. Templates, scheduled or out-of-window
sends, a shared Retainer sender, provisioned numbers, multiple numbers, media
and sends by agents or routines are outside this release.

## Install and verify the number

1. A workspace admin installs **WhatsApp** in workspace settings. Before
   opening signup, show which chats qualify, which members and agents can read
   them, and that imported conversations are retained on disconnect. Select
   **Sync new messages** by default. Record an explicit choice to import
   eligible onboarding history. Sending starts disabled.
2. Create a setup attempt bound to the installation, workspace, initiating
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
4. In one transaction, claim the verified business number and activate the
   installation's connection generation. Allow one active connection per
   workspace and one claim per canonical business number. A claim held for
   pending cleanup also blocks activation. Store the provider phone-number
   ID for routing.
   If another workspace holds the claim, report that the number is unavailable
   without identifying its owner.

Settings show the verified number, connection state, independent replies
toggle and history progress. A failed or expired signup offers a fresh link.
A lost provider binding moves the connection to **Needs attention**, suspends
imports and sends, and offers reverification. Keep the claim during recovery.

## Admit live messages and history

During setup, prepare an opaque Retainer callback URL and signing secret for
this connection generation. Reuse them when retrying this setup. Register the
verified business number's Kapso webhook for `whatsapp.message.received` and
`whatsapp.message.sent` with buffering disabled. Activate only after the
subscription and signing material are bound. A reconnect gets a fresh URL
and secret. [Extension platform](extensions.md) · [Kapso webhook configuration](https://docs.kapso.ai/api/platform/v1/webhooks/create-webhook.md)

For each delivery, the URL selects the binding. Verify the signature over
the raw body and check the event's business phone-number ID against that
binding. Return the delivery identity and WhatsApp message ID to ingress.
Acknowledge only after the delivery and its sync job are durably recorded.
If an unexpected batch arrives, reject the whole delivery and surface the
subscription configuration error. Supporting batches requires durably queuing
every eligible item before acknowledging the envelope.

The worker fetches the message by ID using the binding's verified provider
phone-number ID. Check the returned message identity, origin, direction and
counterparty, then recheck the generation at commit. Retry transient lookup
failures through the queue. Keep raw callbacks, bodies, credentials and
setup links out of application logs. [Kapso message lookup](https://docs.kapso.ai/api/meta/whatsapp/messages/get-message-by-id.md)

| Input | Import rule | Effect on reply window |
| --- | --- | --- |
| Live customer text | Import using the sender as counterparty. | Advance on qualifying inbound contact. |
| Business App text echo | Import using the recipient as counterparty. | None. |
| Retainer send acceptance or echo | Merge by provider message identity. | None. |
| Onboarding history | Apply both consent checks and the same per-message matching rules. | None. |
| Group, media, delivery receipt or other unsupported content | Exclude from Conversation text. | Only authenticated evidence of qualifying live inbound contact may advance the window. |

Live sync uses verified activation time as its lower bound. Classify
`history_sync` as history even when it arrives on the live webhook. A
new-only connection discards history. Import history only with the workspace's
recorded choice and the business's approval in Meta onboarding. Start within
Meta's deadline and page through the verified number's available history.
Advance the generation's cursor only after all eligible items on that page
have committed. A retry may replay a page. A repeated cursor reports a
stalled import and offers recovery from the last committed checkpoint.
[Meta Coexistence onboarding](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) · [Kapso message listing](https://docs.kapso.ai/api/meta/whatsapp/messages/list-messages.md)

Show the count of distinct eligible history messages imported for this
connection, for example **12 messages imported** or **No eligible messages
received yet**. An empty last page ends that scan. Late history still follows
the same consent, matching and deduplication rules. Report **History complete**
or **Sharing declined** only with explicit provider evidence. A failed import
offers resume while the provider permits it, or explains when new onboarding
is required. Live sync continues independently.

For every message, extract the counterparty's phone from a provider field
documented as a phone number. Convert international digits to international
dialing form and use the same normalization as Retainer's CRM phone
identifiers. Require exactly one distinct, live Person with that identifier
in the workspace at commit time. Skip missing, unmatched or ambiguous
numbers. Never infer a phone from an opaque WhatsApp user ID or create a
Person from a contact or history payload.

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
- Group messages by workspace, business number and counterparty. On the Person
  timeline, include only messages matched to that Person. If a CRM number is
  reassigned, start a separate Person association so the new owner cannot
  inherit the old owner's transcript. Display direction, timestamp and sender
  number. Order by original time with provider message ID as a stable tie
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
if their primary number changes. Refuse if the counterparty no longer resolves
uniquely to the same Person. The composer and server both reject blank text
and messages longer than 4,096 characters.
Require a human workspace member with write access to the Person and access to
the Conversation. Expose no agent tool or routine action for this operation.

At dispatch, recheck the member's authorization, active generation, replies
toggle, unique Person match, recipient opt-in and any opt-out for this
business. Record opt-in evidence and allow the business to record a
withdrawal against the business/recipient pair. A withdrawal blocks replies
until renewed consent is recorded. A CRM match alone establishes no consent.
[WhatsApp Business Messaging Policy](https://business.whatsapp.com/policy)

Track the latest verified qualifying live inbound contact for the connected
business number and recipient using the provider's contact time. A qualifying
customer message or call can open the window even when its content is outside
v1 capture. Ignore future-dated contact times. Use the latest valid timestamp
in this connection across out-of-order events.
Require the current time to be strictly before that timestamp plus 24 hours.
If the window is closed or unknown, disable Send and show **Continue in WhatsApp
Business** with the recipient's number for the manual handoff. Preserve the
draft and report the reason if eligibility changes while composing. If Meta
rejects a send with window-closed error `131047`, apply the same handoff.
Keep Send disabled until fresh qualifying inbound evidence opens the window.
[Meta customer service window](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages#customer-service-windows)

| Send outcome | Server and UI behavior |
| --- | --- |
| Pending | Persist one attempt per workspace and request ID before dispatch. Repeated clicks return its status. Reject reuse with a different member, Conversation or body. |
| Accepted | Persist the provider message ID and append the outbound evidence once. Either the echo or response may arrive first. Show **Accepted** without implying delivery. |
| Failed before acceptance | Keep the draft and show the failure. A deliberate retry starts a new attempt and repeats all checks. |
| Outcome unknown | After a timeout or worker crash around dispatch, preserve the draft and disable retry. Show **Checking send status** only while the server can look up a known message ID or correlate a provider result to an identifier saved before dispatch. Without that evidence, show **Send unconfirmed** and direct the member to check the Business App. An echo with similar text and time may appear on the timeline but cannot resolve the attempt. |

## Disconnect and reconnect

Before confirmation, explain that disconnect stops imports and replies while
existing Conversations retain their normal access and deletion controls.
Serialize disconnect with provider dispatch. Once disconnect takes effect,
queued sends cannot reach Kapso, and queued imports cannot commit. A request
already handed to Kapso may still succeed. Preserve its attempt for outcome
reconciliation without dispatching again. Retire the webhook binding, cancel
pending work and invalidate the generation immediately. Reject late callbacks
to the retired URL.

Persist the old provider resource IDs with a cleanup job scoped to this
generation. Show **Disconnected · provider cleanup pending** while removing
Retainer's webhook and releasing its Kapso number connection. An accepted
teardown request may finish asynchronously. Check provider state before
retrying an uncertain request. Retain the number claim until provider
cleanup is confirmed and retire the cleanup job atomically with releasing
the claim. During that interval, attempts to activate the same number in
any workspace must wait. A stale cleanup job must never act on a newer binding.

Reconnect requires fresh provider verification. A verified same-number
reconnect in the same workspace reuses message and Conversation identities,
starts a fresh live-sync interval and requires a new history choice. Other
workspaces receive neither earlier evidence nor window or consent state.

## Verification and release acceptance

- **Unit tests** cover inbound and outbound counterparty selection, normalized
  phone matching, history consent, unsupported content and the exact 24-hour
  boundary. Reordered callbacks cannot move a window backward or extend it
  from an outbound message. A future timestamp cannot open the window. Cover
  whitespace-only text, 4,096 characters and 4,097 characters.
- **Postgres integration tests** race two number claims, overlapping history
  and live writes, send acceptance and echo, and disconnect against queued
  dispatch and import. Assert one claim, one visible message and isolation
  across workspaces. Exercise stale setup callbacks, duplicate submit,
  uncertain outcomes, deletion and number reassignment. Interrupt a history
  page before its cursor advances and replay it. Deliver late history after an
  empty scan in both history modes. Delay provider cleanup across same- and
  cross-workspace reconnect attempts, then replay the old callback and job.
- **Web tests** cover settings, new-only versus history consent, recovery
  actions, manual handoff and draft retention. Attempt direct sends with a
  revoked role, disabled replies, ambiguous recipient, opt-out and expired or
  unknown window. Each must fail before provider dispatch. Reply to a
  secondary number after the primary changes. Simulate a provider window
  rejection and a lost send response without a correlation ID. Verify the
  handoff, preserved draft and disabled retry in the respective states.
- **Provider acceptance** uses a real Business App number and a separate
  customer phone. Verify continued use of the app, capture of inbound text
  and a staff reply from the app, optional history and one Retainer reply
  received in the same chat and shown once in Activity. Verify unbuffered
  signed deliveries and number-scoped lookup for both directions, including
  Business App echoes. Replay a delivery and inject an unexpected batch to
  verify acknowledgment behavior. Demonstrate correlation after a lost send
  response before enabling automatic reconciliation for that case.
  Verify the unmatched, ambiguous and group cases produce no CRM content.
