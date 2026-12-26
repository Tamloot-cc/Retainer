# WhatsApp page: spec

Status: **proposed** 2026-12-26, revised the same day: the page and Automations
don't depend on each other, and the feature stays out of existing code (§3.2).
Only §6.2 is built. High level: what it does and what it must hold. It says how
to build it only where that keeps the feature separate.

A page where members read and answer every WhatsApp chat of the workspace.
Today people write to the workspace's numbers, automations answer, and a
person can only read the result later, one automation at a time. Nobody can
write.

It covers the numbers the operator assigned to the workspace, the same ones
[automations](automation-agents.md) use. It does not cover a member's private
chat with the Assistant ([whatsapp-agent-channel.md](whatsapp-agent-channel.md))
or the WhatsApp extension ([whatsapp-coexistence.md](whatsapp-coexistence.md)).

## 1. In short

```
              WhatsApp channel: stores, sends, enforces WhatsApp's rules
                 ▲                                      ▲
                 │                                      │
           WhatsApp page                           Automations
      people, and their agents                          │
                 │                                      │
                 └── logs what was said ──▶ record ◀── reads
```

- One page lists every chat, on every WhatsApp number of the workspace.
- A chat shows everything that was said: by the person, an automation or a
  member, templates included.
- Members reply with formatted text while WhatsApp's 24-hour window is open.
- The page logs what members write on the person's record. An automation reads
  it there, as it reads any event, and decides for itself what to do.
- An agent can do all of it too, over MCP and the CLI.
- An Admin turns the page on. The workspace needs a WhatsApp number first.

## 2. Decisions

| Question | Decision |
| --- | --- |
| What is a chat? | One workspace number and one contact. Someone who writes to two numbers has two chats, as each has its own window (§3) |
| Who is the contact? | Whoever holds that phone number, in any object. Worked out when read, never stored (§4) |
| Who sees the page? | Every member. Viewers read, Editors and Admins write |
| Who may turn it on? | An Admin, or their trusted agent |
| Member and automation in one chat? | Neither controls the other. They meet on the person's record (§6) |
| Agents? | Everything a member can do, over MCP, REST, the SDK and the CLI (§11) |
| Starting a chat? | No. That needs a template, and version 1 has none (§5) |
| What can be sent? | Text with WhatsApp formatting, up to 1,600 characters |
| Where does the code live? | Two new folders, the channel and the page. Existing code gets small edits only (§3.2) |
| Unread, per member? | No. One shared list of chats that **need a reply** (§7) |
| Live updates? | Polling while the page is visible, like the rest of the app |

## 3. One record of every message

**Every message to or from a workspace number is stored once, as its own
row, whether or not an automation answers it or the page is on.** The one
exception is a flood from a single sender, which the chat shows. This is the
main work in version 1. Today most messages are stored, but not all, and not
in a form a page can use:

- **Stored:** a message to a number a published automation answers, with its
  answer in the same row of `customer_messages`, the automation's work queue.
  A template an assignment sends sits in `job_actions`, and one an agent sends
  during a conversation in `customer_action_calls`. A member's message has
  nowhere to go.
- **Not stored:** a message to a number no published automation answers, and
  from the 31st message an hour from one sender.
- **Refused:** a sender who hides their phone number behind a WhatsApp
  username. Twilio puts an ID in `From`, and our webhook accepts only phone
  numbers.
- **Not known:** whether an automation's answer arrived, or a template sent
  during a conversation. We don't keep Twilio's ID for them.

### 3.1 Two parts

| Folder | Layer | Owns | Does |
| --- | --- | --- | --- |
| `whatsapp-channel` | Core | `whatsapp_number_chats`, `whatsapp_number_messages` | Receives, stores and sends, and enforces WhatsApp's rules. Knows neither the page nor Automations |
| `whatsapp-chats` | Features | `whatsapp_page`, `whatsapp_page_chats` | The page: its switch, who a chat is with, what needs a reply, what is done, and logging on the record |

