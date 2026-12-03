# Chat with the workspace agent on WhatsApp

**Proposed v1.** A signed-in Retainer member can link their WhatsApp account and message one Retainer-owned business number. “What did we promise Acme last week?” uses the same Mastra agent, CRM tools and access rules as the member's web chat. “Log that I called them today” writes with the usual Retainer agent attribution. The member can open the conversation in Retainer.

The [WhatsApp Coexistence extension](whatsapp-coexistence.md) connects a workspace's business number so staff can talk to customers. This feature is a personal chat client. Its number, credentials, webhook and conversations belong to the agent channel. Members' DMs stay in private chat history and do not enter customer timelines unless a member asks the agent to log something.

## Link a phone and choose a workspace

1. In the web app, the member chooses **Connect WhatsApp** for their current workspace. Retainer shows the workspace name, explains that this phone can act with their agent permissions, and offers a link or QR code that opens a DM to Retainer with a single-use challenge prefilled.
2. The member sends the message. Retainer verifies the provider signature and receiving number, then binds the challenge to the provider's authenticated sender identifier. The challenge is random, stored as a digest, expires after ten minutes and belongs to the initiating member, workspace and signed-in session. Consume it once under a lock. Pairing messages never enter the model's context.
3. Back in that browser session, the member confirms the detected account and workspace. Show enough of the phone number to recognize it. Recheck membership, challenge expiry and sender uniqueness at confirmation. Only then activate the link and send “Connected to Acme. What would you like to do?” A sender already linked to another member must be disconnected by its owner before it can be linked again.
4. One sender has one active member and workspace at a time. The member can switch workspaces or disconnect in web settings. Switching requires current access to the destination and an explicit confirmation naming it. Start a new binding generation, acknowledge the switch in WhatsApp and use that workspace's private thread. Tell the member that earlier messages remain visible in their WhatsApp DM.

An unlinked sender gets a generic instruction to connect through Retainer. Rate-limit pairing and setup replies. Names, phone numbers typed in a message, forwarded messages and CRM contact matches confer no access.

## One agent, multiple entry points

