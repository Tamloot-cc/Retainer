# A lighter automation journey

**Status** · Server rules, shared decision flows, MCP client decisions and
owner notifications implemented. Changes
[Simpler automation publishing](automation-publishing.md) and
[Authoring and managing Automations](automation-authoring.md). Where they
differ, this spec wins. [Trusting agents](agent-trust.md) (2026-12-22) replaces
"New power" and the MCP client decisions for trusted agents, and removed the MCP
approval forms. The journey map it starts from is on the
[building journey board](https://claude.ai/artifact/WwyF6fTjkbsfczkANYzJ5v).

## The decision

We started too strict. Building an automation takes about seven steps and
several full-page reviews, and approval lives in three places. Most of
that protects against an agent doing something the person didn't ask for.

Move safety from **approve before** to **limits, undo and watching after**:

- An agent acting for a person can make any change that gives the
  automation **no new power**. It takes effect at once and can be undone.
- A change that gives it **new power** needs one click from that person,
  on one card that reads like the automation's **How it works** tab.
- These rules depend on what the change does, never on the client.
  Web Chat, Claude Code or Codex over MCP, the CLI and the SDK behave the same.

## The journey

**New automation → chat with the agent → Turn on → the live plan page**

1. **Start.** "New automation" on the Automations list, in ⌘K, or a button
   on the empty list. Each opens a new chat for the new automation.
2. **Build in chat.** The agent asks only what changes the outcome,
   prepares the plan, and runs a dry run on its own (see Dry run below).
3. **Turn on.** A new plan that only reads or updates CRM records with the
   author’s existing access applies after validation. Other new plans show a
   decision card with one button. Start rules turn on with the plan.
4. **Live.** The plan page opens. Its chat panel is the same conversation,
   so later edits continue where the build left off.

Ariel asks for a reminder the day before each visit. The agent drafts it,
tries it on three patients and shows the card: "Emails each patient
24 hours before their visit · Uses the clinic inbox · Tried on 3 patients:
would send 3 emails · At most 40 emails a day". Ariel clicks **Turn on**.
A week later she types "send it 48 hours before instead" in the plan
page's chat. The agent applies it and replies "Applied · Undo".

## A phone agent and its after-call automation

For a new telephone Voice and its after-call plan on the author's own
accounts, the agent supplies both candidates in one `prepare_automation`
create. The `followUp` is the full shared Job definition, without start
rules or a record button. Retainer reserves the exact Voice version and a
line and checks the Job. An operator can assign the reserved number
before the decision. The line cannot answer while the Voice is unpublished.

When the line is assigned and the Job is valid, the same card in chat and
on the decision page shows the Voice and after-call work, accounts and
limits. **Turn on both** publishes the exact Voice and enables the checked
Job and its dedicated answered-call rule in one transaction. A failed
publication rolls back both. Decline closes both drafts. Details retains
the Voice test call and links to Job details and dry run. If the reserved
line is removed before publication, decline and prepare a fresh setup. A queued dry run
does not prevent the person from deciding.

For an outbound setup or a combination requiring another person's account,
use the separate review flow with `jobSetup`. It remains available so that
only the account owner can allow first or wider access. The combined path
may be refined at the Job step while pending; replacing its Voice requires a
fresh combined request.

## One chat per automation

- Each automation keeps one chat thread. A new automation's chat is
  attached to the plan when the agent first prepares it.
- **Continue setup**, **Edit with agent** and **Fix with agent** reopen that
  thread with the plan in context. They never start a new chat or send a
  machine prompt.
- On the plan page the thread opens as a side panel. The person never
  leaves the page to change it. The panel's header names the automation.
- The draft review's breadcrumb is **Automations › the plan's title**,
  for new automations and edits alike.
- If the thread was deleted, editing starts a new one and attaches it.

**External agents.** Their conversation stays in their own tool. When
`prepare_automation` or `request_automation_change` is called, it takes an
optional `note`: a sentence on why the change was made. Retainer saves it
with the version. The plan's history and the in-app chat show it, for
example "Claude Code: moved the reminder to 48 hours, at Ariel's request".

## No new power: the agent acts

The server compares a change with the **live version's scope**, as it
already compares consent scope ([When to ask for consent
again](automation-publishing.md#when-to-ask-for-consent-again)). A change
with no new power is applied at once:

- Wording, instructions, the goal, program, bug fixes and when it runs,
  within the same executable authority and start scope.
- Lower limits or a narrower audience. Removing input fields, tightening
  input bounds and stopping on more conditions also apply directly. Adding
  a family fence or removing its calendar-entry permission is narrowing.
  Changes to the family relations themselves can change related-record
  access and require review unless the set is unchanged.
- Pause and resume. A checked edit of a plan paused after five jobs failed
  resumes it and resets the failure streak. Undo restores the previous
  version and its failure pause. Explicitly paused plans stay paused. A
  routing replacement with pending starts cannot drain while paused. A fix
  can preserve the old rules or explicitly request and confirm discard.
  Stop one job. Turn a start rule off, or turn one back
  on that was on in an earlier live version.
- Archive. An archived automation can be restored with its last version and
  the start rules that were on.
- Start jobs for records, one or many, within the plan's limits.
- Restore an earlier version whose scope is no wider than the live one's.
- Turn on a new shared plan confined to reading and patching CRM records
  with the author's access. Pause undoes this.
- Start a private one-off within its limits when its grant has no sends,
  calls or workspace extension accounts. Stop undoes this, including for
  a scheduled one-off.

The result says **Applied**, names what changed and gives the undo: a
click in the web app, or one call for an agent. Undo restores the version
before an edit, pauses a directly applied new plan, or stops a directly
started one-off. It can't unsend messages or reverse effects already made.

## New power: one click from the person

A change needs the person's click when it:

- turns on a **new** automation with external tools, AI, calendar or
  other authority beyond reading and patching CRM records;
- adds a tool, an action kind or a channel, or changes a pinned outbound
  Voice version;
- uses a different account or acting member;
- reaches a broader audience, or turns on a start rule that contacts
  people automatically that no earlier live version had;
- raises a limit;
- restores a version wider than the live one.

The agent prepares the change and the person decides on a **decision
card**. It shows:

- what the automation does, in the plain format of **How it works**;
- for an edit, only what changed, with the new power marked;
- who it will contact and when, beside the button, and the dry run result;
- a **Details** link to the full review: code, versions and every field.

| Situation | Button |
| --- | --- |
| New automation | **Turn on** |
| Edit with new power | **Apply changes** |
| Uses the publisher's own account | The same button. The card says "Uses your Gmail account" and the click records consent. |
| Uses another person's account | **Ask Shiri for access**. Shiri gets the review link on Home and by email, with **Allow** / **Decline** on the decision card. Once she allows, the change goes live with no further click. |

In Web Chat the card is inline. On MCP revision 2026-07-28, a client that
advertises form elicitation can show a server-generated decision directly
in the conversation. The connection must first be explicitly entrusted to
present automation approvals on the signed-in person's OAuth consent page.
The option is off by default and belongs to that exact app, person and
workspace; reconnect without it or disconnect to remove the delegation.
The OAuth host is responsible for obtaining the human's answer. The MCP
protocol does not cryptographically attest a click, so a bearer token or a
client's claimed capabilities alone never grants approval authority.

After validation, `prepare_automation` or the first ready status read can
return `input_required`. The client presents an Accept / Decline / Cancel
form with the scope, limits, account and start summary and the review link.
A five-minute opaque server challenge binds the connection, original tool
arguments, request revision and current publication digests. A retried
request with the exact input response is serialized with concurrent edits
and decisions. Accept publishes the reviewed candidate, Decline closes the
pending setup, and Cancel leaves it available on the decision page. The
receipt retains the OAuth actor. An expired, changed, malformed or revoked
challenge cannot publish. Clients advertising URL elicitation can open the
existing decision page for decisions that require browser review; returning
from that URL never counts as approval. The link stays available for older
clients, absent capabilities, untrusted connections and scopes the form
cannot safely present. The latest SDK still serves older protocol revisions.

First or wider access to another member's account, explicit discard,
admin-only controls, Delete, Stop all and unknown restore-rule choices stay
on the browser review. Own-account one-offs, shared plans, Voice proposals
and checked combined phone setups may use a form. The owner’s Home shows
only their pending account access requests. Email is queued once for the
exact candidate and owner, using the existing SMTP worker when configured;
already closed and inaccessible requests are skipped.

With `--remote` the CLI emails that link. Inside a CLI unattended
window (`retainer elevate --dangerously-skip-permissions`) the agent's own
decision counts as the click, and the person gets the email the CLI
already sends for each action.

## Dry run

Validation runs asynchronously and applies an eligible saved request in
the same transaction as its successful check. The checker rechecks the
author’s current workspace role, originating OAuth or CLI connection,
account availability and live version. The original turn or elevation can
end after preparing the request. A
new edit based on a version that has since changed cannot go live. No
status read is needed to apply the change. Before showing a decision card, the
agent runs a dry run on a few eligible records and the card shows the
result ("Tried on 3 patients: would send 3 emails, 1 calendar invite").
If nothing is eligible, the card says so. A failed dry run is shown on the
card. It doesn't block the button. Changes with no new power skip the
dry run unless the agent wants one. **Dry run** stays in the ⋯ menu and
in Details. It is no longer a step.

## Same rules in every client

| | Web Chat | MCP (Claude Code, Codex) | CLI and SDK |
| --- | --- | --- | --- |
| No new power | Applied, with "Applied · Undo" in the thread | Applied. The result has `applied: true` and the undo call. | The same, plus the CLI's email in an unattended window |
| New power | Inline decision card | Form in a capable and explicitly trusted client; otherwise URL or `needsDecision` link | The same link. `--remote` emails it. An unattended window decides it. |
| Another person's account | Access request on Home and by email | The owner decides in Retainer | Access request |
| Undo | A click | One call | One command |

`prepare_automation` and `request_automation_change` return one of
`applied`, `needsDecision` or `waitingFor` (a named person) with the plain
summary once checked. A Job can first return `checking`; it applies on
its own if eligible. Read status for the result and Undo. Agents relay it
in a sentence instead of sending the person to a page. The plan page shows recent direct changes at the top: "Changed by
Claude Code for Ariel, 2 min ago · Undo".

## What stays strict

- **Another person's account.** Only its owner allows first or wider
  access. Later edits can reuse an unwithdrawn approval if both the original grant and current live scope
  cover the new access, limits and exact start rules. Goal, completion
  criteria and program text do not affect the grant.
- **Limits and auto-pause.** Sending and spending limits, and the pause
  after five jobs in a row fail, are what make the rest safe. A limit can be
  lowered freely and raised only with a click.
- **Irreversible actions.** Delete permanently (Admins), discarding held
  work and stopping all of a plan's live jobs need a confirm dialog on the
  plan page. When an agent asks for a delete or a stop of all live jobs, it
  gets `needsDecision`. Neither can be undone.
- **Restoring without a record.** When Retainer can't tell which start rules
  were on at archive time, the restore asks which to turn on. It never brings
  a plan back with its rules silently off.
- **Account consent.** The owner's decision is kept even when the change
  can't go live at that moment. It then waits for the publisher.
- **Roles.** Agents act with their person's role. A Viewer's agent can't
  change anything. Admin-only actions stay Admin-only.
- **The record.** Every direct change and decision is recorded with its
  actor, client and note, and shows in the plan's history.

## What goes away

- The **Version page** as an approval screen. `?version=` shows a past
  version read-only, with **Restore**.
- The older plan card in chat ("Review plan", then "Enable triggers").
- The **Setup page** (`/automations?setup=`) and the setup card's step table.
  An unfinished automation shows on the list as "Draft · Continue",
  which reopens its chat.
- The chat cards' extra **Review plan** and **Open review** buttons.
  A card has one button and a Details link.
- The change review for Pause, Archive and Turn off when the workspace
  uses accounts.
- The draft review as a step. It stays only as the Details page, with a
  link back to its single decision card. Proposed versions also link to
  that card. Routing replacements drain queued starts by default.
- The rule "An agent can prepare a draft. A person must deliberately
  publish it", and "No agent can confirm its own pending review", for
  changes with no new power.

We have no users, so there is no data backfill. Open drafts and setup
requests from before the change can be discarded. The draft stores a
non-secret reference to the admitting credential for the checker.

## Acceptance checks

- A person builds a new automation in Web Chat and turns it on in one
  click, without opening another page. The plan page's chat panel shows
  the same conversation.
- In the plan page's chat, "send it 48 hours before instead" applies at
  once. Undo restores the earlier version. Neither needs a review.
- Claude Code over MCP lowers a limit, pauses and resumes a plan, and
  starts 18 jobs within the plan's limits, each with `applied: true`. The
  same agent adding a WhatsApp send gets a client form when the opted-in
  connection supports it, or `needsDecision` and the review link.
- Turning on a start rule that an earlier live version had is direct.
  One that reaches a new audience needs a click.
- Five small edits that together widen the audience need a click on the
  one that crosses the line. The comparison is with the live scope, not
  the previous edit.
- First or wider use of another person’s account waits for them, from every
  client. When they allow, the change goes live without the publisher. An
  editor’s later wording or program change uses the same consent and applies
  with Undo.
- A new record-only plan goes live after validation without reading status. An
  owned one-off without sends or calls starts after validation. Undo pauses
  the plan or stops the one-off.
- A CLI unattended window decides a new-power change, and the person gets
  the email.
- A Viewer's agent gets a refusal for every change, from every client.
- "Continue setup", "Edit with agent" and "Fix with agent" reopen the
  automation's own chat. No new chat is created while it exists.
- ⌘K and the empty Automations list both start a new automation.

- A modern MCP client negotiates 2026-07-28 and receives a server-generated
  form only after browser opt-in. Concurrent identical answers publish
  once, changed arguments and expired or revoked challenges fail, a URL
  acknowledgement cannot confirm deletion, and old clients keep the link.
- The requested account owner sees the exact pending decision on Home and
  receives one email even when requests and delivery workers race.