Nothing else writes to these tables. The names avoid `whatsapp_messages` and
`/v1/whatsapp`, which belong to the WhatsApp extension. The REST routes are
under `/v1/whatsapp-chats`.

| Table | Holds |
| --- | --- |
| `whatsapp_number_chats` | Workspace, workspace number, contact, time of the last inbound message, how many messages weren't stored |
| `whatsapp_number_messages` | Chat, direction, author, kind, text, Twilio message ID, delivery status and error |
| `whatsapp_page` | Whether the page is on, and who changed it |
| `whatsapp_page_chats` | Up to which message the chat is done, and the event of its current sitting (§6) |

- **Author** is the contact or an `Actor`: a member, or an agent such as an
  automation. A member's row has `via` when their agent sent it.
- **Kind** is `text`, `template` or `attachment`. A template keeps its
  filled-in text and buttons.
- **Attachments** show as "Photo", "Voice message" or "File", with any
  caption. We keep Twilio's reference so version 2 can open them here. An
  automation's agent already sees photos and PDFs (§6.2).
- **The number, not its assignment, identifies a chat.** Unassigning a
  number leaves its chats readable. Another workspace that gets the number
  starts empty.
- **The contact** is the address WhatsApp gives us: a phone number, or the ID
  of someone who hides theirs. A chat with an ID shows the person's WhatsApp
  profile name, matches no record, and is answered from the page. Automations
  keep working with phone numbers only.
- **Automations keep their queue.** `customer_messages` still tracks the
  automation's work. The limit of 30 an hour stops only the automation's
  answers.
- **Storage has its own limit** of 300 messages an hour from one sender. Past
  it, the chat counts the messages and says "12 more messages weren't saved".
  They still open the window and still need a reply.
- **No history is copied in.** The channel goes live before the page, so chats
  collect from then on. Older messages stay in the automation's conversations
  and on the timeline.

### 3.2 Staying out of existing code

Both folders can be changed, or removed, without rewriting Automations.

- **Incoming:** the Twilio webhook makes one new call. It stores the message in
  the channel, then passes it to Automations as today. Both are safe to
  repeat, so when Twilio delivers a message again, whichever step failed is
  completed.
- **Outgoing:** Automations already send through two functions they are given,
  one for text (`CustomerMessageSender`) and one for templates
  (`WhatsAppProvider`). Where each process starts, the channel wraps both. The
  wrapped function stores the message, sends it and keeps the result, so all
  three of today's ways to send are covered.
- **What the callers add** is the workspace, the author and their own ID for
  the message, so a retry stays one row. Their queues, limits and retries stay
  as they are. The text sender starts returning Twilio's message ID.
- **Twilio's code stays where it is.** The channel is given it at startup, as
  Core can't import `voice-agents`.
- **Logging:** the page gives the channel a function, also at startup. The
  channel runs it in the transaction that records Twilio's acceptance of a
  member's message, without knowing what it does (§6).
- **`pnpm lint` keeps it so.** The layers already stop the channel from
  importing the page or Automations. A new rule in `check-layers.mjs` lets only
  the Interfaces and Entry layers import `whatsapp-chats`, as Automations sits
  above it and could otherwise.
