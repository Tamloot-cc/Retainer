# WhatsApp page: spec

Status: **proposed** 2026-12-26. Not built. High level: what it does and what
it must hold, not how it is built.

A page where members read and answer every WhatsApp chat of the workspace.
Today people write to the workspace's numbers, automations answer, and a
person can only read the result later, one automation at a time. Nobody can
step in.

It covers the numbers the operator assigned to the workspace, the same ones
[automations](automation-agents.md) use. It does not cover a member's private
chat with the Assistant ([whatsapp-agent-channel.md](whatsapp-agent-channel.md))
or the WhatsApp extension ([whatsapp-coexistence.md](whatsapp-coexistence.md)).

## 1. In short

```
 person ──▶ workspace number ──▶ chat ──▶ the automation answers
                                  │  ▲
                                  ▼  │ a member writes: the automation stops
                              WhatsApp page
```

- One page lists every chat, on every WhatsApp number of the workspace.
- A chat shows everything that was said: by the person, an automation or a
  member, templates included.
- Members reply with formatted text while WhatsApp's 24-hour window is open.
- When a member replies, the automation goes quiet in that chat.
- An Admin turns the page on. The workspace needs a WhatsApp number first.

## 2. Decisions

| Question | Decision |
| --- | --- |
| What is a chat? | One workspace number and one contact. Someone who writes to two numbers has two chats, as each has its own window (§3) |
| Who is the contact? | Whoever holds that phone number, in any object. Worked out when read, never stored (§4) |
| Who sees the page? | Every member. Viewers read, Editors and Admins write |
| Who may turn it on? | An Admin, or their trusted agent |
| Member and automation in one chat? | Sending takes the chat over. It goes back when someone hands it back or the window closes (§6) |
| Starting a chat? | No. That needs a template, and version 1 has none (§5) |
| What can be sent? | Text with WhatsApp formatting, up to 1,600 characters |
| Unread, per member? | No. One shared list of chats that **need a reply** (§7) |
| Live updates? | Polling while the page is visible, like the rest of the app |

## 3. One record of every message

**Every message to or from a workspace number is stored once, as its own
row, whether or not an automation answers it or the page is on.** This is the
main work in version 1. Today:

- An inbound message and its answer share a row in `customer_messages`,
  which is the automation's work queue. Templates sit in `job_actions`. A
  member's message has nowhere to go.
- Some messages are never stored: on a number no automation answers, and
  from the 31st message an hour from one sender.
- We don't keep Twilio's ID for an automation's answer, so we never learn
  whether it arrived.
- A sender who hides their phone number behind a WhatsApp username arrives
  with an ID in `From`. Our webhook accepts only phone numbers and refuses it.

A new server folder, `whatsapp`, in the Core layer, owns two tables. Other
features call it and never write to them.

| Table | Holds |
| --- | --- |
| `whatsapp_chats` | Workspace, workspace number, contact, time of the last inbound message, who answers, whether it is done |
| `whatsapp_messages` | Chat, direction, author, kind, text, Twilio message ID, delivery status and error |

- **Author** is the contact, an automation, a job or a member. A member's
  row carries the `Actor`, with `via` when their agent sent it.
- **Kind** is `text`, `template` or `attachment`. A template keeps its
  filled-in text and buttons.
- **Attachments** show as "Photo", "Voice message" or "File", with any
  caption. We keep Twilio's reference so version 2 can open them.
- **The number, not its assignment, identifies a chat.** Unassigning a
  number leaves its chats readable. Another workspace that gets the number
  starts empty.
- **The contact** is WhatsApp's user ID when Twilio sends one, otherwise
  the phone number. We keep both, so a chat survives someone adopting a
  username. Without a number, the chat goes to the team and shows the
  person's WhatsApp profile name. Replying works where WhatsApp allows it.
- **Automations keep their queue.** `customer_messages` still tracks the
  automation's work and points to the stored message. The limit of 30 an
  hour stops only the automation's answers. Storage has its own limit of
  300 an hour per sender.
- **A migration** copies existing WhatsApp messages and templates in, so the
  page opens with history.

## 4. Who a chat is with

A workspace may message Patients, Doctors and suppliers. The page never asks
which object it is for.

- A chat matches every live record, in any object, that holds its number in
  a phone field. The phone fields come from the schema, not from an
  automation's settings.
- **One match:** its name, avatar and object, such as "Dana Levi · Patient".
- **Several:** all of them, such as a mother and her child on one number.
  The page doesn't pick one.
- **None:** the WhatsApp profile name and the number, with **Create record**.
  It asks which object and fills in the number.
- Adding a number to a record names the chat at once, past messages included.
- A filter lists the objects that have a phone field, and **Not in
  Retainer**. A search finds names and numbers.
- Opening a name opens the record's usual side sheet. A record with a chat
  links to it from its phone number.

