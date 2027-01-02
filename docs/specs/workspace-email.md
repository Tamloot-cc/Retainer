# Workspace email, built in

Status: **proposed** January 2, 2027. Nothing is built. Replaces the Resend
Inbox extension ([extensions-resend-inbox.md](extensions-resend-inbox.md),
"the old spec" below).

## 1. In short

- Every workspace has email without installing anything. The server's operator
  sets the domain and the Resend key once.
- An Admin picks the address in **Settings → Connections → Email address**. The
  other email settings are there too.
- Receiving, sending, threads and agents work as they do today.
- Workspaces that use the extension move over by migration. They keep their
  address, emails, threads and agents.
- The extension is removed.

**What "turned on" means.** The feature is on everywhere, but a workspace has no
address until an Admin chooses a name. An address is permanent, and Resend
limits how many a team can have: three on a free plan, then $1 a month each on
a paid one ([pricing](https://resend.com/pricing), read January 2, 2027).
Creating one for every workspace would spend that limit on workspaces that
never use email, under names nobody chose.

## 2. Decisions

| Question | Decision |
| --- | --- |
| Who gets it? | Every workspace, once the operator has set a domain and key. Without them Settings says email isn't set up on this server |
| Is an address created automatically? | No. An Admin chooses it (§1) |
| How many addresses? | One per workspace, as today |
| Can it change? | No. Resend documents no way to change an address |
| Can it be turned off? | Yes, and on again. The address and its mail are kept (§3.3) |
| Which provider? | Still Resend Inboxes (§9) |
| Where do emails go? | To the workspace's conversation event type and contact object, from the workspace bindings. There is no separate mapping |
| How is mail received? | Polling every minute, as today. Webhooks come later (§10) |
| Do agents change? | No. `email_send`, `email_reply` and the agent's `channels.email` keep their shape and IDs |
| What about old Jobs and voice automations? | They lose email. Build this after they are removed (§8) |

## 3. What people see

### 3.1 Settings

**Email address** is a section in Settings → Connections, beside Phone numbers.
Connections is also visible in Simple view.

| State | Admin | Everyone else |
| --- | --- | --- |
| Not set up on this server | "Email isn't set up on this server." | The same |
| No address | Name field with the live availability check, a note that it can't be changed, and **Create address** | "No address yet. An Admin can create one." |
| On | The address with Copy, who to add as people, and **Turn off** | The address with Copy |
| Off | The address, "Off. New email waits and arrives when you turn this on.", and **Turn on** | The address and "Off" |
| Failing | The same as On, with what is wrong and what to do | The same as On, with "Email is delayed" |

The Connections tab must therefore be visible to every member. Today non-Admins
see it only when WhatsApp is available.

Reuse `InboxAddressField`, `FixedInboxAddress` and the name rules from
`packages/web/src/routes/extensions/inbox-address.tsx`. All copy follows
[web-localization.md](web-localization.md), and addresses stay left to right in
Hebrew.

### 3.2 Settings values

| Setting | Values | Default |
| --- | --- | --- |
| Address | A name on the server's domain, by the rules in §11.2 of the old spec | None |
| Add senders as people | Never, only people we wrote to first, everyone | Never |
| On or off | | On, once there is an address |

### 3.3 Turning it off

Nothing is received or sent while email is off. Resend keeps accepting mail for
the address, and turning email on again imports what arrived. An agent that
tries to send gets `mailbox_off`, which says an Admin can turn it on.

### 3.4 Agents

An agent connected to Retainer can do everything in §3.1:

| Action | REST | MCP | CLI |
| --- | --- | --- | --- |
| Read the address, settings and health | `GET /v1/mailbox` | `get_mailbox` | `retainer mailbox` |
| Check a name | `GET /v1/mailbox/address?name=` | `check_mailbox_address` | `retainer mailbox check <name>` |
| Create the address | `POST /v1/mailbox` | `create_mailbox` | `retainer mailbox create <name>` |
| Change settings, turn on or off | `PATCH /v1/mailbox` | `update_mailbox` | `retainer mailbox set` |

Any member can read. The rest needs an Admin, and an agent needs **Can act for
me**, the same level as installing an extension or changing its settings today
([agent-trust.md](agent-trust.md) §4). This adds no approval. The tool
descriptions and the guide say the address is permanent, so an agent asks which
name the person wants.

`check_inbox_address`, `GET /v1/extensions/resend-inbox/address` and
`retainer extension address` are removed. So are the extension's three tools.
`get_mailbox` covers `inbox_info`, and agents already send through `email_send`
and `email_reply`.

## 4. What exists today

| Part | Where |
| --- | --- |
| Create, poll, import, send | `packages/runner/src/resend-inbox.ts` |
| Address names and claims | `packages/server/src/extensions/resend-inbox-address.ts` |
| Inbox ID and scan position | `extension_kv` keys `inbox`, `scan`, `recovery` |
| Settings | `extension_installations.settings` |
| Threads, emails and their events | `source_accounts`, `source_items`, `source_revisions`, `event_bodies` |
| Agents' mailbox | `packages/server/src/agents/mail.ts`, which queues extension tool jobs |
| Old automations | `job-runtime/family-fence.ts`, `tool-roles.ts`, `voice-agents/actions.ts` |

Two facts shape the design:

1. **The installation ID is the mailbox's ID everywhere.** It is in agent
   versions, triggers, saved actions and threads.
2. **Importing needs an extension run.** `Sources` takes its permissions,
   mapping and fencing from the run. A built-in feature has none.

## 5. Design

### 5.1 Ownership

A new server folder, `packages/server/src/mailbox`, in the core layer. It owns
the address, settings, scan state, importing and sending.

- It uses `sources` to store emails and `schema` for the workspace bindings.
- `agents` uses it through its public interface. `mail.ts` keeps its
  `MailAdapter` contract and stops reading `extension_installations` and
  `source_bindings`.
- It knows nothing about agents. Incoming mail reaches triggers through
  `captureIncomingEmail`, which importing already calls.
- Add the folder to `scripts/check-layers.mjs` and `ARCHITECTURE.md` §8.

### 5.2 Data

One new table, `mailboxes`, with row-level security and one row per workspace:

| Column | Notes |
| --- | --- |
| `id` | The installation ID for migrated workspaces, so every stored reference stays valid |
| `workspace_id` | Unique. Cascades when the workspace is removed for good |
| `name`, `domain` | `name` is unique on the server. Replaces `resend_inbox_addresses` |
| `provider_inbox_id` | Empty until Resend has created the inbox |
| `source_account_id` | The `source_accounts` row that holds its emails |
| `status` | `creating`, `on`, `off` |
| `create_people` | `never`, `contacted_first`, `everyone` |
| `scan`, `recovery` | The positions from `extension_kv`, same shape |
| `lease_until`, `fence` | One worker per mailbox |
| `last_received_at`, `last_error`, `last_error_at` | Health. A fixed code, never Resend's own text |
| `created_by`, `created_at`, `updated_at` | |

`resend_inbox_address_checks` and `retainer_resend_inbox_name_taken` move with
the feature and are renamed. Names stay claimed when a mailbox is off. The
blocked names stay as they are.

### 5.3 Creating an address

1. In one transaction, check the name and the workspace bindings, then insert
   the row as `creating`. The unique name decides between two workspaces.
2. Call Resend outside the transaction. The inbox is named
   `retainer:<workspaceId>`, as today.
3. Save the inbox ID and source account, and set the status to `on`.

If the request dies in between, the next worker pass finishes it. A repeated
create finds the inbox by its exact name and adopts it, so a retry never makes
a second one.

| Problem | Result |
| --- | --- |
| Address used by someone else at Resend | `address_taken`. The claim is released |
| Team's inbox limit reached | `inbox_limit`: "This server has no free email addresses. Ask its operator." The claim is released |
| Workspace has no conversation type bound | `workspace_bindings_required`, with how to set it up |
| Resend unavailable | Stays `creating`, and the worker tries again |

### 5.4 Receiving

A worker pass runs every minute over mailboxes that are `on`. A security-definer
function finds the due workspaces, as `retainer_recordings_due` does for
recordings. Each mailbox is leased with a fence.

The scan rules in §4.3 of the old spec move over unchanged: newest first, a
five-minute overlap, at most ten pages a pass, and a daily recovery pass over
emails that were listed but never imported. Two parts get simpler:

- Importing happens in the same pass, in small batches with a time budget. There
  is no job per email.
- One failing email is recorded and retried by the recovery pass. It doesn't
  stop the others, and one workspace's failure doesn't stop the next.

If the conversation type is unbound or archived later, the scan doesn't move.
Health says what to fix, and nothing is lost.

### 5.5 Importing

Split `Sources` in two. The inner part reserves items, matches people and writes
the event, given an account, a mapping and an actor. The outer part is today's
extension caller, which adds the run, release and binding checks. The mailbox
calls the inner part with a mapping built from the workspace bindings:

- **Event type:** the bound conversation type, with `medium` set to `email` when
  the type has it.
- **People:** the bound contact object and its emails field. Without one, emails
  are imported with addresses only.
- **Actor:** an `integration` actor set by the server. Its values keep the rank
  they have today.

Each email stays one event. The title, content header, reply reference and limits
stay the same, because agents read them.

New events keep the channel the extension used,
`source:0ced3312-0fca-40da-aad8-3c0e43e764a7`. The constant is renamed and gets a
built-in label, **Email**. This leaves imported events untouched and keeps saved
filters working. Everything that looks the label up in `extension_installations`
must use the built-in one (`records/aggregate.ts`, and the web's `names.ts` and
`branding.tsx`).

### 5.6 Sending

The mailbox gets its own `OutsideService`, like `AgentWhatsApp` in
`agents/whatsapp-send.ts`, in place of the extension queue:

1. Grant the saved action in a transaction. Check there that the mailbox is on,
   and that a reply's email belongs to its source account.
2. Send once: create a draft, then send it, with idempotency keys made from the
   action ID.
3. Settle the action. A refusal is a failure. An answer that never came stays
   `unknown` and is never sent again automatically.

The safeguards in §4.5 of the old spec still apply: no caller can name an inbox,
a sender or a Resend ID. Limits stay at one recipient per email, 18,000
characters of text and 24,000 of HTML.

### 5.7 The Resend client and its key

One client with a fixed host and a closed list of operations, moved from the
runner. It is the only code that holds the key. Keys, headers and raw responses
never reach logs, errors or clients.

- **Self-hosted:** the API and worker call Resend directly.
  `RESEND_INBOX_API_KEY` and `RESEND_INBOX_DOMAIN` keep their names and move to
  the server. Setting only one is a startup error.
- **Hosted:** the functions with a database have no internet route. They call the
  existing `customer-egress` function, which has internet but no database. It
  gets the key and the closed list as new request kinds. It returns an email's
  text already cut to the event limit, so large mail fits in a Lambda response.

**One safeguard gets weaker.** Today only the sandboxed bundle gets the key. On a
self-hosted server it will be in the server process, beside the other provider
keys. Resend has no key limited to one inbox, so the ownership check in §5.6 and
the two-workspace test (§11) matter as much as before.

## 6. Migration

There are no outside users to support, so there is no period with both versions.
One release adds the feature, moves the data and stops the extension.

1. **Create a mailbox** for each installation that holds an address. Use the
   installation ID as its `id`, and copy the name, `createPeople`, the inbox ID
   and scan position from `extension_kv`, and the source account.
2. **Set its status:** `on` for an active installation, `off` for a disabled or
   uninstalled one. A claimed name with no inbox yet becomes `creating`.
3. **Retire the installation:** set it to `uninstalled` and cancel its queued
   jobs. Keep the row, since old runs and actions point to it.
4. **Open a recovery pass** on each mailbox. It imports emails whose job was
   cancelled.
5. Leave `source_*` rows, events, `job_threads` and agent versions as they are.

Agent versions also store the extension's tool grants. Live versions must keep
sending without being published again. Either the adapter stops using those
grants or the migration rewrites them.

A send in flight during the switch settles as `unknown`, as with any lost answer.

**Before release**, compare each workspace's extension mapping with its workspace
bindings. If they differ, new emails would go to another event type. Fix the
bindings first.

**Going back** is a fix forward. The old code can't read `mailboxes`. Nothing is
deleted at Resend, so a bad release delays mail but doesn't lose it.

## 7. What is removed

- The bundle: `resend-inbox.ts`, its contract and tests, the registry entry, its
  part of `build-extension-artifacts.mjs`, and `artifacts/extensions/resend-inbox/`.
- The address hooks in `extensions/service.ts`, and `RESEND_INBOX_API_KEY` in
  both launchers and `docker/compose.extensions.yml`.
- The extension's card, name and icon in the web app.
- The Resend Inbox text in `docs/extensions-execution.md`, `docs/guides/agents.md`
  and the agent guides. The guides point to `get_mailbox` in place of
  `list_extensions`.
- `resend_inbox_addresses`, in a later migration, once the release is stable.

In `retainer-cloud`: take the bundle out of `extension_bundles`, the release
scripts and the deploy workflow. Give the key to `customer-egress`, and the
domain to every function that serves or runs mail. `api`, `consolidate`,
`extensions` and `ops` may already call `customer-egress`. `agents` isn't on that
list, so add it if sends run there. An operator applies these changes before the
release.

## 8. Order of work

**First, remove the old automations** (PR #579, a parked draft). It deletes the
old Jobs and voice code that uses the extension, and it edits many of the same
files. Building this first would mean porting email into code that is about to go,
then resolving the conflicts.

If #579 has to wait, build this anyway and let old automations lose email. Their
sends fail with an error that says to move to an agent.

Then two pull requests:

1. **Prepare.** Split `Sources` and add the client and egress operations. Nothing
   changes for users. Apply the `retainer-cloud` changes after it ships.
2. **Switch.** The feature, Settings, REST, MCP, CLI and SDK, the agents' adapter,
   the migration, the removals and the docs.

## 9. Alternatives

| Option | Why not |
| --- | --- |
| Install the extension automatically in every workspace | Least work, but it stays an extension: a hidden install, its own mapping, the 64 KiB run limit and a minute's wait to create an address |
| Move only the settings into Settings | Two places would own one feature, and it would still need installing |
| Receive the whole domain and sort it ourselves | Removes the address limit, but Retainer would have to build threads, sent mail and routing of every workspace's mail. Look at this again if the limit or its price becomes a problem |
| Create an address for every workspace | §1 |

## 10. Later

- **Webhooks** for faster receiving. Resend sends `inbox.email.received` with the
  inbox ID, and a built-in endpoint can route by it, which an extension couldn't.
  Polling stays as the backstop.
- Updating the sender name when the workspace is renamed.
- Repeating a lost send safely, now that its key comes from the action.
- Attachments, Cc, several addresses and the customer's own domain.

## 11. Acceptance criteria

Tests use real Postgres and a fake Resend. No test sends a real email.

1. A new workspace has the section in Settings with nothing installed. An Admin
   creates an address there, and through MCP and the CLI.
2. Two workspaces asking for one name at once: one gets it, the other gets
   `address_taken`.
3. A create that dies after Resend answered is finished by the worker, with one
   inbox at Resend.
4. At the inbox limit, creating fails with `inbox_limit` and the name is free
   again.
5. An incoming email becomes one event, links the right person and wakes the right
   agent. Two workers running at once don't import it twice.
6. Each **Add senders as people** value behaves as it does today.
7. Turning email off stops receiving and sending. Turning it on imports what
   arrived.
8. A workspace can't read, or reply to, another workspace's email, even when both
   are on the same message.
9. One failing email or workspace doesn't stop the others, and its error shows in
   Settings and `get_mailbox`.
10. Running one send twice at once sends one email. A lost answer stays `unknown`.
11. Upgrade test: an installation with emails, a live agent, an open thread and a
    queued import. Afterwards the agent sends and answers in that thread without
    being published again, and the queued email arrives once.
12. Viewers and Editors see the address but can't change it, in every interface.
13. Settings works in English and Hebrew, and in Simple view.

After release, check on hosted that each migrated mailbox is on and polling
without errors. A live send needs the owner's approval.

## 12. Open questions

1. Is choosing a name the right meaning of "turned on" (§1)? This spec assumes so.
2. Should this wait for #579 (§8)? This spec recommends it.
3. When the addresses run out, do we pay for more, or move to receiving the whole
   domain (§9)? This doesn't block the work, but no new workspace can get an
   address past the limit.
