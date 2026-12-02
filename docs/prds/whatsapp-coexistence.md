# WhatsApp extension v1

## Overview

Connect a workspace’s existing WhatsApp Business number to Retainer through Meta’s official Coexistence flow. Staff can keep using the WhatsApp Business App while Retainer shows eligible conversations on Person records. Authorized workspace members can send plain-text replies from Retainer during WhatsApp’s 24-hour customer service window.

**Success scenario:** A customer messages the business on WhatsApp. The message appears on the matching Person in Retainer. A team member replies from Retainer using the business’s existing number. The customer receives the reply in the same WhatsApp chat, and the team sees one copy of the reply in Retainer.

## Workspace setup

- A workspace admin installs **WhatsApp** and manages it from workspace settings. V1 supports one connected business number per workspace. Use Kapso to run Meta’s Coexistence signup and access the official WhatsApp API.
- The admin starts setup. A person authorized to connect the business’s WhatsApp account completes signup. Retainer verifies the returned number belongs to the setup attempt before enabling sync. A number can have only one active workspace connection in Retainer in v1.
- Before connecting, explain which messages Retainer will import, who can access them under workspace permissions, and what happens on disconnect. Offer **Sync new messages** by default and an explicit option to import eligible history available during onboarding.
- Conversation sync starts after the connection is verified. The admin can enable or disable sending independently. Show the connected number, connection status, history import status if requested, and whether replies are enabled. Give the admin a recovery action if signup fails, the connection needs attention, or history import fails.

## Conversation sync

- Capture supported one-to-one text messages in both directions, including new messages sent by staff in the WhatsApp Business App. Use the same matching rules for live messages and optional history. Import available history only within the provider’s onboarding limits and with the business’s consent.
- Identify the counterparty and normalize their phone number to the same format used for matching CRM phone numbers. Attach the message only when the number resolves to exactly one existing Person in that workspace. Skip messages with missing, unmatched, or ambiguous phone numbers. Group chats and unsupported message types are excluded from v1 capture.
- Show messages on the Person’s Activity timeline using Retainer’s existing [Conversation model](../specs/conversations-and-activity.md). Keep messages for the same connected number and counterparty together. Show direction, original timestamp, and which business number was used. Existing record access controls apply to members and agents reading the conversation.
- Deduplicate overlapping history, live events, and send confirmations by provider message identity within the workspace’s verified business number. Order messages by their original timestamps. Keep imported content and provider credentials out of application logs.

## Sending replies

- On an eligible WhatsApp conversation, an authorized member can compose and send a plain-text reply. Show the business number the reply will come from and the recipient’s number. The member chooses **Send**.
- Recheck the member’s access, the workspace’s sending setting, the active connection, the recipient match, and the customer service window at send time. The window is specific to the business number and recipient and is measured from their latest qualifying inbound contact as defined by Meta. A historical message from before onboarding does not open a window. Honor recipient opt-outs and WhatsApp’s recipient consent requirements for the connected business.
- When the window is closed or Retainer cannot establish that it is open, disable sending and show **Continue in WhatsApp Business**. Staff can continue manually from their existing chat in the Business App.
- Show whether WhatsApp accepted the reply or the send failed. Keep the draft available on failure. When the outcome is uncertain, show that state and reconcile it before offering a retry that could send a duplicate. Add the accepted message to the Conversation and merge any later provider echo into the same entry.

## Disconnect and reconnect

- An admin can disconnect from settings. Stop future imports and sends for that connection, including queued work that has yet to reach the provider. Keep imported conversations subject to Retainer’s existing access and deletion controls. Explain this behavior before confirming disconnection.
- If the business reconnects, verify the new connection before resuming. Reconnecting the same number to the same workspace must preserve existing conversation history without duplicating prior messages.

## Later releases

- Template creation and submission, scheduled notifications, and business-initiated messaging outside the customer service window.
- Retainer’s shared sender, newly provisioned business numbers, and support for multiple numbers per workspace.
- Media import and sending, as well as sending from agents or routines.

## Release acceptance

1. An admin can connect a real WhatsApp Business App number and still send and receive messages in the app.
2. A new inbound text and a reply sent from the Business App appear on the correct Person. A number shared by two People, an unmatched number, and a group message produce no imported message.
3. A workspace that chooses new messages only gets no backfill. A workspace that opts in sees eligible history. Replays and overlap with live sync produce one copy of each message.
4. An authorized member can reply from Retainer within the window. The recipient receives the reply in the existing chat and Retainer shows it once. Expired windows, disabled sending, opt-outs, and unauthorized members are rejected by the server.
5. Disconnect stops sync and sending, including queued work. Another workspace cannot attach the same active number or read its messages.

## References

- [Meta Coexistence onboarding](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users)
- [Meta customer service window](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages#customer-service-windows)
- [WhatsApp Business Messaging Policy](https://business.whatsapp.com/policy)
- [Kapso setup links](https://docs.kapso.ai/docs/platform/setup-links/create-and-configure)
