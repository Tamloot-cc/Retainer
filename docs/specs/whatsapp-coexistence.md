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
   installation's connection generation. Enforce uniqueness across active
   claims on the workspace and on the canonical business phone number, including
   concurrent completions. Keep the provider phone-number ID for routing.
   If another workspace holds the claim, report that the number is unavailable
   without identifying its owner.

Settings show the verified number, connection state, independent replies
toggle and history progress. A failed or expired signup offers a fresh link.
A lost provider binding moves the connection to **Needs attention**, suspends
imports and sends, and offers reverification. Keep the claim during recovery
until the admin disconnects.

## Admit live messages and history

Use the extension platform's verified webhook ingress and durable work queue.
Verify each notification using the configured Kapso signing method and resolve
its project, customer and business number to a server-owned binding. Carry
the installation and generation into queued work. A successful webhook
acknowledgment means eligible work is durable. Keep raw callbacks, message
bodies, credentials and setup links out of application logs.
[Extension platform](extensions.md)

| Input | Import rule | Effect on reply window |
| --- | --- | --- |
| Live customer text | Import using the sender as counterparty. | Advance on qualifying inbound contact. |
| Business App text echo | Import using the recipient as counterparty. | None. |
| Retainer send acceptance or echo | Merge by provider message identity. | None. |
| Onboarding history | Apply both consent checks and the same per-message matching rules. | None. |
| Group, media, delivery receipt or other unsupported content | Exclude from Conversation text. | Only authenticated evidence of qualifying live inbound contact may advance the window. |

Live sync uses the verified activation time as its lower bound. For new-only
connections discard backfill even if the provider delivers it. For history
imports require both the workspace's recorded choice and the business's
approval in Meta onboarding. Start within Meta's onboarding deadline. Track
the provider request and batch progress separately from live sync. Show
completed, declined, incomplete or failed import according to provider
evidence. Resume outstanding work while the provider permits it. If a new
onboarding is required, explain that in settings. A history failure leaves
a healthy live connection usable.
[Meta Coexistence onboarding and history synchronization](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users)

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
request ID under the member's session. Derive both phone numbers server-side.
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
v1 capture. Use the maximum verified timestamp across out-of-order events.
Require the current time to be strictly before that timestamp plus 24 hours.
If the window is closed or unknown, disable Send and show **Continue in WhatsApp
Business** with the recipient's number for the manual handoff. Preserve the
draft and report the reason if eligibility changes while composing.
[Meta customer service window](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages#customer-service-windows)

| Send outcome | Server and UI behavior |
| --- | --- |
| Pending | Persist one attempt per workspace and request ID before dispatch. Repeated clicks return its status. Reject reuse with a different member, Conversation or body. |
| Accepted | Persist the provider message ID and append the outbound evidence once. Either the echo or response may arrive first. Show **Accepted** without implying delivery. |
| Failed before acceptance | Keep the draft and show the failure. A deliberate retry starts a new attempt and repeats all checks. |
| Outcome unknown | After a timeout or worker crash around dispatch, show **Checking send status**. Reconcile using a provider-supported correlation ID or status lookup. If unresolved, keep retry disabled and show the member how to check the Business App. Matching body text and time cannot establish acceptance or failure. |

## Disconnect and reconnect

Before confirmation, explain that disconnect stops imports and replies while
existing Conversations retain their normal access and deletion controls.
Serialize disconnect with provider dispatch. Once disconnect takes effect,
queued sends cannot reach Kapso, and queued imports cannot commit. A request
already handed to Kapso may still succeed. Preserve its attempt for outcome
reconciliation without dispatching again. Retire the webhook binding, cancel
pending work, invalidate the generation and release the claim. Reject late
callbacks from the retired generation even after the number is connected
elsewhere.

Reconnect requires fresh provider verification. A verified same-number
reconnect in the same workspace reuses message and Conversation identities,
starts a fresh live-sync interval and requires a new history choice. Other
workspaces receive neither earlier evidence nor window or consent state.

## Verification and release acceptance

- **Unit tests** cover inbound and outbound counterparty selection, normalized
  phone matching, history consent, unsupported content and the exact 24-hour
  boundary. Reordered callbacks cannot move a window backward or extend it
  from an outbound message.
- **Postgres integration tests** race two number claims, overlapping history
  and live writes, send acceptance and echo, and disconnect against queued
  dispatch and import. Assert one claim, one visible message and isolation
  across workspaces. Exercise stale setup callbacks, duplicate submit,
  uncertain outcomes, same-number reconnect, deletion and number reassignment.
- **Web tests** cover settings, new-only versus history consent, recovery
  actions, manual handoff and draft retention. Attempt direct sends with a
  revoked role, disabled replies, ambiguous recipient, opt-out and expired or
  unknown window. Each must fail before provider dispatch.
- **Provider acceptance** uses a real Business App number and a separate
  customer phone. Verify continued use of the app, capture of inbound text
  and a staff reply from the app, optional history and one Retainer reply
  received in the same chat and shown once in Activity. Confirm Kapso supplies
  authenticated app echoes, history progress, stable message IDs and
  generation-specific routing evidence for the configured integration.
  Verify the unmatched, ambiguous and group cases produce no CRM content.