Use the Chat SDK's Kapso adapter for the first implementation. Kapso already provides Retainer's WhatsApp transport and publishes a DM handler with signed webhooks and replies. The direct Meta option is Vercel's WhatsApp Business Cloud adapter. Mastra supports Chat SDK channels. Retainer's current agent runtime exposes a custom HTTP handler that claims a turn before calling `runTurn`, so attaching the adapter to an agent constructor alone would skip required application work. [Kapso adapter](https://chat-sdk.dev/adapters/vendor-official/kapso) · [Chat SDK adapters](https://chat-sdk.dev/adapters) · [Mastra Channels](https://mastra.ai/blog/introducing-channels)

| Component | Responsibility |
| --- | --- |
| WhatsApp ingress | Verify the signed event for the configured Retainer number. Recognize pairing messages and ordinary inbound text DMs. Ignore outbound echoes and status callbacks as chat input. Persist accepted work before acknowledging delivery. |
| Retainer API | Resolve the verified sender to the active link, member, workspace and private chat. Claim a person-owned turn with current access. Only trusted internal dispatch can claim from a stored channel message. |
| Agent runtime | Pass that claim and the member's text through the existing `runTurn`. Use the usual Mastra history, pinned tools, limits, cancellation, usage accounting and tool authorization. |
| WhatsApp delivery | Send the visible assistant answer for this turn back to its verified sender. Send plain text and authenticated web links for rich results. Keep tool payloads, traces and intermediate model output inside Retainer. |

Share the claim and execution logic with the [web handler](../../packages/agent/src/app.ts). A future Slack or iMessage adapter can supply its own verified sender, conversation and message IDs to this boundary. Each platform still needs its own account-linking rules and reply formatting.

### Session and tool behavior

- Create a normal private agent chat on the first accepted DM, then reuse it for the same member and workspace. Label it **WhatsApp** in web history. Web and WhatsApp turns in that chat share history and the existing one-running-turn rule. Only turns originating from WhatsApp trigger a WhatsApp reply. Deleting the chat cancels pending work for it. The next fresh DM starts a fresh chat.
- Add `whatsapp` to the stored chat-client values and runtime context. Keep provider identity and chat selection server-controlled. Pin the same eligible tools as a web chat, including the member's eligible connected tools. Today both tool selection and prompt instructions branch on client type. Give WhatsApp the web client's tool capabilities and its own text-oriented presentation instructions. [Session creation](../../packages/server/src/agent-sessions/service.ts) · [Tool selection](../../packages/server/src/agent-sessions/tools.ts) · [Chat context](../../packages/server/src/agent-sessions/context.ts)
- A prepared build, routine run or enrollment that requires a web control gets a short summary and a link to its review surface. The usual signed-in review action executes it. Ordinary CRM writes follow existing chat rules. Every write uses the agent actor derived from the claimed credential and current member permissions. [Workspace agent](agent.md) · [Routines in chat](routines-in-chat.md)

## Receiving, executing and replying

The webhook and agent run have different lifetimes. Persist work in Postgres and dispatch through a worker that can finish on both hosted Lambda and Compose. Return the provider's success response after durable acceptance. If persistence fails, let the provider retry.

1. **Receive once.** Uniquely identify incoming messages by provider, receiving number and provider message ID. In one transaction, reserve the message and capture its link generation and destination. Reject stale events predating activation of the current binding, including delayed first deliveries after a workspace switch. Ignore duplicates even after unlinking. Group chats, attachments and voice messages are outside text v1. A linked sender who sends unsupported content gets a short text prompt.
2. **Claim once.** Process accepted messages in receipt order per linked chat. Recheck the link generation, workspace access and chat ownership when claiming. Associate the inbox item with its turn atomically with the claim. If a web turn is active, queue the DM. A competing worker or a retry after a crash observes the existing turn and its outcome. A failed or timed-out turn follows the existing agent failure semantics. Never start a replacement turn automatically for the same message.
3. **Deliver the saved outcome.** Track delivery separately from turn execution. Recover the visible answer by the specific turn and message IDs. Split long answers into ordered parts, tracking acceptance per part. Retry known pre-acceptance failures within the WhatsApp customer-service window. If acceptance is uncertain, reconcile with provider evidence when available and otherwise mark delivery unconfirmed. The answer remains available in web history. Expiry of the reply window ends automatic delivery. V1 is user-initiated and uses no proactive templates.
4. **Revoke promptly.** Disconnect, switch or membership removal fences the old generation. Cancel its active channel turn, suppress pending replies and discard queued input. Check access and generation again immediately before sending CRM content. A role change takes effect through normal tool authorization. If access was reduced during a turn, suppress its pending answer. Provider-accepted messages can remain on the recipient's device.

Keep credentials server-side and restrict provider access to ingress and delivery. Clear transient message bodies after processing. Retain only opaque deduplication and delivery metadata for the provider retry horizon. Chat deletion and workspace purge erase queued bodies and unsent answers along with the normal chat content. Operational logs contain identifiers, timings and outcomes only.

## Delivery and acceptance

Start with a dedicated Kapso test number. Verify signed DM delivery, stable sender and message IDs, delayed redelivery, response-window enforcement and outbound acceptance reporting with the chosen adapter version. Confirm provider eligibility for the CRM-agent use case in the intended markets before enabling the hosted number. Hosted configuration belongs in retainer-cloud. A self-hosted operator can configure a dedicated number and secrets in Compose. Show the connection action only when the deployment has configured the channel.

Use real Postgres for integration tests, signed provider fixtures for ingress and a live number for the end-to-end check. Release acceptance requires the following outcomes.

- Two members message the same number. Each sees only their workspace data, personal chat history and eligible connected tools. An invalid signature, wrong destination, expired code or replayed confirmation grants no access.
- A linked member reads a CRM record and logs a call. Web history shows both turns, the activity has the expected agent actor, and a read-only member's write is refused. A draft that needs review opens the correct authenticated web surface.
- Concurrent copies of a webhook produce one claimed turn. A crash after the CRM write or after provider acceptance never reruns the turn. Two quick DMs and a simultaneous web turn retain distinct inputs, answers and delivery destinations.
- Race two confirmations, switch workspaces with a DM queued, revoke membership during a run, and delete the chat with a reply pending. No queued work crosses into the new workspace and no stale reply is dispatched after revocation. A delayed event from the prior binding cannot recreate the deleted work.
- An outbound timeout or expired reply window leaves the completed answer readable in Retainer. Provider echoes never start an agent turn.
