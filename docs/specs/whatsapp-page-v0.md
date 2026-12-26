# WhatsApp page, version 0: read-only

Status: **built** 2026-12-26. The live check in §9 is still open.

A page where members, and their agents, read every WhatsApp chat of the
workspace. Nobody writes from it. It is the first part of
[version 1](whatsapp-page.md), which adds replying. What version 0 builds stays
in version 1, and "v1 §" below points to the full rule there.

## 1. In short

- One page lists every chat, on every WhatsApp number the operator assigned to
  the workspace.
- A chat shows what the person wrote and what automations sent, templates
  included.
- Each chat shows whose it is, from the workspace's records.
- An agent can read the same over MCP, REST, the SDK and the CLI.
- An Admin turns the page on.
- Automations answer exactly as they do today.

## 2. What is in and what waits

| Part of version 1 | Version 0 |
| --- | --- |
| Storing every message (v1 §3) | Yes, without delivery reports |
| Who a chat is with (v1 §4) | Yes, without **Create record** |
| The page: list, chat, search, filter (v1 §10) | Yes, without the composer |
| The switch (v1 §9) | Yes. It needs no conversation event type, as nothing is logged |
| Agents (v1 §11) | Reading and the switch |
| Sending, formatting buttons, drafts (v1 §8) | No |
| The 24-hour window and its rules (v1 §5) | No. They limit only sending |
| Logging on the record (v1 §6) | No. It logs what members write |
| **Needs a reply** and **Mark as done** (v1 §7) | No |
| Delivered and read checks (v1 §8) | No |

**Needs a reply** waits because nobody can reply or clear a chat here, so the
list would only grow. Until then, the last message in each row shows who wrote
it, so a chat the automation left unanswered can still be seen.

## 3. Storing messages

Messages are stored in one place, separate from Automations' own tables. The
page could instead read those tables, but they miss messages to a number no
automation answers, and version 1 would replace that work.

| Folder | Layer | Tables |
| --- | --- | --- |
| `whatsapp-channel` | Core | `whatsapp_number_chats`, `whatsapp_number_messages` |
| `whatsapp-chats` | Features | `whatsapp_page`, the switch |

- **A chat** is one workspace number and one contact.
- **A message** has its chat, direction, author, kind (`text`, `template` or
  `attachment`), text, time and, when outgoing, a status. A template keeps its
  filled-in text and the labels of its buttons.
- **Incoming:** the Twilio webhook passes the message to Automations as today,
  and saves a copy. If one fails, the other still happens. Both are safe to
  repeat.
- **Outgoing:** the three places where Automations send, an answer, a template
  in a conversation and an assignment's template, go through one small function
  (`voice-agents/whatsapp-copy.ts`). It sends first, as today, and then gives
  the channel a copy with the result.
- **Saving a copy for the page never stops, delays or repeats an automation's
  message.** If saving fails, the message is still sent, and the page may miss
  it. Saving has a short time limit, and the automation always gets Twilio's
  own result.
- **What callers add,** for the copy only: the workspace, the automation's name,
  their own message ID, so a retry stays one row, and a template's filled-in
  text and button labels. None of it goes to Twilio or `customer-egress`.
- **Stored while the page is off too,** and also when no automation answers.
- **People who hide their phone number** are stored, under the ID WhatsApp
  gives. The webhook refuses them today. Automations still don't answer them.
  Someone whose number is visible is handled by that number, as today, even if
  WhatsApp sends an ID too.
- **The WhatsApp profile name** is stored with the chat. The webhook doesn't
  read it today.
- **Attachments** keep Twilio's reference, not the file.
- **A flood:** past 300 messages an hour from one sender, the chat counts the
  rest and says "About 12 messages weren't saved". The count is approximate, as
  Twilio may deliver a message twice.
- **No history is copied in.** Chats collect from the day storing goes live.
- **Kept apart:** `pnpm lint` stops the channel from importing the page or
  Automations, and Automations from importing the page (v1 §3.2).

### Status of an outgoing message

| Status | The page shows |
| --- | --- |
| `sent` | Nothing extra. Twilio accepted it |
| `failed` | Not sent. Twilio refused it |
| `uncertain` | May not have been sent. Twilio didn't give a clear answer |

The copy is saved once the result is known, so there is no "Sending". A retry by
the automation updates the same row.

**What we accept:** Twilio can accept a message that WhatsApp then doesn't
deliver. Version 0 doesn't show that. The page's help text says that it shows
what was sent, not what arrived. This keeps the hosted sending function
(`customer-egress`) unchanged.

## 4. Who a chat is with