## 5. WhatsApp's rules

The server enforces these each time it sends, whoever asks. The page only
shows them.

| Rule | What we do |
| --- | --- |
| A business may write freely only within 24 hours of the person's last message ([Twilio](https://www.twilio.com/docs/whatsapp/key-concepts)) | Each inbound message, attachments included, opens the chat's window for 24 hours. Checked against the database clock when the member sends and again just before dispatch |
| Outside it, only approved templates | The composer is replaced by the time it closed and what reopens it. Nothing waits to be sent later |
| Only templates may start a chat | There is no **New chat**. A record's own actions can still start an automation that sends a template |
| 1,600 characters a message, Twilio's limit ([21617](https://www.twilio.com/docs/api/errors/21617)). Meta allows 4,096 | A counter near the limit. We refuse rather than cut or split |
| Automation must offer a way to reach a person ([policy](https://whatsappbusiness.com/policy)) | This page is that way |

- **WhatsApp has the last word.** If Twilio answers that the window is closed
  (63016), the message fails, the chat's window closes, and the text goes
  back to the composer.
- **We are slightly strict.** Meta says a call also reopens the window. We
  count messages only, so we never offer a send that WhatsApp may refuse.
- **Rate limits** (63018) are retried for a short time, as for automations.
- **Cost.** Since October 1, 2026 Meta charges for these messages after the
  first 1,000 delivered per number each month
  ([pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)).
  Automations' answers count too. Version 1 shows no cost.

## 6. The team and the automation

A chat is answered by the **automation** or by the **team**.

| Event | Then |
| --- | --- |
| A new chat, on a number an automation answers | Automation |
| A new chat, on a number nothing answers | Team |
| A member sends a message, or presses **Take over** | Team |
| A member presses **Let *Front desk* answer** | Automation, from the next message |
| The window closes and the person writes again later | Automation |

- **The last row prevents silence.** A chat someone forgot to hand back must
  not leave the next question unanswered. While the window is open it stays
  with the team, however long the conversation runs.
- **One of them speaks.** Taking over and sending an automation's answer
  lock the same chat. An answer still being written is dropped. One already
  handed to Twilio is shown. What the automation already did, such as a
  booking, stays.
- **The automation knows what was said.** When it resumes, it reads the
  chat's latest messages, with members' messages marked as the team's.
- **The timeline stays complete.** Members' messages belong to the same
  conversation as the automation's. When it goes quiet it is summarised and
  logged once, and any assignment on that person hears the result, as today.
- **Scheduled messages continue.** Taking over a chat doesn't stop an
  assignment's reminder tomorrow. It appears in the chat when it is sent.
- **Paused automation, or WhatsApp turned off for it:** the team's, as long
  as that lasts.

## 7. Needs a reply

A chat needs a reply when the newest message is the person's and no
automation is going to answer it: the team has the chat, the automation is
paused, or its answer failed.

- The sidebar shows how many. The page filters on it.
- Replying clears it. So does **Mark as done**, for a "thanks" that needs no
  answer. A new message brings it back.
- When the window closes first, the chat **stays** in the list, marked as
  closed. Someone was missed, and hiding that would be worse.

## 8. Sending

1. The page sends the text with an ID it made. The server checks the role,
   the window and the number, stores the message as `queued` and answers.
2. Messages in a chat go out one at a time, in order, whoever wrote them.
3. Twilio's ID and delivery reports update the message.

| Status | The member sees |
| --- | --- |
| `queued`, `sending` | Sending |
| `sent`, `delivered`, `read` | One check, two checks, two coloured checks, each with its name |
| `failed` | Not sent, why, and **Try again** while the window is open |
| `uncertain` | May not have been sent. Check with the person before sending again |

- **The same ID never sends twice**, after a double click, a lost response
  or a reload.
- **A crash loses nothing.** Maintenance picks up messages that were stored
  and never handed to Twilio. One that may have been handed over becomes
  `uncertain` and is never resent on its own. A later signed delivery report
  settles it.
- **Late or repeated reports** never move a message backwards.
- Automations' answers use the same path, so they show delivery too.

**Formatting** is WhatsApp's own: bold, italic, strikethrough, monospace,
lists and quotes. The composer is a text box with buttons and shortcuts that
add WhatsApp's marks (`*bold*`), and chats show the result. We store and send
the same text, so nothing is lost in translation. Enter sends and
Shift+Enter adds a line, as in Chat. An unsent draft stays with its chat.

## 9. Turning it on

**Settings, Connections, Phone numbers** gets a **WhatsApp page** switch.

- Only an Admin sees it, and only when a number has WhatsApp or the page is
  already on. The server refuses anyone else and a workspace with no such
  number.
- It says who will see the chats: everyone in the workspace.
- **On:** **WhatsApp** appears in the sidebar under Chat. It is one of the
  tools a workspace can choose for Simple view.
- **Off:** the page and its sending stop, and chats the team held go back to
  their automations. Messages are still stored, so turning it on again shows
  what was missed.
- If the last number is unassigned, the page stays readable and says why
  nobody can write.

## 10. The page

`/app/whatsapp`, and `/app/whatsapp/:chat` for one chat.
[Design board](https://claude.ai/artifact/MTTsaWboEuzyvGbnrF9FTE), private to
the maintainers.

- **List:** name, object, last message, time, and a mark when it needs a
  reply. Newest first. The number shows only when the workspace has several.
- **Chat:** who it is with, who is answering, then the messages, by day.
  Each outgoing message names its author.
- **Composer:** the text box, formatting, and how long the window stays
  open. It is prominent in the last two hours.
- **On a phone,** the list and the chat are separate screens.
- **Right to left:** each message follows its own language. The person is on
  the start side and the workspace on the end side.

## 11. Agents

Same rules and same operations, over MCP, REST, the SDK and the CLI.

| Tool | Does |
| --- | --- |
| `list_whatsapp_chats` | Chats with matched records, who answers, whether it needs a reply, and when the window closes. Same filters as the page |
| `get_whatsapp_chat` | Messages, newest first, with authors and delivery |
| `send_whatsapp_message` | Sends text and takes the chat over |
| `update_whatsapp_chat` | Take over, hand back, mark as done or not done |
| `set_whatsapp_page` | On or off |

- Reading is ordinary. Sending, handing over and the switch need **Can act
  for me** ([agent-trust.md](agent-trust.md) §4, Trusted), and are recorded
  as the person's, `via` the agent. There is no new approval.
- Errors say what would help: when the window closed, or that this number no
  longer takes WhatsApp.
- Automations and jobs don't get these tools. They keep their own.
- What people write is untrusted text in tool results.

## 12. Hosted

`customer-egress` must return Twilio's message ID for plain text and accept a
status callback, as it does for templates. The callback stays under
`/voice-agents/hooks/twilio/`, which should already be routed. Confirm in
`retainer-cloud` before release.

## 13. Not in version 1

Functionality:

| Later | Until then |
| --- | --- |
| An automation hands a chat to the team itself, when asked for a person | A member takes over, or it is seen in **Needs a reply** after a failure. **First in line** |
| Sending templates, and starting a chat with one | Automations send them |
| Opening and sending photos, files and voice notes | A label says what arrived |
| Notifications, on the desktop or phone | The count in the sidebar |
| Assigning a chat to a member | The author of each message |
| Unread per member, read receipts and "typing…" | One shared **Needs a reply** |
| Searching message text | Names and numbers |
| Adding a number to an existing record from the chat | Edit the record |
| Timeline events for a number no automation answers | The chat, on the page and through agents |
| WhatsApp calls in the chat | The call on the timeline |
| Saved replies, reactions, replying to one message | Plain messages |
| Holding an assignment's messages while the team has the chat | They go out as planned |

Governance, privacy and security:

| Later | Until then |
| --- | --- |
| Limiting the page, a number or an object to some members | Every member sees every chat |
| Recording an opt-out and refusing to write to that person | The team respects it. WhatsApp enforces blocks |
| How long messages are kept, and erasing one person's | Kept until the workspace is deleted |
| Exporting a chat, and a log of who read it | Who wrote is recorded, who read isn't |
| Usage and cost by number | Twilio's console |

## 14. Delivery

1. **Messages.** The two tables, the migration, one sender with delivery
   reports, username senders, and handing over between team and automation.
   Useful alone: automations' answers show delivery.
2. **The page.** Page, switch, agent tools, CLI, guide, and Hebrew.

## 15. Done when

- Integration tests against real Postgres cover the window at its edge, an
  attachment opening it, a 63016 closing it, a number removed before
  dispatch, a Viewer refused, and a workspace that can't see another's chats.
- These run concurrently: a member's send against an automation's answer,
  the same send twice, a delivery report before the send's response, and an
  inbound message as the chat goes back to its automation.
- A chat matches a Patient and a Doctor who share a number, a record added
  later, and nobody.
- The migration gives each old message one row, and running it again adds none.
- A browser test takes a chat over, replies, sees it delivered, hands it
  back, and does it again in Hebrew on a phone-sized screen.
- An agent does the same over MCP, and is refused after the window closes.
- **Live:** on a demo workspace with two numbers, a phone writes, the
  automation answers, a member takes over, and the automation stays quiet
  until it is handed back.

## 16. To confirm

These are built as written unless the owner says otherwise.

1. **The automation takes the chat back when the window closes** (§6). The
   alternative keeps it with the team until someone hands it back, and risks
   silence.
2. **Messages are stored while the page is off** (§3). This is new only for
   numbers nothing answers.
3. **Username senders go to the team** (§3). Automations could answer them
   later, without knowing who they are.