- **Shared files get small additions:** the database schema, the app's routes,
  MCP tools and guide, the SDK, the CLI, the sidebar and command menu, the
  phone numbers settings, and translations. The first Pages PR (#493) is the
  model.

Only the check in §6.1 changes how an automation answers, so it has its own
small PR.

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
  It asks which object and fills in the number, and links what members already
  wrote in the chat to the new record (§6).
- Adding a number to a record names the chat at once, past messages included.
- A filter lists the objects that have a phone field, and **Not in
  Retainer**. A search finds names and numbers.
- Opening a name opens the record's usual side sheet.

## 5. WhatsApp's rules

The server enforces these each time it sends, whoever asks. The page only
shows them.

| Rule | What we do |
| --- | --- |
| A business may write freely only within 24 hours of the person's last message ([Twilio](https://www.twilio.com/docs/whatsapp/key-concepts)) | Each inbound message, attachments included, opens the chat's window for 24 hours. Checked against the database clock when the member sends and again just before dispatch |
| Outside it, only approved templates | The composer is replaced by the time it closed and what reopens it. Nothing waits to be sent later |
| Only templates may start a chat | There is no **New chat**. Automations can still send templates, inside the window or after it, and the chat shows them |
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

## 6. The record is where they meet

The page and Automations never call each other, and neither stores anything
about the other. There is no taking over and no handing back.

**What members write becomes an event on the person's record**, as soon as
Twilio accepts it. The page logs it through `memory`, like any other event.

- **One event per sitting, not per message.** The first message a member sends
  creates it, and later ones update it, until an hour passes in which nobody
  wrote. An automation reads only a person's last eight events, so an event per
  message would push out everything else.
- It holds what members wrote and, each time, what the person wrote since the
  last message sent to them. So the record holds both sides, also on a number
  no automation answers. **Mark as done** adds whatever came after the last
  reply.
- **The summary** starts with who wrote, such as "Maya, from the team, on
  WhatsApp: …", and keeps the latest messages within the 1,000 characters an
  automation reads. The event's full text has the whole sitting. An automation
  reads an event's date and summary, not its author.
- It has the workspace's conversation event type, the medium `message`, and
  the member as the author of what they added.
- The text is built from the channel's messages each time, so a retry adds
  nothing twice.
- It goes on every record the chat matches. With no match, it keeps only the
  number.
- An automation's own conversation stays its own event, as today.
- A failed message isn't logged. A problem with logging never blocks or
  repeats a send. The page's maintenance logs it later.

**An automation picks it up as it does any event.** Reading it needs nothing
new:

- Before each answer it reads the latest events on the person's records, so
  the next time the person writes, it knows what the team said.
- An assignment that listens for conversations is woken by it, and one can
  start from it. This happens once a sitting, when the event is created.

### 6.1 When both could answer

The automation decides whether an answer is needed (§6.2), and the channel
checks once more just before sending.

**The check covers a member who replies while the automation is still
writing.**

1. When the automation starts on a message, it notes the newest message in
   the chat, then reads the record. Only messages Twilio already accepted
   count, so one still on its way is new. Those are on the record, as
   acceptance and logging are saved together.
2. It hands its answer to the channel with that note.
3. If anyone has sent the person something since, the channel refuses the
   answer. It doesn't say or know who. The person writing again is no reason
   to refuse.
4. The automation reads the record again and decides again, within its usual
   three attempts. After that the chat stays in **Needs a reply**.

If the automation has already done something, such as booking a visit, its
answer is sent anyway. The person needs to know, and the action must not run
twice. The check is for answers only. Templates and an assignment's planned
messages go out as planned.

### 6.2 The update in Automations

Its own PR, useful without this page and with no mention of it. Built on
2026-12-26 (#541). The check of §6.1 needs the channel, and comes last (§14).

- **No answer needed** becomes a result of a WhatsApp message, next to an
  answer and a failure. The agent chooses it on purpose and gives a short
  reason. A model that just returns no text has still failed, and is tried
  again.
- **Nothing is sent**, and the message is settled: not retried, and not
  counted as failed. The conversation shows "No answer needed" with the
  reason, so an Admin can see why. The typed preview shows it too.
- **After an action with an effect it must answer.** Booking a visit in
  silence is not an option.
- **The agent sees photos and PDFs.** They go to the model with the message,
  and it answers or doesn't. Before, every attachment got a fixed "I can read
  text here", even when a member had just asked for the photo.
  - It also gets the latest files sent before the message in the same
    conversation, four in all, because people often send a photo and then ask
    about it. It sees a file as far back as it sees the text, the last 24
    lines.
  - Images up to 7 MB (JPEG, PNG, WebP, GIF) and PDFs up to 16 MB.
  - Of a voice note, a video, a Word or Excel file, or a file that can't be
    opened, the agent knows only that it came, with its caption. It can ask
    for the content in writing.
  - We store Twilio's reference and the type, never the file. The server
    trades the reference for Twilio's temporary address, and the agent runtime
    downloads from there, without our Twilio credentials.
- **A default rule** joins the prompt every WhatsApp agent shares, so nobody
  has to edit an automation:

  > If someone from the team wrote to this person recently, and the new
  > message continues that conversation, don't answer. If it is a new question
  > you can handle, answer it. If no answer is needed, such as after a
  > "thanks", don't answer.

- **A workspace's own instructions win** over the default rule, for example
  to answer always, or never once the team has stepped in.

| Maya asked Dana about her cream. Dana writes | The automation |
| --- | --- |
| "It's called X", or a photo of it | Doesn't answer. The chat waits for Maya |
| "Are you open on Friday?" | Answers |

### 6.3 What we accept

- The rule relies on the model's judgment. It will sometimes answer when it
  shouldn't. A wrong silence stays in **Needs a reply**.
- A "thanks" that got no answer stays there too, until someone presses **Mark
  as done**. Better a chat too many in the list than one missed.
- There is no lock and no fixed pause after a member writes. A pause would
  also block simple questions. If wrong answers prove common, it can become an
  optional setting (§13).
- An assignment woken by a sitting reads what was said by the time it runs. It
  isn't woken again for later messages of the same sitting.
- If logging fails, an automation may answer without knowing what the member
  just said, until maintenance logs it.
- An automation reads events on records. It doesn't learn what was said to a
  number that matches no record, so there both may answer.

## 7. Needs a reply

A chat needs a reply when its newest message is the person's and nobody has
marked it as done.

- Any reply clears it, whoever sent it. So does **Mark as done**, for a
  "thanks" that needs no answer. A new message brings it back.
- **Undo** returns a chat marked as done to the list. What was logged stays on
  the record, as it was still said, and marking again doesn't log it twice.
- So what an automation answers is gone within seconds, and what it left
  alone, or failed to answer, stays for the team. The page doesn't need to
  know which.
- The sidebar shows how many. The page filters on it.
- When the window closes first, the chat **stays** in the list, marked as
  closed. Someone was missed, and hiding that would be worse.

## 8. Sending

1. The page sends the text with an ID it made. The server checks the role,
   the window and the number, stores the message as `queued` and answers.
2. Messages in a chat go out one at a time, in order, whoever wrote them.
3. Twilio's ID and delivery reports update the message. Once Twilio accepts
   it, the page logs it on the record (§6).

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
- Automations' messages show delivery too, as the channel wraps their senders
  (§3.2). An assignment's template keeps its own delivery report, which is
  passed on to the channel.

**Formatting** is WhatsApp's own: bold, italic, strikethrough, monospace,
lists and quotes. The composer is a text box with buttons and shortcuts that
add WhatsApp's marks (`*bold*`), and chats show the result. We store and send
the same text, so nothing is lost in translation. Enter sends and
Shift+Enter adds a line, as in Chat, and ⌘/Ctrl+Enter sends too. An unsent
draft stays with its chat.

## 9. Turning it on

**Settings, Connections, Phone numbers** gets a **WhatsApp page** switch.

- Only an Admin sees it, and only when a number has WhatsApp or the page is
  already on. The server refuses anyone else and a workspace with no such
  number.
- It needs the workspace's conversation event type, so chats have somewhere
  to be logged. Without one, it says how to choose it.
- It says who will see the chats, everyone in the workspace, and that answers
  are saved on the person's record.
- **On:** **WhatsApp** appears in the sidebar under Chat. It is one of the
  tools a workspace can choose for Simple view.
- **Off:** the page and its sending stop, for agents too. Messages are still
  stored, so turning it on again shows what was missed. Automations notice
  nothing either way.
- If the last number is unassigned, the page stays readable and says why
  nobody can write.

## 10. The page

`/app/whatsapp`, and `/app/whatsapp/:chat` for one chat.
[Design board](https://claude.ai/artifact/MTTsaWboEuzyvGbnrF9FTE), private to
the maintainers.

- **List:** name, object, last message, time, and a mark when it needs a
  reply. Newest first. The number shows only when the workspace has several.
- **Chat:** who it is with, then the messages, by day. Each outgoing message
  names its author.
- **Composer:** the text box, formatting, and how long the window stays
  open. It is prominent in the last two hours.
- **On a phone,** the list and the chat are separate screens.
- **Nothing moves under the pointer.** Polling updates rows in place. While
  someone is using the list, new chats wait behind a "3 new" button at its top
  instead of reordering it. Reading and typing are never interrupted.
- **An answered chat stays open.** Under the **Needs a reply** filter, it
  leaves the list only when the member opens another one.
- **Viewers** see the list and the chats, without the composer, **Mark as
  done** or **Create record**.
- **Right to left:** each message follows its own language. The person is on
  the start side and the workspace on the end side.

| State | What the page shows |
| --- | --- |
| Loading | Placeholders where chats will appear |
| No chats yet | The workspace's WhatsApp numbers, and that chats appear when someone writes to them |
| No match | That nothing matches, and a way to clear the search or filter |
| Nobody waits for a reply | A short all-clear, and a way to all chats |
| Refresh failed | The chats already loaded, that they may be out of date, and **Try again** |
| Page is off, from an old link | That it is off. An Admin gets a link to the switch |

## 11. Agents

**An agent can do everything a member can do on the page.** MCP, REST, the SDK
and the CLI run the same operations, with the same rules, and version 1 isn't
done without them.

| MCP tool | CLI | Does |
| --- | --- | --- |
| `list_whatsapp_chats` | `retainer whatsapp chats` | Chats with matched records, whether each needs a reply, and when its window closes. Same filters and search as the page |
| `get_whatsapp_chat` | `retainer whatsapp chat <chat>` | Messages, newest first, with authors and delivery |
| `send_whatsapp_message` | `retainer whatsapp send <chat> --text "…"` | Sends formatted text |
| `update_whatsapp_chat` | `retainer whatsapp done <chat>`, with `--undo` | Marks a chat as done, or not done |
| `set_whatsapp_page` | `retainer whatsapp page on`, or `off` | Turns the page on or off |

- Reading and marking are Ordinary ([agent-trust.md](agent-trust.md) §4), as a
  mark can be undone and stays in the workspace. Sending and the switch need
  **Can act for me**, and are recorded as the person's, `via` the agent. There
  is no new approval.
- In accounts mode an API key can read and mark, but not send, as no person
  stands behind it.
- `send` takes an ID for the message, so a retry never sends twice. The CLI
  makes one, and prints the message's status and ID.
- A chat can be found by record, by number or by its ID, so "answer Dana on
  WhatsApp" takes two calls.
- Errors say what would help: when the window closed, that the page is off
  and who can turn it on, or that this number no longer takes WhatsApp.
- The MCP guide, the CLI's help and the Retainer plugin's skill explain it.
- What people write is untrusted text in tool results.

Automations don't get these tools. They have their own way to answer and to
send templates.

## 12. Hosted

`customer-egress` must return Twilio's message ID for plain text and accept a
status callback, as it does for templates. The callback stays under
`/voice-agents/hooks/twilio/`, which should already be routed. Confirm in
`retainer-cloud` before release.

## 13. Not in version 1

Functionality:

| Later | Until then |
| --- | --- |
| Sending templates, and starting a chat with one | Automations send them |
| Opening and sending photos, files and voice notes | A label says what arrived |
| Notifications, on the desktop or phone | The count in the sidebar |
| Assigning a chat to a member | The author of each message |
| Unread per member, read receipts and "typing…" | One shared **Needs a reply** |
| Searching message text | Names and numbers |
| Adding a number to an existing record from the chat | Edit the record |
| Opening a chat from a record's phone number | Search the page for the name |
| Messages from before the channel went live | The automation's conversations and the timeline |
| A timeline event for a message nobody answers | The chat, on the page and through agents |
| Automations answering people who hide their number, and joining their chat to an earlier one with the number | The team answers from the page |
| A fixed pause for an automation after a member writes | It judges each message (§6.2) |
| WhatsApp calls in the chat | The call on the timeline |
| Saved replies, reactions, replying to one message | Plain messages |

Governance, privacy and security:

| Later | Until then |
| --- | --- |
| Limiting the page, a number or an object to some members | Every member sees every chat |
| Recording an opt-out and refusing to write to that person | The team respects it. WhatsApp enforces blocks |
| How long messages are kept, and erasing one person's | Kept until the workspace is deleted |
| Exporting a chat, and a log of who read it | Who wrote is recorded, who read isn't |
| Usage and cost by number | Twilio's console |

## 14. Delivery

1. **The channel** (§3): its folder and tables, the call in the webhook, the
   wrapped senders, delivery reports, and username senders. Useful alone, as
   every message is stored.
2. **The update in Automations** (§6.2). Live since 2026-12-26 (#541).
3. **The page:** its folder and tables, the switch, logging on the record, MCP
   tools, CLI, guide, and Hebrew. It can merge while it is off everywhere.
4. **The check before an automation's answer** (§6.1). The only change to how
   Automations answer, so it is on its own.

All four are live before the page is turned on in a real workspace. A demo
workspace can use it after the third.

## 15. Done when

- Integration tests against real Postgres cover the window at its edge, an
  attachment opening it, a 63016 closing it, a number removed before
  dispatch, a Viewer refused, and a workspace that can't see another's chats.
- These run concurrently: a member's send and an automation's answer in one
  chat, the same send twice, and a delivery report before the send's
  response.
- An automation's answer is refused when a member's message was sent, or was
  still on its way, after the automation started. It is sent when only the
  person wrote again, and when an action already ran.
- "No answer needed" sends nothing, isn't retried, keeps its reason, and is
  refused after an action with an effect. An empty answer is still a failure.
- An evaluation with the real model covers §6.2's examples in English and
  Hebrew: a reply to the team, a photo the team asked for, a new question, a
  "thanks", and instructions that override the rule.
- A message to a number nothing answers is stored, and so is one from a
  sender with no phone number.
- Ten messages of one sitting are one event, linked to every matching record,
  with each message in it once, after a retry and a crash too. A message after
  an hour of quiet starts a new event. A failed message is in none.
- Undoing **Mark as done** brings the chat back and leaves the event, and
  marking it again adds nothing.
- All three ways an automation sends, an answer, a template during a
  conversation and an assignment's template, each give one stored message with
  delivery, also after a retry.
- Past 300 messages an hour, the chat counts the rest and still needs a reply.
- `pnpm lint` fails if the channel imports the page or Automations, or if
  Automations import the page.
- A chat matches a Patient and a Doctor who share a number, a record added
  later, and nobody.
- A browser test shows that polling doesn't move the row under the pointer, and
  that an answered chat stays open under the **Needs a reply** filter.
- A browser test replies, sees it delivered, finds it on the record, marks a
  chat as done, and does it again in Hebrew on a phone-sized screen.
- An agent does the same over MCP and over the CLI, and is refused after the
  window closes. Without **Can act for me** it can mark a chat but not send.
- **Live:** on a demo workspace with two numbers, a phone writes, the
  automation answers, and a member asks something. The phone answers the
  member, and the automation stays quiet. The phone asks something new, and
  the automation answers, knowing what the member said.

## 16. Decided

By the owner, 2026-12-26:

1. **No direct dependency between the page and Automations.** Chats are
   documented on the record, and an automation decides for itself (§6).
2. **Messages are stored while the page is off** (§3).
3. **The simpler way for people who hide their number:** stored, and answered
   from the page (§3).
4. **MCP and the CLI are part of version 1** (§11).
5. **When both could answer,** the automation judges, with a default rule and a
   check just before sending. No lock and no fixed pause (§6.1, §6.2).
6. **The feature stays separate** (§3.1, §3.2): a channel and a page, each in
   its own folder, and wrapped senders instead of a rewrite.
7. **One event per sitting** (§6), so an automation still sees the rest of the
   person's history.
8. **No copied history,** and no chat link on phone fields in version 1 (§13).