Worked out when read, never stored (v1 §4):

- **One match:** a record of any object with this number in a phone field. The
  chat shows its name, avatar and object. The name opens the record's side
  sheet. Events don't name a chat, only the lists under **Records** do.
- **Several:** all of them.
- **None:** the WhatsApp profile name and the number, if it is visible. Adding
  the number to a record, in the usual way, names the chat at once.

## 5. The page

`/app/whatsapp`, and `/app/whatsapp/:chat` for one chat. **WhatsApp** is in the
sidebar under Chat while the page is on. The
[design board](https://claude.ai/artifact/MTTsaWboEuzyvGbnrF9FTE) shows
version 1. Version 0 is the same without the composer, **Needs a reply**,
**Mark as done** and **Create record**.

- **List:** name, object, last message with its author, and time. Newest first.
  A last message that failed or is uncertain is marked, so the chat doesn't look
  answered. The workspace number shows only when there are several.
- **Search** finds names and numbers. **A filter** lists the objects that have
  a phone field, and **Not in Retainer**.
- **Chat:** messages by day. Each outgoing message names its automation.
  WhatsApp's formatting is shown, and an attachment is a label, such as
  "Photo", with its caption.
- **Long lists and chats** load in parts: more chats when scrolling down, and
  older messages when scrolling up.
- **Where the composer will be,** one line says that the page is read-only.
- **Updates** come from polling while the page is visible. Rows don't move
  under the pointer, and new chats wait behind a "3 new" button (v1 §10).
- **On a phone,** the list and the chat are separate screens.
- **Hebrew** and right to left work as in v1 §10.
- **States:** loading, no chats yet, no match, refresh failed, and page off.

## 6. Access and the switch

- Every member can read every chat, Viewers included.
- An Admin turns the page on in **Settings, Connections, Phone numbers**, when
  a number has WhatsApp. The switch says that everyone in the workspace will
  see the chats.
- An Admin can always turn it off, also after the last number is unassigned.
- Off hides the page and stops reading through agents. Storing continues.
- If the last number is unassigned, its chats stay readable. Another workspace
  that gets the number starts empty.

## 7. Agents

| MCP tool | CLI | Does |
| --- | --- | --- |
| `list_whatsapp_chats` | `retainer whatsapp chats` | Chats with matched records and the last message. Same search and filter as the page, and by record |
| `get_whatsapp_chat` | `retainer whatsapp chat <chat>` | Messages, newest first, with authors and status |
| `get_whatsapp_page` | `retainer whatsapp page` | Whether the page is on, and its numbers |
| `set_whatsapp_page` | `retainer whatsapp page on`, or `off` | Turns the page on or off, for an Admin |

- Both read tools return a limited page of results, with a cursor for the next.
- REST is under `/v1/whatsapp-chats`, and the SDK matches.
- Reading is Ordinary. The switch needs **Can act for me**. An API key can
  read.
- Reading while the page is off returns an error that says so, and who can
  turn it on.
- The guide says that these tools only read, so an agent doesn't promise to
  answer. What people wrote is marked as untrusted text.

## 8. Delivery

1. **The channel** (§3). It goes live first, as chats collect only from then.
2. **The page** (§4 to §7), with MCP, the CLI, the guide and Hebrew.

Version 1 then adds sending, delivery reports, logging on the record and
**Needs a reply**. It adds to these tables and replaces none.

## 9. Done when

- Integration tests against real Postgres cover each way a message is stored:
  a number with an automation, a number without one, a sender with no phone
  number, an attachment, and all three ways an automation sends.
- The same incoming message delivered twice at once leaves one row. An answer
  that Twilio refuses for its rate limit and then accepts leaves one row, as
  sent.
- When saving a copy fails or hangs, an outgoing message is sent exactly once
  and the automation records the same result as without the page. An incoming
  one still reaches the automation.
- Past 300 messages an hour, the chat counts the rest.
- Someone with a visible number and a WhatsApp ID still gets the automation's
  answer.
- Reading a long chat in parts skips and repeats nothing, also when a new
  message arrives meanwhile.
- A chat matches a Patient and a Doctor who share a number, a record added
  later, and nobody.
- A workspace can't read another's chats. A Viewer can read. Only an Admin can
  use the switch, and can turn it off with no number left.
- `pnpm lint` fails on the imports §3 forbids.
- A browser test opens a chat, sees a new message arrive without the list
  moving under the pointer, and does it again in Hebrew on a phone-sized
  screen.
- An agent reads the same chat over MCP and over the CLI.
- **Live:** on a demo workspace, a phone writes, the automation answers, and
  both messages show on the page.
