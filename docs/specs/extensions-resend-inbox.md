# Resend Inbox extension, v1

Status: built 2026-12-11, enabled on hosted Retainer 2026-12-12 (§7). Choosing
the address at install (§11) was built 2026-12-22.

Proposed replacement: [workspace-email.md](workspace-email.md) makes this a built-in
feature.

Builds on the extension platform ([extensions.md](extensions.md)), extension
tools ([extensions-tools.md](extensions-tools.md)) and the managed source
importer that Granola uses (extensions.md §10). The operator key follows
[extensions-treg.md](extensions-treg.md) §8–9.

## 1. Problem and context

A workspace has no email address of its own. Mail about its customers goes to
members' personal mailboxes, and Gmail import
([extensions-gmail.md](extensions-gmail.md)) covers only members who connect
one. A new prospect has no workspace address to write to, and a thread in a
personal mailbox can become inaccessible to the team when its owner leaves.

The **Resend Inbox** extension gives each workspace one address, with a name an
admin chooses (hosted: `acme@inbox.tamloot.cc`). Mail in it shows up as Conversation events. Approved Jobs and routines can send new mail
from it and reply in its threads.

It runs on [Resend Inboxes](https://resend.com/docs/dashboard/inboxes/introduction)
(beta). Each inbox has its own ID, and Resend stores its threads and sent mail,
so each installation only works with its own inbox. Plain domain receiving
would deliver the whole domain as one stream, which needs a router that sees
every workspace's mail. The root `tamloot.cc` stays on Google Workspace; its MX
points there.

**The risk.** A Resend API key can't be limited to one inbox. Reading needs
full access, so the key in every run of this bundle can read and send from
*every* inbox in the Resend team. Resend doesn't enforce single-inbox access;
the bundle does. A leaked Exa or treg key costs money. A leaked or misused
Resend key exposes every customer's mail and lets someone send as any
workspace. v1 answers with the lean safeguards in §4.5.

## 2. Goals and non-goals

Goals:

- One inbox per workspace, created when an admin installs the extension, at the
  address the admin chooses (§11).
- Every email in the inbox, received or sent, becomes one Conversation event
  with medium `email`, matched to People by address, readable with
  `get_event_content` and found by search.
- Tools to send a new email and to reply in a thread, used by member-approved
  Jobs and approved routines.
- The lean safeguards for the shared key (§4.5), including a test that two
  workspaces can't reach each other's mail.
- Self-hosters run it with their own Resend team and key, with no code change.

Non-goals (v1):

- Caps and rate limits: per-workspace send caps, Resend's API rate limit and
  the plan's inbox limit.
- Webhooks. v1 polls (§4.3).
- Sending straight from chat. Chat prepares a Job, and the member starts it
  (§3.4).
- Attachments as files, in or out. Inbound attachments are listed by name;
  outbound mail has none.
- CC, BCC and reply-all.
- Drafts, labels, folders, assignment, the spam folder, bounce handling and
  Resend's inbox agent.
- More than one address per workspace, a custom domain, or changing the address
  later.

## 3. User-visible behavior

### 3.1 Install

An admin installs **Resend Inbox** from Extensions by choosing the workspace's
address (§11.1). There is no key to enter. The install description says:

- the workspace gets its own email address, which can't be changed later;
- mail sent to it, and mail sent from it, is stored as Conversations that
  every member and agent in the workspace can read;
- approved Jobs and routines can send email from it;
- after uninstall the address keeps receiving mail, and Retainer stops
  importing it until the extension is installed again (§3.3).

The extension page shows the address to every member, and `get_extension` and the
`inbox_info` tool return it. The workspace name at
install becomes the From name. Both stay fixed: a later rename, upgrade or
re-enable keeps them. (Renaming a workspace updates its name and preserves its slug,
`packages/server/src/accounts/people.ts`.)

Bindings follow Granola's (`artifacts/extensions/granola/manifest.json`): the
Conversation event type with its `medium` field set to `email`, and People
matched by email. The existing **Create people** policy applies, default
`never`.

Setup fails, and the installation shows the reason, when:

| Code | When |
|---|---|
| `provider_not_configured` | The deployment has no `RESEND_INBOX_API_KEY` (§4.6). |
| `domain_not_configured` | The key's Resend team doesn't have exactly one verified `inbox.…` domain with receiving on, or the address is on another domain (§4.8). |
| `address_taken` | Resend has an inbox at that address that this workspace didn't create (§4.2). An admin chooses another name on the extension page (§11.1). |
| `address_permanent` | The installation already has an inbox at another address. |
| `inbox_limit` | Resend refused with 403 at the plan's inbox limit. Named only; not designed around. |

### 3.2 Receiving

With the poller caught up, mail normally appears within about two minutes.
Each email discovered in the inbox, archive and sent folders gets one Conversation event:

- **Title:** the subject, cut to the event title limit of 500 characters, or "(no subject)".
- **When:** the email's time at Resend.
- **Participants:** the addresses in From, To and Cc, minus the inbox's own
  address. A unique match by email links the person; an unmatched or
  ambiguous address stays as a handle under the default creation policy. For
  outbound mail, recipients count as contacted. Deduplicate addresses and link
  up to the importer’s 200-participant limit so a large CC list cannot block
  import (`packages/server/src/sources/contract.ts`). The importer validates
  each participant as an email address (at most 320 characters) and each
  display name to at most 200, so leave out addresses that fail and cut long
  names rather than fail the email. They still show in the header.
- **Content** (`get_event_content`, searchable): a short header, then the
  body.

  ```
  Reply reference: <source item ID>
  From: Dana Levi <dana@example.com>
  To: acme@inbox.tamloot.cc
  Cc: …
  Reply goes to: dana@example.com
  Date: 2026-12-11T09:14:03Z
  Direction: inbound
  Attachments: quote.pdf (182 KB), logo.png (4 KB)

  <body text>
  ```

  "Reply goes to" is Reply-To when present, else From for inbound mail and
  the original To for outbound mail. The body is Resend's `text`, or inert
  text extracted from `html` when there is no text (no remote loads). The
  whole string, header included, is cut at `EVENT_CONTENT_MAX`
  (`packages/shared/src/sources.ts`). The reply reference is what
  `inbox_reply` takes (§3.4).

Spam and trash are never read. Bounce notices that land in the inbox are
imported like any other email.

### 3.3 Disable, uninstall, reinstall

- **Disable:** polling stops and the inbox keeps receiving. On enable, the
  next polls import what arrived meanwhile.
- **Uninstall:** the same, and the mailbox is kept at Resend. Events already
  imported stay in Retainer. The workspace also keeps its claim on the name
  (§11.3), so an address can never pass an earlier holder's mail to someone
  else, and reinstall can catch up.
- **Reinstall:** resumes the same inbox from the kept binding (§4.2) and
  imports what arrived while it was uninstalled.
- **Workspace deletion:** the mailbox remains recoverable during Retainer’s
  seven-day restore window. Once Retainer permanently removes the workspace,
  the operator retires the mailbox at Resend (§7).

### 3.4 Sending

Three tools, all with a `workspace` connection:

| Tool | Effect | Input | Output |
|---|---|---|---|
| `inbox_info` | `read` | none | `address` |
| `inbox_send_email` | `send` | `to` (one address), `subject` (1–500 characters, one line), `body` (plain text, 1–18,000 characters, so any script fits the 64 KiB run envelope), optional `html` (the same message, designed, up to 24,000 characters) | `emailId`, `from` |
| `inbox_reply` | `send` | `replyReference` (from an event's content), `body` | `emailId`, `from` |

No tool takes an inbox ID, a sender address or a Resend thread or email ID.
Mail always goes from the workspace's own inbox. A reply goes to Resend's
default recipients for that email ("Reply goes to" in §3.2); it works on
inbound and outbound mail, so a follow-up to an unanswered email works too.
The send receipt confirms provider acceptance. The poll imports the sent
event with its local reply reference, including when the send response was lost.

Who sends:

- **A member, through a Job.** In chat, the agent prepares a one-off Job with
  `prepare_job` (`docs/specs/jobs-authoring.md`). The member reviews it and
  presses Start, and the Job calls its granted send tool. Job grants already
  accept installed workspace `send` tools
  (`packages/server/src/jobs/tool-contracts.ts`,
  `packages/server/src/jobs/capabilities.ts`).
- **An approved routine**, like any installed workspace tool
  (extensions-tools.md §4).
- Not plain chat, not agent tasks (`read` tools only), not staff sessions.

Errors: `not_in_inbox` (the reply reference isn't a live email of this
inbox), `provider_not_configured`, `send_failed` (Resend refused; a fixed
reason, never Resend's own message), `unknown_outcome` (§4.6).

## 4. Design

### 4.1 Shape

A first-party bundle, `resend-inbox`, with `connection: 'workspace'`, scopes
`read` and `write`, and a managed `source` policy (`identity: 'account'`; the
source account is the inbox ID). Runner code sits beside the others:
`packages/runner/src/resend-inbox.ts` and `resend-inbox-contract.ts`.

| Function | Trigger | Does |
|---|---|---|
| `setup` | `install` | Creates or resumes the inbox, stores it, verifies the source account (§4.2). |
| `poll` | `schedule`, `* * * * *` UTC (scan function) | Finds new emails, reserves one source item each and queues `import-email` (§4.3). |
| `import-email` | `job` (sync function, input `{ sourceItemId }`) | Imports one email as an event (§4.4). |
| `inbox_info`, `inbox_send_email`, `inbox_reply` | `tool` | §3.4. |

No uninstall function: the mailbox is kept (§3.3). No new trigger kind.

### 4.2 Creating the inbox

`setup` runs on every install, re-enable, upgrade and reinstall.

1. Require the operator key, or fail `provider_not_configured`.
2. Read KV `inbox`. If present, `GET /inboxes/<id>`:
   - Resend has it: its address must be the `address` setting, or setup fails
     `address_permanent`. Reverify the source account as described in step 7,
     then finish setup without provisioning or rewriting KV.
   - 404: someone deleted the inbox at Resend. Continue, and create a new one at
     the `address` setting.
   - Any other error fails the run, so a refusal or an outage never replaces an
     inbox.
3. Read the workspace's ID and `name` from `sdk.me()` (`GET /v1/me`,
   `packages/server/src/auth/session.ts`).
4. Read the address from the installation's `address` setting. The server has
   already checked and claimed it (§11.3).
5. `GET /domains`. Only domains named `inbox.…` count, so setup never puts a
   workspace on a domain with the team's own mail. Exactly one must be verified with receiving on, or
   fail `domain_not_configured`. The address must be on that domain, or setup
   fails with the same code.
6. `POST /inboxes` with the address, `from_name` (the workspace name with
   `: < >` and line breaks removed, cut to 78 characters) and
   `name: "retainer:<workspaceId>"`.
   - On 409, `GET /inboxes/<address>`. Adopt it only if its `name` is exactly
     `retainer:<workspaceId>`. That covers a setup that died after Resend
     created the inbox and before step 7 committed it. A missing or different
     name fails `address_taken`. Workspace IDs are unique, so another
     deployment can't make a matching inbox.
7. Write KV `inbox` = `{ id, address }` with `expectedRevision: null` (create
   only). A replacement uses the revision read in step 2 and adds `account`, the
   first inbox's ID, so the installation keeps its source account and its past
   mail. On a revision conflict, reread and proceed only if the binding
   matches, or fail `address_permanent`: an inbox exists, so the address may no
   longer be replaced (§11.3, step 5). Verify with `{ accountId: account ?? id, sharing: 'workspace' }` at
   `POST /v1/extensions/:id/source/verify`. The returned `sourceAccountId`
   is Retainer’s local ID for source-item operations.

KV `inbox` is the only place any later function reads the inbox ID. A
workspace installation's KV survives uninstall (reinstall reuses the
installation row, `packages/server/src/extensions/service.ts`), which is what
lets reinstall resume.

### 4.3 Receiving by polling

Resend's inbox webhooks are account-wide, with `data.inbox_id` in the JSON
body, and a `serverRoute` routes only by a header (the same gap as
extensions-slack.md §6). Polling needs no router and no platform change.

`poll` runs every minute. Resend lists threads newest activity first, and a
thread's `received_at` is its latest activity.

1. Start at the newest thread in inbox, archive and sent, or resume the saved
   position. Freeze the upper watermark when the scan starts so activity during
   a long scan is covered by the next one. Stop after the last page or when
   activity falls below the previous completed watermark minus five minutes.
   The first scan covers the mailbox from creation.
2. Skip a thread when its listed received_at matches the last complete read.
   Save the timestamp from the listing with the final email page and its
   children, never the time the read finished. Forget entries below the next
   overlap floor and keep at most 500 reads to fit the checkpoint. Eviction
   causes an extra read. Page through each remaining thread’s emails and reserve `<threadId>:<emailId>` under
   the verified local source account in batches of at most 30. Skip live
   imports and deleted/retracted items. A reservation alone does not mean
   the import was queued. Queue outstanding items even when a previous
   attempt already reserved them, using the same child dedupe key on replay.
3. Checkpoint each bounded batch of children with its next position, using
   the scan KV revision. Count both thread-list and email-list pages toward
   the ten-page budget per scheduled run. Keep the thread and email cursors
   when a thread spans runs. On the last page, record the frozen upper
   watermark and clear the cursors in that checkpoint. If a cursor becomes
   invalid, rescan from the completed watermark with the same overlap.

This uses the reservation and checkpoint semantics in
`packages/server/src/sources/service.ts` and `packages/runner/src/granola.ts`.
An empty inbox costs one Resend request per poll.

Disable, upgrade and uninstall cancel queued imports after the scan has moved
past their emails. So when `setup` finds an existing inbox it opens a recovery
pass (KV `recovery`), and the next polls list the account's source items, at most
400 per poll, and queue the ones still only reserved. A new pass also starts a
day after the last one finished, for imports that failed for good, such as during
a key rotation. A pass makes no Resend list requests and doesn't hold up new mail.

### 4.4 Importing an email

`import-email` reads its source item (`GET /v1/extensions/:id/source-items/:item`),
splits the external ID into thread and email, fetches the email under
`/inboxes/<id>/threads/<thread>/emails/<email>` and writes it with
`POST /v1/extensions/:id/source-events` (`SourceEventImport`), content as in
§3.2, its own source item ID as the reply reference. Bodies never sit in queue
payloads or scan state.

**One event per email, not per thread.** A managed item that gets a new
revision replaces its event and retracts claims citing it (extensions.md §10).
One item per thread would retract what agents wrote from earlier messages on
every reply. An email never changes, so its event and citations hold.

### 4.5 The shared key: lean safeguards

1. **The inbox ID is fixed at install** (§4.2) and read only from KV. No tool
   input, function input or setting names an inbox, a sender or a Resend ID.
   Tool input schemas are closed (`additionalProperties: false`).
2. **Retainer proves ownership before any Resend call.** `inbox_reply` takes
   the reply reference, a local source item ID, and reads it with
   `GET /v1/extensions/:id/source-items/:item`. The server returns an item
   only when it belongs to this installation's source account, the inbox ID
   (`packages/server/src/sources/service.ts`, `usable`). The item must be live
   with a current event, or the tool refuses `not_in_inbox`. Only then does it
   reply to the thread and email in the item's external ID. Those IDs came
   from the poll's listing of the bundle's own inbox, so the check never
   relies on Resend refusing a foreign ID under `/inboxes/<id>/…`, and it
   costs one local read however big the inbox is. Recipient addresses prove
   nothing, since two workspaces can be on the same message.
3. **One request helper.** Every Resend request goes through a bundle-local
   helper with a fixed origin (`https://api.resend.com`), a closed list of
   operations and validated path segments. Apart from setup's `GET /domains`,
   `POST /inboxes` and `GET /inboxes/<address>`, every path is under
   `/inboxes/<own id>/`, built from KV. A unit test drives every function and
   tool against a fake Resend and fails on any other request.
4. **A dedicated Resend team is recommended, but hosted shares Tamloot's**
   (owner decision, 2026-12-12: another team needs a paid plan). The hosted key
   can therefore also reach `tamloot.cc`, `mail.tamloot.cc` and
   `agent@mail.tamloot.cc`, and that team's other full-access keys can reach
   workspace mail. The bundle still touches only its own inbox (safeguards 2
   and 3), so the added exposure is a leaked or misused key.
5. **The key reaches only this bundle's runs** as `RESEND_INBOX_API_KEY`,
   separate from any other Resend key a deployment holds. Tool outputs, run
   errors and logs never include the key, request headers or raw Resend
   responses.
6. **A two-workspace test** (§6, criterion 6) that a recipient-address check
   would fail.

### 4.6 Sending and retries

- **New mail:** create a draft in the inbox, then send it, with a stable
  `Idempotency-Key` per phase derived from the durable extension job ID
  (`toolKey` is Calendar's only, `packages/server/src/extension-runtime/queue.ts`).
- **Reply:** Resend's reply endpoint for the email, with one key from the job
  ID.
- **Right-to-left text:** plain text can't say which way it reads, and mail apps
  align it left. When a body line starts with a right-to-left letter, the
  bundle also sends an escaped HTML copy that gives each line its own
  direction, next to the original plain text. Gmail's tools use the same
  function (`rtlEmailHtml` in `packages/shared`,
  [extensions-gmail.md](extensions-gmail.md)).
- **Designed email:** a new email can also carry `html`, the same message with
  buttons, link text and colors. It is sent as given, next to `body`, and
  replaces the right-to-left copy. The Conversation keeps `body`, so both must
  say the same. A Job should hold the design in its code and let its agent
  write only the words. Together the two must fit the 64 KiB run envelope.
  Replies stay plain text.
- **Lost responses:** the queue never runs a tool job twice, so the handler
  replays the same request with the same key, up to twice, while the run has
  time. If no attempt gets an answer, a draft reports `send_failed` and a send
  or reply reports `unknown_outcome`. A Job then shows the action as unknown. A
  person who authorizes another attempt there starts a new send with new keys
  (jobs.md §10), so they should first check whether the poll imported the
  email.
- Resend keeps keys for 24 hours. A job can also wait before it
  runs, so a call whose job is older than 23 hours returns `unknown_outcome` and
  makes no Resend request. The job's age needs no new state: the
  invocation's `runId` is the job ID (`packages/server/src/worker/extensions.ts`),
  and job IDs are UUIDv7 (`uuidv7()` default, `packages/server/src/db/schema.ts`),
  so the handler reads the job's creation time from it. A job is created
  before its first attempt, so its age bounds the age of every key it used,
  and the hour's margin covers clock skew. The next poll imports the email if
  it went out. No new state or screen.

### 4.7 Replies wake the Job that wrote

A reply to mail a Job sent with `inbox_send_email` or `inbox_reply` wakes that
Job and no other, whoever replied ([jobs.md](jobs.md) §5.2). The source sets
`threads`, the send tools name their `message`
([extensions-tools.md](extensions-tools.md) §2), and the import passes the
email's direction.

- **`inbox_reply`:** the server reads the thread from the reply reference and
  claims it before the call is queued. If another live Job owns the thread, the
  call fails with `job_thread_owned` and nothing is sent.
- **`inbox_send_email`:** Resend's send answer has only the email ID, and its docs
  give no way to get the thread from it. The poll lists the sent email in its
  thread like any other, as `<thread>:<email>`, and that match names the Job. It
  needs no extra Resend request and works whichever email is imported first.
  The poll reserves a page of 100 emails before it queues their imports, so this
  could miss only a thread that gained over 100 emails before the first poll saw
  it. That is accepted.

This relies on the ID a send returns being the ID the thread lists, which
Resend's webhook docs imply (`inbox.draft.sent` and `inbox.email.sent` carry the
same `email_id` beside the thread) but the API reference doesn't state.

Outbound mail wakes no Job, and a Conversation trigger doesn't see it. After
a lost answer (`unknown_outcome`) the email ID is unknown, so a reply to that
email is routed as a new message.

### 4.8 Configuration and self-hosting

One secret: `RESEND_INBOX_API_KEY`, a full-access key of a Resend team with
a receiving domain named `inbox.…` and its verified MX, SPF and DKIM. It goes to
the bundle's runs only. Without it, setup and the send tools fail
`provider_not_configured`.

`RESEND_INBOX_DOMAIN` is that same domain, for every process that serves
`/v1/extensions`: the server can't ask Resend, and an admin chooses the address
before any run exists. It isn't secret. Without it, the address check and
installing fail `domain_not_configured`; installed inboxes and their upgrades
keep working. Setup still finds the domain in the team and refuses a different
one (§4.2, step 5). A self-hoster brings their own team, domain and key and
changes no code.

### 4.9 Alternatives considered

| Alternative | Why not |
|---|---|
| Plain domain receiving (`email.received`) | One stream for the whole domain; needs a router that sees every workspace's mail. |
| Webhooks in v1 | Account-wide and routed by a body field; needs a router or a `serverRoute` change (extensions-slack.md §6). |
| One event per thread | Each reply would retract claims citing earlier messages (§4.4). |
| Generic `log_event` writes | Puts the body in the 20,000-character `summary`, which fills every person's timeline and context. The managed importer stores full content apart and applies the Create people policy. |
| Ownership by paging the thread list | Costs a request per 100 threads per call, against a rate limit every workspace shares. The source item check is one local read. |
| Ownership by recipient address | Two workspace addresses can be on one message. |
| Delete the inbox on uninstall | Cleanup runs can't read KV (`queue.ts`), so the delete can't find the inbox; also lets a reused address receive old mail. |
| Fail closed on any 409 | A setup retry after a lost create response would block the workspace for good. The `retainer:<workspaceId>` name tells ours from others. |
| Domain as a second variable for the runner | `BUNDLE_CREDENTIALS` maps one name per bundle; setup reads it from the team. Only the server needs the variable (§4.8). |
| Chat sends directly | Needs a new trust rule in tool discovery and dispatch. Jobs already do it. |

## 5. Data model, API and platform changes

The first release added no table, column, migration or trigger kind. Reply routing
(§4.7) later added the general `threads` and `message` contracts and one migration,
and choosing the address (§11.3) added two tables, one `security definer` function,
one endpoint and one MCP tool.
Two other changes outside the bundle:
the source recovery listing also returns each item's `state`, and the key. Add `'resend-inbox': 'RESEND_INBOX_API_KEY'` to `BUNDLE_CREDENTIALS`
(`packages/server/src/launcher/docker.ts`) and the launcher credentials
(`packages/server/src/extension-launcher.ts`), to the Compose extensions
environment (`docker/compose.extensions.yml`) and to the hosted runner
environment (retainer-cloud), as treg did.

## 6. Acceptance criteria

1. Installing with the address `acme@<team domain>` creates an inbox there, named `retainer:<workspaceId>`, with the workspace
   name as From name, and stores `{ id, address }` in KV once. A rename,
   re-enable and upgrade keep the same address and inbox ID.
2. A setup that dies after the create and before KV is retried and adopts its
   own inbox. An inbox at that address with another name or none fails
   `address_taken`. A missing domain or an address on another one fails
   `domain_not_configured` and creates nothing. §11.4 covers the address.
3. Without `RESEND_INBOX_API_KEY`, setup and the send tools fail
   `provider_not_configured`. The key is in no other bundle's environment and
   in no tool output or run error.
4. Mail from an unknown sender, from a known person, HTML-only, attachment-only
   and a reply in a months-old thread each appear as one event within two
   polls, with the §3.2 header and participants. A thread with three emails
   gives three events, and a claim citing the first still counts after the
   third. A 501-character subject, an email with more than 200 distinct
   participants and one with a malformed address in From or Cc still import
   with a usable reply reference. Spam and trash give none.
5. Polling survives a single thread longer than the page budget, equal timestamps,
   a new reply during catch-up, interruption after reservation but before
   checkpoint, and a retried import after its event committed. Each eligible
   email eventually has exactly one event.
6. **Two workspaces, A and B.** The fake Resend returns A's details under B's
   nested paths, and both inboxes have mail with the same participants. B's
   `inbox_reply` with a reference to A's email fails `not_in_inbox`. Extra
   provider IDs alongside a valid reference fail input validation before
   dispatch. In both cases B makes zero requests that
   read A's bodies or reply to A's threads, and imports none of A's mail. The
   same in reverse. B's valid reply works in the same test. Run once against
   the real beta API before release.
7. Every function and tool, run against a fake Resend, makes no request
   outside `/inboxes/<own id>/` apart from setup's three calls.
8. An approved Job sends new mail and a reply from the workspace address; the
   next poll imports each as an outbound event. A Job without the send grant,
   plain chat and an agent task can't send. A lost response after the draft,
   after the send and after the reply each give one delivered email, replayed
   within the run. A job older than 23 hours returns `unknown_outcome` and makes no
   Resend request.
9. Disable, receive mail, enable: it's imported. Uninstall keeps the events
   and the mailbox; reinstall resumes the same inbox and imports what arrived
   meanwhile. A reply reference taken before a re-enable, an upgrade or a
   reinstall still works after it. Source bindings are per generation, but
   re-verifying the same inbox ID returns the same local source account
   (`source_accounts` is upserted on workspace, registration, provider and
   namespace in `packages/server/src/sources/service.ts`, `verify`), so old
   items stay usable.
10. A reply to mail a Job sent wakes only that Job: from someone other than its
    focus record, imported before the sent email, arriving while the send is still
    being recorded, and with a wake trigger on Conversations enabled. The Job's own
    mail wakes nothing. Of two Jobs replying in one thread at once, one is refused.
    After the Job ends, a reply reaches the event triggers. IDs from one workspace
    never match a Job in another.


## 7. Rollout

- **Resend:** done 2026-12-12. `inbox.tamloot.cc` is verified in Tamloot's
  existing team (§4.5, safeguard 4), receiving on, with its MX, SPF and DKIM
  records in the `tamloot.cc` zone. `retainer.tamloot.cc` can't take MX alongside the app's
  hostname record. Any other deployment, such as staging, gets its own team
  and subdomain.
- **retainer-cloud:** done 2026-12-12 (retainer-cloud #89). A `RESEND_INBOX_API_KEY` production secret, applied as
  `TF_VAR_…`; `resend-inbox` in `FIRST_PARTY_BUNDLES`, operator apply, then
  `EXTENSION_BUNDLES` and the release allowlist, as treg §9 describes. Check
  the hosted trigger kind list (`install`, `schedule`, `job`, `tool`) and the
  release descriptor before release.
- **Address (§11):** `RESEND_INBOX_DOMAIN` goes live on hosted before the
  release that needs it. No GitHub variable, bundle or release allowlist change
  is needed. §11.5 has the reset of test installations.
- **Workspace deletion runbook:** keep the workspace ID with the deletion
  request. After confirming the permanent purge, the operator deletes the
  mailbox named `retainer:<workspaceId>` in the Resend team and verifies
  its removal. Cancel retirement if the workspace is restored during the
  grace period (`packages/server/src/workspaces/deletion.ts`).
- **Checked against the real API on 2026-12-12**, with two temporary
  workspaces and mailboxes on `inbox.tamloot.cc`, since deleted: criterion 6,
  outside mail in, a send, a threaded reply, thread ordering and `received_at`
  moving with a new email, and one delivery when a draft, send or reply repeats
  its idempotency key.
- **Checked on hosted the same day**, in one workspace: install, outside mail
  in, and a send and a reply through approved one-off Jobs, each delivered once
  and imported as an outbound Conversation. With Gmail on the other side, the
  first email, the Job's reply and the answer to it stayed in one thread at both
  ends.

## 8. Risks

- **Untrusted inbound mail.** Agents read mail an outsider wrote. Its content
  is data, and send authority comes only from a member-approved Job or an
  approved routine. The cross-workspace checks hold, but a steered automation
  can still send *this* workspace's CRM data to an outside recipient. Same
  exposure as Gmail sending; accepted for v1.
- **Deliverability.** Every workspace sends from one subdomain, so one
  workspace's spam hurts all, and a Resend suspension stops them all. Caps are
  out of v1.
- **Beta API.** Inboxes launched 2026-10. The behavior the design depends on
  is checked before release (§7).
- **Polling load.** Every installation polls at the top of the minute, a burst
  of requests on one team. Rate limits are out of v1.

## 9. Open questions

None. Retention was decided on 2026-12-12: v1 keeps the mailbox after
uninstall (§3.3), although an uninstalled address keeps accepting mail no one
reads. After a workspace is permanently deleted, an operator deletes its
mailbox by hand (§7). Deleting it automatically comes later (§10).

## 10. Later

- A platform-side Resend proxy, like the model proxy, so runs hold a token for
  their own inbox and never the key.
- Webhooks, once `serverRoute` can route by a body field (shared with Slack).
- Deleting the mailbox automatically when its workspace is permanently deleted.
- Attachments, CC and reply-all.

## 11. Choosing the address

An admin picks the workspace's address while installing, from the names that
are free. The workspace slug would make a poor address: it carries a random suffix,
and a Hebrew workspace name leaves only `workspace-x7k2`.

### 11.1 Behavior

- **Install form:** a required name field followed by the domain,
  `[ acme ]@inbox.tamloot.cc`. It checks the name shortly after typing stops and
  shows "Available", "Not available" or what is wrong with the format. The
  field starts with the workspace name as a slug without its suffix when that
  name is available, and otherwise empty with an example. The answer is
  advice: installing decides.
- **Permanent:** the form says the address can't be changed later. Resend can't
  rename an inbox, and a new one would stop imports and replies for the old
  threads. Settings doesn't show the field. Disable, upgrade, uninstall and
  reinstall keep the address, and a reinstall shows it as fixed.
- **Extension page:** Overview gets an "Email address" card with the address and
  a copy button, visible to every member. Until setup finishes, it says that
  mail arrives only then.
- **Who chooses:** workspace admins, as for installing.
- **Same answer for taken and blocked names:** "Not available". A taken name can
  hint that a company uses Retainer. That is accepted, and the check is limited
  to admins and rate-limited.
- **Name taken only at Resend:** setup fails with `address_taken`, and the
  extension page says so and asks for another name. Saving one restarts setup.
  Other setup failures keep the name and are retried with it.

### 11.2 Names

A name is 3–64 characters: `a-z`, `0-9`, and single `.` or `-` between them.
Input is lowercased. This is narrower than what Resend accepts.

Remove `.` and `-` before comparing with the blocked list, so `no-reply` and
`no.reply` both match `noreply`. A name is blocked when the result:

- equals an entry below, with or without trailing digits (`support2`);
- contains `retainer` or `tamloot`; or
- has only digits.

```text
# Mail system and RFC 2142 roles
postmaster hostmaster webmaster mailerdaemon mailer daemon abuse noc security
usenet news uucp ftp www mail email smtp imap pop pop3 mx dns spf dkim dmarc
bounce bounces returnpath listserv majordomo mailinglist list lists owner
request subscribe unsubscribe optout optin spam phishing junk quarantine
noreply donotreply dontreply notreply nobody null undefined void none unknown
anonymous autoreply autoresponder automated

# Administration and access
admin admins administrator administration sysadmin sysop system systems root
superuser superadmin su sudo operator operators moderator mod mods staff
employee employees official verified verify verification validate validation
auth authentication authorize oauth sso saml login logon signin signup signout
logout register registration password passwords passwd passcode reset recover
recovery unlock activate activation confirm confirmation account accounts
myaccount user users username member members guest identity id mfa otp 2fa
token tokens key keys apikey secret secrets credential credentials session

# Support and company roles
support supportteam help helpdesk helpcenter service services customerservice
customersupport customercare customer customers care success desk servicedesk
it itsupport itdepartment techsupport tech technical engineering dev developer
developers devops ops operations infra infrastructure contact contactus info
information hello hi hey welcome team teams office reception frontdesk feedback
survey complaints sales presales marketing growth partner partners partnership
partnerships affiliate affiliates press media pr publicrelations investor
investors ir hr humanresources people jobs job careers career recruiting
recruitment hiring talent ceo cfo cto coo cmo cio ciso chairman president
founder founders cofounder director manager management executive board
secretary company corporate enterprise headquarters hq

# Money
billing invoice invoices invoicing receipt receipts payment payments pay
payroll payout payouts refund refunds chargeback chargebacks finance financial
accounting accountant accountspayable accountsreceivable treasury tax taxes vat
bank banking wire wiretransfer transfer transfers credit creditcard debit card
cards loan loans insurance order orders purchase purchases purchasing
procurement subscription subscriptions renewal renewals checkout wallet crypto
bitcoin donate donations prize winner lottery giftcard giftcards

# Legal, safety and government
legal law lawyer compliance privacy gdpr dpo dataprotection hipaa copyright
dmca trademark ip terms tos policy audit auditor fraud antifraud risk trust
trustandsafety safety incident incidents cert csirt soc emergency alert alerts
urgent warning notice police court government gov irs fbi interpol ministry
health healthcare taxauthority customs embassy immigration

# Product, automation and infrastructure
api apis app apps web website site blog docs documentation status statuspage
notification notifications notify notifier reminder reminders update updates
announcement announcements newsletter digest report reports calendar meeting
meetings invite invites invitation invitations inbox outbox sent draft drafts
archive trash message messages chat agent agents assistant ai bot bots robot
automation automations worker cron webhook webhooks callback integration
integrations extension extensions workspace workspaces organization org tenant
dashboard console portal server servers host hosting domain domains network vpn
proxy gateway cdn cloud backup backups database db monitor monitoring logs log
error errors debug internal private public localhost local

# Placeholders and tests
test tests testing tester demo sample example examples default temp tmp dummy
placeholder foo bar foobar asdf qwerty abc abc123 sandbox staging stage
production prod development beta alpha preview canary name yourname firstname
lastname me you everyone everybody all allstaff

# Often impersonated: technology and delivery
google gmail googleworkspace youtube android microsoft office365 outlook
hotmail windows azure onedrive sharepoint linkedin github gitlab apple icloud
itunes appstore amazon aws primevideo meta facebook instagram whatsapp
messenger threads twitter tiktok snapchat telegram signal discord slack zoom
dropbox docusign adobe salesforce hubspot shopify wix wordpress godaddy
cloudflare vercel twilio sendgrid mailchimp resend stripe netflix spotify
openai chatgpt anthropic claude gemini yahoo aol proton protonmail norton
mcafee okta lastpass 1password dhl fedex ups usps royalmail ebay aliexpress
temu booking airbnb uber israelpost

# Often impersonated: money and public bodies
paypal venmo zelle cashapp wise revolut payoneer visa mastercard amex
americanexpress discover westernunion moneygram coinbase binance kraken
metamask chase jpmorgan bankofamerica wellsfargo citi citibank capitalone hsbc
barclays santander goldmansachs morganstanley hapoalim bankhapoalim leumi
bankleumi discount discountbank mizrahi mizrahitefahot fibi onezero isracard
cal max bituachleumi nationalinsurance taxisrael govil clalit maccabi meuhedet
leumit
```

The list is a constant beside the claim code
(`packages/server/src/extensions/resend-inbox-address.ts`). It reduces confusing and
misleading addresses on a shared domain and can't catch every impersonation.
Extending it never affects a name already claimed.

### 11.3 Design

The API server can't ask Resend: the key stays with the bundle's runs (§4.5),
and extension code can't run before installation. Retainer therefore keeps its
own claims, and Resend has the final say when setup creates the inbox.

1. **Setting.** The manifest gets a required installation setting, `address`,
   holding the full address. The server checks its name against §11.2 and its
   domain against configuration. A missing or invalid one fails
   `422 invalid_settings`, naming the format and the check endpoint. A blocked
   one fails `409 address_unavailable`. There is no fallback to the slug.
2. **Claim.** The table `resend_inbox_addresses` has one row per workspace, with
   a unique `name` and its `domain`. Install inserts the row in its own transaction, so of
   two workspaces installing with one name, the second gets
   `409 address_unavailable` and nothing is installed. `whatsapp_number_claims`
   is the precedent. Row-level security shows a workspace only its own row. A
   preview doesn't say that another workspace holds the name: it is open to
   agents without admin access and has no such limit.
3. **Check.** `GET /v1/extensions/resend-inbox/address?name=acme` (admin) returns
   `{ domain, address, available, reason?, message? }`, where `reason` is
   `invalid` (`message` has the format) or `unavailable`. The form shows `domain`
   after the field. The check looks across workspaces through a `security definer`
   function that returns only a boolean. Without `name` it returns the suggested
   one, or `address: null`. Limit: 30 checks a minute per person in each
   workspace, over REST and MCP together. The existing limiter
   (`packages/server/src/http/rate-limit.ts`) counts whole workspaces, so these
   are counted in their own unlogged table, `resend_inbox_address_checks`. The
   answer can go stale before install; the claim decides.
4. **Setup.** The setup run creates the inbox at the claimed address (§4.2).
5. **No later change.** Every path that saves settings (settings, reconnect,
   upgrade, reinstall) compares the address with the claim and refuses a
   different one with `409 address_permanent`. An unchanged address is never
   checked again, so extending the blocked list or losing the domain setting
   can't stop an upgrade.
   The exception is an installation whose setup failed with `address_taken`:
   saving another name replaces the claim and queues setup again, also after
   the installation was disabled. Uninstalling
   from that state drops the claim and the saved address. Limiting the exception to that code avoids
   leaving behind an inbox that an interrupted setup created.
6. **Release of a name.** Uninstall keeps the claim. The permanent purge deletes
   it with the workspace. Until the operator then deletes the mailbox (§7),
   Resend refuses the address, so nobody can receive the old holder's mail.
7. **Web.** A Resend Inbox component (`inbox-address.tsx`) supplies the field and the card, chosen by
   registration ID as `whatsapp-settings.tsx` is. Generic setting fields stay as
   they are.
8. **Agents and CLI.** `get_extension` returns the address in `settings`, and the
   read tool `check_inbox_address` matches the check, including the admin
   requirement: the connection needs admin access, or an Admin it can act for.
   `preview_extension` accepts settings, so any agent can propose the address. The
   CLI has `retainer extension address [name]`. An Admin installs on the web page,
   or their trusted agent does with `install_extension` once they confirm the
   address ([agent-trust.md](agent-trust.md)). After `address_taken`, either saves
   another name: the agent with `change_extension` or `retainer extension settings`.
9. **Configuration.** `RESEND_INBOX_DOMAIN` (§4.8).

### 11.4 Acceptance criteria

1. Installing with a free name creates the inbox at that address, and the page,
   `get_extension` and `inbox_info` all show it.
2. Two workspaces installing with one name at the same time: one succeeds, the
   other gets `address_unavailable` with no installation, schema change or
   Resend request.
3. Every blocked entry, a separator variant and a trailing-digit variant are
   refused by the check and by install. The check's answer is identical for a
   blocked and a taken name.
4. A name free in Retainer but taken at Resend fails `address_taken`. Another
   name then completes setup, and the first is free in Retainer again.
5. Each path in §11.3, step 5 refuses a different address. Disable, upgrade and
   uninstall then reinstall keep the address and the inbox ID.
6. A non-admin can't use the check, and one workspace can't read another's
   claim.
7. The form works by keyboard and in Hebrew. The address stays left to right.

### 11.5 Rollout

There are no real users, so there is no migration or fallback. Set
`RESEND_INBOX_DOMAIN` first (§4.8). An installation from before this change has
an inbox and no chosen address. To give it one, disable it, delete its inbox at
Resend, then upgrade it with the chosen address. Setup creates the new inbox
(§4.2, step 2). This deletes the mail stored at Resend; the events in Retainer
stay.

## Decisions

| # | Topic | Claude's draft | Codex's draft | Chosen | Why |
|---|---|---|---|---|---|
| 1 | Who sends | Routines, plus a new chat allowlist for workspace `send` tools | Approved Jobs (chat prepares, member starts) and routines | Codex | Jobs already accept workspace send tools; the allowlist is platform change the direction rules out. Claude accepted. |
| 2 | Storage | Managed source importer, full content | Generic `log_event`, body in `summary` | Claude | The summary fills timelines and context; the importer stores content apart and applies Create people. Codex accepted. |
| 3 | Import unit | One job per thread | One event per email | One sync job per email | The sync-job contract takes one `sourceItemId` (`index.ts`, `sources/service.ts`). Both accepted. |
| 4 | Ownership check | Fetch email, check addresses / `inbox_id` | Page the inbox's thread list | Reply reference is the local source item; the server checks it belongs to this installation | Addresses prove nothing with two workspaces on one message; paging is O(inbox). `GET /source-items/:item` is open to any run of the installation and checks the account (`sources/service.ts` `get`, `usable`), so this needs no platform change. Claude thought it did; it doesn't. |
| 5 | Uninstall | Delete the inbox | Keep the mailbox, resume on reinstall | Keep | Cleanup can't read KV (`queue.ts`), so the delete can't work; keeping also avoids slug reuse leaks. Deletion of the workspace becomes an operator step, confirmed 2026-12-12 (§9). |
| 6 | 409 on create | Adopt on exact `retainer:<workspaceId>` name | Fail closed | Adopt on exact name | A lost create response would otherwise block the workspace for good. Codex accepted. |
| 7 | Setup on rerun | Create, then compare KV | Read KV first | Read KV first | Avoids a second remote mailbox on re-enable or upgrade. Claude accepted. |
| 8 | Slug source | `GET /v1/schema` | `sdk.me()` | `sdk.me()` | Returns exactly ID, name and slug. |
| 9 | Polling | List threads, cursor, one checkpoint | Search by date window | List threads with 5-minute overlap, bounded pages | Resend documents latest-activity ordering; bounded pages keep under the 1,000-child cap. Both accepted. |
| 10 | Domain | Discovered from the team | Operator-supplied | Discovered | `BUNDLE_CREDENTIALS` takes one name per bundle. Codex accepted. Since 2026-12-22 the server also takes it as `RESEND_INBOX_DOMAIN` (§4.8). |
| 11 | Send recipients | Up to 50 plus CC | One recipient, no CC | One | Lean; replies use Resend's defaults. |
| 12 | Reply on outbound mail | Allowed | Inbound only | Allowed | The follow-up to an unanswered email is the common case. Codex accepted. |
| 13 | Read tools | `inbox_info` only | List threads, read thread | `inbox_info` only | Events and `get_event_content` already read mail. Codex accepted. |
| 14 | Send retries | One key from `toolKey`/`runId` | Per-phase keys from the job ID, unknown outcome after 24 h | Codex | `toolKey` is Calendar's only; admin retries can outlive Resend's window. Claude accepted. |
| 15 | Egress | Request helper + test | "Restrict to Resend's origin" | Bundle-local helper | A platform egress allowlist would be new machinery. Codex accepted. |
| 16 | Reserved names | 8 names | postmaster, abuse | RFC 2142 roles + `mailer-daemon` | One line; both accepted. Replaced 2026-12-22 by the list in §11.2. |
| 17 | Open questions | Seven | One (retention) | One | Defaults settled in the spec; beta checks moved to release. Retention decided 2026-12-12 (§9). |
| 18 | Address (2026-12-22) | – | – | Chosen by an admin at install, permanent, one per workspace (§11) | Owner decision. Slugs make poor addresses, and Resend can't rename an inbox. |
