# Changelog

All notable changes to Retainer are listed here. Versions follow
[semantic versioning](https://semver.org); before 1.0, a minor version may
include breaking changes.

## 7.0.0

### Breaking changes

- **Pages show the record live.** A page now has at most one record type and a
  list of its fields, in place of parameters, inputs and links with their own
  frozen data. There is one link for each page and record, and it never
  expires.
  - `POST /v1/pages/{id}/links` is now `POST /v1/pages/{id}/share`, and
    `POST /v1/page-links/{id}/revoke` is now `/stop`.
    `GET /v1/page-links/{id}` is removed.
  - The 17 MCP page tools are now seven: `list_pages`, `get_page`, `save_page`,
    `publish_page`, `share_page`, `change_page` and `list_page_answers`.
- **Jobs are never `stuck`.** That state is removed. A live job whose run fails
  keeps its state, carries an `error` and tries again by itself. Lists take
  `failing`, and stats count it apart from the states.
- **Agent view replaces Developer view.** The View control has three levels:
  Simple, Standard and Agent. Agent view shows everything Developer view did,
  and also how agents read each record, list, dashboard, page and automation.
  API names on the Schema page, an extension run's technical details, a plan's
  code and raw tool output in a preview moved there from Standard. A browser
  that had Developer chosen starts in Simple.

### Before you upgrade

- **Back up the database if you use Pages.** The upgrade converts pages and
  links, and removes the old frozen link data. A link keeps its address and
  starts showing the record as it is now. For each page and record, only the
  newest link stays open. Expired links, and links with no record on a page that
  needs one, close. Text, number, date and yes/no inputs no longer fill a page:
  put that text in a field on the record.
- **Upgrade the CLI and SDK** to npm 7.0.0. The page commands of 6.0.0 do not
  work with this server.
- **Reconnect agents that list the old page tools.** Some apps, such as Claude
  Desktop, keep the old list until then.
- **Self-hosted extensions.** Take the new `docker/compose.extensions.yml`
  together with the image. It keeps one sandbox run from cutting off another's
  API calls.

### Added

- **Ask an agent for a page.** An agent makes, publishes and shares a page over
  MCP or the CLI, and nothing waits for approval. In the web app, **New page**
  opens the chat, and **Edit with agent** opens a chat beside the page that shows
  each change. Pages can have their own images, fonts, CSS and scripts, and can
  go back to an earlier version. See [Pages](docs/pages.md).
- **One agent on every channel.** An automation can be one agent that answers
  calls, WhatsApp and email, and also follows its own people over time. It has
  one page, and its instructions and abilities work wherever it does. Turn each
  channel on or off, and read its emails, chats and calls in one list.
- **More that automation agents can do.** They can search the web, make personal
  links to published pages, send WhatsApp templates, send designed email from
  the workspace inbox, email named contacts outside the workspace, and
  remember facts.
- **WhatsApp agents see photos and PDFs**, and can leave a message such as
  "thanks" without an answer. The conversation says why.
- **WhatsApp page.** Everyone in a workspace can read the chats on its WhatsApp
  numbers: what people wrote, what automations sent, and whose chat each one is.
  An Admin turns it on under **Settings → Connections → Phone numbers**. Agents
  and scripts read the same with `list_whatsapp_chats` and `get_whatsapp_chat`,
  `/v1/whatsapp-chats`, the SDK and `retainer whatsapp chats`. The page is
  read-only. A workspace that already chose its Simple links can add it under
  **Settings → Workspace**.
- **Pages in Simple view.** The sidebar links to Pages when the server has a
  Pages address. An admin can hide the link, and a workspace that already chose
  its Simple links can add it under **Settings → Workspace**.
- **Phone numbers in Settings.** Admins see the workspace's phone numbers under
  **Settings → Connections**, whether each works with WhatsApp, and the
  automation it belongs to.
- **Pick an event list's source.** The Source filter of an event list offers
  the sources the list has, by name, instead of taking stored text. Agents and
  scripts list them with `groupBy: "channel"` on `aggregate_records`,
  `POST /v1/objects/{type}/aggregate` and `retainer records aggregate`.
- **Tamloot matches people by phone** as well as email, and links people you add
  later. One setting chooses which meetings to import.

### Changed

- **Dashboards open on a dashboard.** The Dashboards page shows the last
  dashboard you had open, with the others as tabs above it. The open tab's menu
  chooses which one opens first, moves it, shares, renames or deletes it. A
  workspace with none gets suggestions from its own objects. In chat, **Pin** is
  now **Save dashboard**.
- **Event lists name every source.** The Source column reads "Zoom" and
  "Automation" instead of `zoom` and `voice_agent`. Saved filters and links are
  unchanged.
- **Newer models.** The workspace agent uses Claude Opus 5.6 and meeting notes
  use Claude Sonnet 5.6 unless you set another model. WhatsApp agents and Jobs
  cache the shared part of their prompts, which lowers their cost.
- **A calmer web app.** Shorter, plainer text and errors, help behind info
  buttons, one button for the agent chat, and right-to-left Hebrew chats. It
  opens with far fewer requests.
- **Signing in again on the same device** replaces its earlier CLI connection,
  so connected apps no longer pile up.

### Fixed

- **Connections recover.** A later success clears an earlier failed run, and Jobs
  keep running meanwhile. Only a rejected credential or a disconnected account
  stops them.
- **Signing out one device** no longer signs out the others.
- **Plans that lack a permission are refused when saved**, with the step named,
  instead of failing in every run. Running jobs follow a trusted agent's edits.
- **Deleted WhatsApp chats stay deleted.** An agent no longer gets the last
  messages of a chat whose conversation was deleted when the same number writes
  again within 48 hours.
- **Resend Inbox recovers from a deleted inbox.** If the inbox was deleted at
  Resend, enabling, upgrading or reinstalling the extension creates a new one at
  the workspace's address. Before, setup kept pointing at the missing one.

## 6.0.0

### Breaking changes

- **One undo for everything.**
  `POST /v1/automations/requests/{id}/undo` is removed. Use
  `POST /v1/undo/{id}` with the `undo.id` of the change's result, which also
  takes back changes to views and dashboards. An automation status now
  returns `undo.id` instead of `undo.requestId`.
- **Elevation covers several workspaces.** Starting one takes `workspaceIds`
  instead of `workspaceId`, so CLI 5.0.0 cannot open an elevation on this
  server.
- **Calendar results.** `calendars[].busy` is removed. Read
  `availability[].busy`, which includes records that block time. Change Job
  plans that read the old field.
- **Other response changes.** `DELETE /v1/dashboards/{id}` returns what was
  deleted and its `undo` instead of `204`. `waitingFor` in an automation
  status can be `phone_number` or `admin` as well as a member.
- **Approval forms for automations are removed.** A connection either acts
  for its person or gets a link to where they decide.

### Before you upgrade

- **Upgrade the CLI and SDK** to npm 6.0.0.
- **Self-hosted extensions.** Deploy the new extension bundles together with
  the server. Installations upgrade to them by themselves; one that needs
  input or an admin's decision says so on its extension page. See
  [extension upgrades](docs/extensions-execution.md#automatic-upgrades).
- **Resend Inbox.** If you offer it, set `RESEND_INBOX_DOMAIN`.

### Added

- **Pages.** Publish an HTML page, share it by public or personalized links,
  and read what visitors answer, from the web app, MCP, the CLI
  (`retainer page`), the SDK and REST. It needs an address of its own:
  set `RETAINER_PAGES_ORIGIN` ([setup](docs/self-hosting.md#pages)). Without
  it, everything else works as before.
- **Agents that act for you.** With **Can act for me** on, a connected agent
  builds, tests, publishes and edits automations and voice agents without
  approvals. Home and email say what changed, and undo takes it back. Another
  member's account still waits for that member. It is on by default for new
  connections; existing connections start with it off.
- **People in records.** A member field assigns records to people in the
  workspace, with pickers, filters, boards, views of your own work and
  "Assigned to you" on Home. Agents, Jobs and voice agents can use it.
- **Calendar.** Objects can appear on the calendar as layers you can show and
  hide, you can view selected members' records, and records can block time
  so they count in availability.
- **Simple view**, now the default: a short sidebar, a daily Home and plain
  lists. Admins choose its sidebar links. Standard, Developer and Agent views
  are still there.
- **Hebrew.** The whole web app is in English and Hebrew, with right-to-left
  layout. Each person chooses their language.
- **A Recordings page** with a live microphone level.
- **Choose the workspace's email address.** An admin picks the name when
  installing Resend Inbox, with a live availability check, and it can't be
  changed later.
- **More for the CLI.** Create, update and delete saved views and
  dashboards, among other new commands
  ([npm changelog](CHANGELOG.npm.md)).
- **Automation usage.** The list shows which automations use a phone, an
  agent or a model.
- Database logins can use AWS RDS IAM authentication.

### Changed

- **A signed-in CLI writes without elevation.** Records, events and memory
  follow the person's current role, and writes are recorded as the agent's.
  Access management, destructive actions and pending decisions still need a
  person.
- **Fewer questions when building automations.** Changes that give no new
  power apply at once, and other decisions are asked in the client you are
  using.
- **Voice agents wait longer before they answer or say goodbye.** Calls start
  with GPT-Live's `speech_eagerness` at `low`, and every voice agent gets
  rules for interruptions, pauses and when a call is over.
- **Lists, record pages and messages.** Rows open in a side panel or a full
  page with a way back, rows can be one to three lines high, and messages
  appear as toasts instead of banners.
- Server and npm releases are versioned separately. Extensions now declare a
  runtime contract, so a later server release does not by itself require new
  extension releases.

### Fixed

- Extensions can give work to the agent on hosted and split deployments.

## 5.0.0

### Breaking changes

- **Single-record delete previews are removed.** The `delete` kind of
  `POST /v1/record-actions` and `POST /v1/record-actions/confirm` and the
  corresponding SDK inputs and preview page are removed. Upgrade CLI
  versions 2.0.0 and older to 4.0.0 before upgrading the server.
  `retainer record delete <record> [<record> ...] --reason <reason>` now
  files a deletion request in the Review inbox. SDK callers can use
  `requestDeletion({ recordIds, reason })`.
- **Automation reviews and actions return data instead of sentences.** This
  changes the REST, SDK, MCP and CLI `--json` responses. Each item has a
  `kind` or `code`, or the IDs of its field, and keeps the English sentence
  in `text`.
  - `access` on Job plan versions, jobs and prepared jobs, and `newPower` on
    draft reviews, are lists of objects.
  - `match`, `hear` and `change` in a voice agent's disclosure are lists of
    objects.
  - `publisherBlocker` on draft reviews and `blocker` on voice publication
    reviews are `{ code, text }`.
  - `changes` is removed from draft reviews.
  - `canPublish` and `canDecideAccess` on voice publication reviews are
    replaced by `actions`, which says whether the caller may `publish`,
    `request`, `allow`, `decline` or `review`, with a `code` when they may
    not.

### Before you upgrade

- **Self-hosted extensions.** 5.0.0 runs only extension releases that accept
  the 5.0 server line. Deploy the new extension bundles and upgrade every
  installation, including disabled ones, before you switch the server. An
  installation left on an older release stops running its work. See
  [extension compatibility](docs/extensions-execution.md).

### Added

- **Counts and allowed actions for automations.** The automation list counts
  the jobs that need attention by reason, and says whether you can retry or
  stop them.
- **Details in run history.** Actions show the appointment time, the email
  recipient and subject, the WhatsApp template or the number called.

## 4.0.0

### Breaking changes

- **Extension AI access.** The workspace-wide setting and its API and SDK
  methods (`extensionAiConsent` and `setExtensionAiConsent`) are removed, as
  are `aiConsent` on an extension install and `AiConsentRequired` in
  `@retainer/extension`. Installed extensions can use their declared AI
  capabilities. An upgrade adding model or agent access waits for an admin
  to apply it.
- **Some automation changes no longer wait for a decision.** Pausing,
  resuming and other reversible changes apply as soon as they are requested.
  Stopping a single job also applies at once and cannot be undone, so confirm
  with the person before you request it. Stopping a plan with live jobs still
  waits for a decision.
- **Reading a setup's status can publish it.** When an edit adds no new power
  and passes its checks, its author's next status read with write access
  publishes it. This applies to `get_automation_status`,
  `retainer automation status` and
  `GET /v1/automations/requests/:id/status`. Monitor with a read-only
  connection if an edit should not go live yet.

### Before you upgrade

- **Self-hosted extensions.** 4.0.0 runs only extension releases that accept
  the 4.0 server line. Deploy the new extension bundles and upgrade every
  installation, including disabled ones, before you switch the server. An
  installation left on an older release stops running its work. See
  [extension compatibility](docs/extensions-execution.md).
- **Voice edits waiting for publication.** Publishing an edit prepared before
  the upgrade can return `voice_uses_changed`. Read the agent again with
  `voiceAgent(id)`, review where it is used, and pass its
  `review.impactDigest` as `reviewImpact`.

### Added

- **Phone people for any purpose.** A Job can give each call its own opening
  and up to 24,000 characters of instructions, so one voice agent can place
  every kind of call.
- **Lighter automation changes.** Edits that add no new power apply without a
  decision. When a receipt offers undo, use `retainer automation undo`,
  `undoAutomationChange` in the SDK or `undo_automation_change` over MCP.
  New power still waits for one decision. Requests can carry a short note.
- **Redesigned Automations.** The list, each automation, its runs, versions
  and decisions have new screens. People can take back answers and notes a
  job has not read, decline drafts and restore earlier versions.
- **Family-scoped Jobs.** A plan can limit a job and its agent to one family
  and their records. Plans can also be larger.
- **Voice booking.** Voice agents can book visits without guests and send a
  WhatsApp confirmation to people who opted in.

### Changed

- **Every event from an imported calendar becomes a calendar entry**,
  including private ones and ones without guests. Calendars set to block
  booking still show busy time only.
- The Clinic and Real Estate templates use objects of their own domains.
- Workspace navigation, Home review and the records toolbar are simpler.

### Fixed

- A refused Job plan names the fields at fault, and the Jobs guide lists the
  input schema keywords that work.
- The voice guide no longer tells agents to reveal a call's purpose in the
  greeting.

## 3.0.0

### Breaking changes

- **Jobs replaces Routines.** Use Jobs for new plans, schedules, and ongoing
  work. Upgrading deletes Routine definitions, schedules, enrollments, run
  history, pending reviews, direct Routine model usage, and tool payloads.
  Migrate any work you want to keep before upgrading. Job plans and their
  shared daily quota counter carry over. Use `RETAINER_JOB_MODEL` and
  `RETAINER_JOB_MODEL_CALLS_PER_DAY` for new configuration. Existing values
  in the corresponding `RETAINER_ROUTINE_*` settings still apply when the
  Jobs settings are empty or unset.

- **Customer agents are now voice agents.** The REST routes move from
  `/v1/customer-agents` to `/v1/voice-agents`. The MCP tools, the MCP guide,
  the `feature` value in `prepare_build` and the SDK types and methods change
  the same way, for example `get_voice_agent` and `voiceAgents()`. Their
  conversations are logged on the `voice_agent` channel. Upgrading renames
  the stored data.

Upgrade the voice and agent containers together with the server: they call
the renamed routes. If the server answers calls or WhatsApp, then point each
Twilio number, WhatsApp sender and TwiML app at
`/voice-agents/hooks/twilio/…`. Conversations fail until both are done. Update
saved views, Jobs and integrations that filter events on the `customer_agent`
channel.

### Added

- **Build and manage automations from any client.** Prepare Voice reception,
  scheduled Jobs and follow-up together. Resume the same setup in Web Chat,
  CLI Chat, Codex or Claude Code, or use the CLI and SDK. Approve each
  customer-facing decision in Retainer.
- **Retire follow-up while reception keeps answering.** Review each affected
  rule and choose whether existing jobs finish or stop. Automations retains
  the decision and shows its status on retry. Archive unused plans and Voices
  or review an eligible permanent deletion.
- **Schedule one-off work and follow up after a call.** A one-off can start at
  a reviewed local date and time. An answered call can start or wake the
  matching contact's job. An approved timing or instruction edit can keep the
  original rule running while the edit is reviewed.

- **See why a voice agent's conversation went as it did.** Each conversation
  keeps what the agent knew, every action with its result, and a call's trace.
  Read one with `GET /v1/customer-conversations/:id`, `customerConversation(id)`
  in the SDK or the `get_voice_conversation` MCP tool.
- **Voice agents know who is calling.** The agent is told the customer's
  number and whether it matches a record, and a matching number is enough to
  share that customer's own information. A parent's number also reaches their
  children's records, such as appointments. A conversation is linked to the
  one contact its number matches.
- **Voice agents can use the address on file.** An extension tool's text input
  can take a record's primary email address or phone number.

## 2.0.0

### Breaking changes

- **Extension access and upgrades.** Extensions now apply upgrades automatically
  and use workspace-wide AI consent. The SDK removes `turnOnExtension` and
  `approveExtensionAccess` and changes the `upgradeExtension` input. Update
  integrations that manage extensions to use the new setup and bindings APIs.

### Added

- **Jobs at scale.** Run a plan for matching records, control re-entry and
  sending, and monitor, stop, or retry work from redesigned Jobs screens.
- **Live research with treg.** Agents and Jobs can search and enrich people,
  companies, and public web sources through routed treg tools.
- **Calendar improvements.** View all-day and multi-day events, drag to schedule,
  find free time, and inspect meeting details and responses.
- **CLI approvals.** Approve unattended CLI work with a passkey and receive
  approval requests by email when configured.
- **LinkedIn conversations.** Companion can sync threaded LinkedIn messages
  and match contacts while preserving case-sensitive identifiers.

Before upgrading a self-hosted server, check installed extension compatibility
and review the changed extension setup and access controls.

## 1.1.0

### Added

- **Draft and review Jobs.** Create a one-off Job or propose a shared plan
  from web Chat, OAuth MCP, CLI Chat, or the CLI. Review the exact draft,
  check validation, and dry-run it with sample data. The CLI provides
  `retainer job-plan prepare`, `draft-status`, and `preview`. Approval,
  account consent, trigger activation, and Start happen in the browser.
- **Run and manage Jobs.** Start work on a record or a reviewed batch,
  schedule shared plans, and inspect runs, actions, and questions. Jobs can
  use approved Calendar and installed extension tools. Workspaces can opt
  in to moving new manual starts to Jobs while their legacy schedules,
  enrollments, and history remain available.
- **Markdown and workspace schema controls.** Format text fields as Markdown
  and bind contact and conversation features to existing workspace objects.
  Operators can release unique values held by a deleted record.
- **Workspace chat and recording.** Use skills, mention contacts, and choose
  suggested replies. Recording is enabled by default for new workspaces
  where the server supports it.

Before upgrading a self-hosted server, check that installed extensions and
pending cleanup support 1.1.0. See [extension compatibility](https://github.com/Tamloot-cc/Retainer/blob/main/docs/specs/extensions.md#13-repository-layout-and-deployment).

## 1.0.0

Before upgrading a self-hosted server, check that every installed extension
and every release with pending cleanup supports 1.0.0. See
[extension compatibility](https://github.com/Tamloot-cc/Retainer/blob/main/docs/specs/extensions.md#13-repository-layout-and-deployment).

### Breaking changes

- **Facts without event citations.** The API now returns an empty `sources`
  array for a fact without event citations. It no longer returns an internal
  note as a source or exposes the `internal` flag. Use `writtenBy` for the
  fact's author. The upgrade removes the old synthetic notes.
- **Extension lifecycle functions.** New extension releases can no longer
  hand tasks to the workspace agent from configure, disconnect, or uninstall
  functions.
- **Gmail connections.** Gmail requires a Composio mailbox binding. Reconnect
  old Nango mailboxes through Composio. The connections API no longer returns
  `requiresGmailReconnect`.

### Added

- **Correct synced events from the CLI, SDK, or MCP.** Workspace admins can
  change the title or summary of a synced event. Run
  `retainer event correct <event> --file correction.json`. The correction
  survives subsequent syncs.
- **Meeting recording, transcripts, and notes.** Record from the web app or
  Companion, or upload audio. Search speech as event content, name speakers, and
  jump to the audio from a transcript. Admins can enable AI notes and configure
  how Retainer remembers facts and links the people who took part.
- **WhatsApp Business sync.** Connect a business number to capture new
  one-to-one messages and reply from Retainer within WhatsApp's reply window.
- **Customer agents.** Build and preview agents in chat, review their access,
  and publish them for voice calls, WhatsApp, or public web links where
  configured. Retainer saves customer conversations as events.
- **The workspace agent on WhatsApp.** On configured self-hosted servers,
  members can link a verified number and use the agent with their workspace
  permissions.
- **Facts on Home and more calendar imports.** Browse new shared facts in the
  activity feed. Google Calendar can import meetings with guests who do not
  yet have a workspace record, with a separate busy-time-only option.

## 0.2.0

Before upgrading a self-hosted server, verify that every installed extension
and outstanding cleanup references a release that supports both server lines.
The server also recognizes exact retained releases listed in its reviewed
compatibility records.
See [extension compatibility](https://github.com/Tamloot-cc/Retainer/blob/main/docs/specs/extensions.md#13-repository-layout-and-deployment).

### Added

- **Workspace tools in the CLI and SDK.** Prepare routine, extension, and
  enrichment drafts, check their status, and open them for review in the
  browser. New CLI chats can hand work off to workspace chat. Existing
  chats keep the tools they started with.
- **Review routine and record actions before applying them.** Prepare a
  routine run or enrollment from the CLI or SDK and confirm the exact
  targets in the browser. The CLI also lists, shows, and stops enrollments,
  and supports explicit elevated execution. Review links show the impact
  of record merges and deletions before confirmation.
- **More workspace data in the CLI and MCP.** Use the CLI to work with
  workspace records, facts, events, files, and saved views. Workspace MCP
  exposes additional reads and routine enrollment tools.
- **Routine enrollments and builds in chat.** Build routines as inactive
  proposals, review their first steps, and start ongoing work on selected
  records. Enrollment history shows what ran and when input is needed.
- **Workspace calendars and Google Calendar.** Use the Calendar page to
  see workspace events and choose which connected Google calendars sync.
  Gmail connections now use Composio. Members with an existing Gmail
  connection need to reconnect to grant access again.

- **Draft and send email from Gmail.** When connecting Gmail, a member can
  allow drafting and sending, which also asks Google for `gmail.compose`. The
  Gmail extension then offers two member tools, `gmail_create_draft` and
  `gmail_send_email`, for new messages or replies in a Conversation's thread.
  The workspace chat can use them for the member who connected. Each call
  sends at most once, even when a worker takes it over. New
  `POST /v1/extensions/:id/runtime/gmail/compose` for the tools,
  `allowSending` on `POST /v1/extensions/:id/connections/gmail/authorize`,
  `RetainerClient.authorizeGmail(id, historyDays, allowSending)` and
  `RetainerClient.composeGmail()`. Migrations 0183 and 0184 add
  `gmail_outbox`. See `docs/specs/extensions-gmail.md`.

### Removed

- **The Last Contact extension.** Its release, its `lastContact` manifest
  capability, `POST /v1/extensions/:id/runtime/last-contact` and
  `RetainerClient.reconcileLastContact()` are gone. A manifest that declares
  `lastContact` no longer validates, and published catalogs skip Last
  Contact releases. Migration 0181 uninstalls existing Last Contact
  installations; their date fields stay as ordinary fields that an admin can
  delete. Migration 0182 drops `assertion_dependencies`, which only it wrote.
- **`forget`, the hard delete for privacy requests.** `POST /v1/records/:id/forget`,
  the web app's "Erase for privacy…" action and `RetainerClient.forget()`
  are gone, together with the suppression list, event identity tombstones
  and the `RETAINER_SUPPRESSION_KEY` and `RETAINER_SUPPRESSION_PREVIOUS_KEYS`
  settings, which are now ignored. Deleting a record hides it; deleting the
  workspace removes everything. Any email or phone can be written again,
  and `409 suppressed` no longer occurs.
- `POST /v1/files/erasure-status` and `RetainerClient.fileErasureStatus()`.
- **"Clear all" for personal memory**, `POST /v1/records/me/forget` and
  `RetainerClient.clearMyMemory()`. A person removes their own facts one at
  a time. Leaving a workspace no longer deletes the person's personal
  memory there: it stays private to them and comes back if they are added
  back. See `docs/specs/remove-forget.md`.
- **What `forget` left behind.** Migrations 0171 and 0172 rewrite its
  leftover rows and drop its tables and database privileges. The error code
  `source_erased`, the routine run status `erased`, the change operation
  `forget` and the participant reason `suppressed` no longer occur, and are
  gone from the shared types and the SDK. New runs no longer end with the
  code `run_erased`; a run that did before now reads as `stopped` and keeps
  that code. An event's channel and external ID can no longer be changed at all.

## 0.1.1

### Workspace agent and dashboards

- Chat with the workspace agent in Retainer or run `retainer agent chat`.
  CLI chats can read within the signed-in account's permissions. Writes
  require an active elevation for the workspace.
- Ask the workspace agent to build a live dashboard. Save dashboards to
  the workspace and reopen them with fresh results from Retainer.
- Routines and extensions can give the workspace agent a task. Routine
  run history shows the resulting agent conversations.

### API, SDK, and docs

- Upsert multiple records in a single request with
  `POST /v1/records/upsert`, `RetainerClient.upsertRecords()`, or the
  `upsert_records` MCP tool. The response includes a result for each input.
- The documentation site includes setup guides, the REST reference with
  an OpenAPI contract, and dedicated CLI and TypeScript SDK documentation.

### Extensions and hosted operations

- Extensions can add record buttons, including on-demand company and
  person enrichment. Upgrade previews preserve valid destinations, and
  run history shows inputs and outputs.
- **Extension SDK import change:** import `modelClient` from
  `@retainer/extension/model` and add `@anthropic-ai/sdk` to bundles that
  use it. Existing deployed first-party extension releases with a
  compatibility range covering `0.1.1` can continue to run.
- Hosted upgrades can apply reviewed independent migrations while
  serving traffic. Preflight checks all admitted builds before online DDL,
  and the schema-lock path keeps supported session reads available.

## 0.1.0

The first release.

### Server (`@retainer/server`, Docker image)

- Schema as data: objects and fields are rows, changed only through a schema
  engine that applies additive changes at once and holds destructive ones
  (rename, remove, required, unique) for a person with `admin` to approve.
  Each change keeps its diff, with labels, in the schema history. A new
  workspace starts empty apart from hidden system types.
- Templates: `starter` (Person, Company, Task and the `conversation` event
  type) and `sales`, `services`, `clinic`, `real_estate` and `recruiting`,
  which extend it. A template is a one-time copy into an empty workspace.
  A person or operator can pick one when creating a workspace. An agent's
  `apply_template` is a proposal, and approving it rechecks that the
  workspace is still empty. After migrations, the server brings existing
  workspaces up to the release's system definitions.
- Assertion-backed records: every field value is the winner among assertions
  from people, integrations and agents, with precedence, `observed_at`
  ordering and a review queue for agent values that would overwrite people.
  Field types include composite emails, phones, links, names, addresses and
  money, relations (with polymorphic and many-to-many fields) and `files`.
- Events: event types are objects of class `event`, such as Starter's
  `conversation` with its `medium` (meeting, call, email, message).
  `log_event` takes a channel and external ID, so logging a source twice
  returns the same event. Participants are matched on normalized emails and
  phones, and `about` links the records an event concerns. Logging an event
  again adds the participants and `about` records it was missing and
  resolves participants that had no match. Relation fields with
  `rollUpEvents` show a record's events on the records it belongs to, one
  hop. `query_records` lists one event type, or every type with `event`, and
  `move_events` changes the type of events already logged.
- An event's full text: an email body or a meeting transcript is stored
  apart from the summary. `get_event_content` and
  `GET /v1/events/:id/content` read it, a whole thread at a time, and search
  matches it.
- Facts cite the events they came from; `remember` without a source logs an
  internal note for the fact to cite. Comments are what people tell each
  other about a record: only people write them, nothing cites them, and
  agents read them with `get_record` and `list_comments`.
- Workspace memory and personal memory: `workspace` and `me` name two hidden
  profile records that hold facts only. `remember`, `get_context`,
  `get_timeline` and `GET /v1/records/:id/facts` take them. Personal memory
  is private to one member in one workspace, enforced by row-level security,
  and is deleted when they leave it. An agent reaches `me` through a
  session, an app the person connected, or an API key created with "This
  agent works for me". `remember` takes `supersedes` to correct or move a
  fact, and `POST /v1/records/me/forget` clears the caller's personal memory.
- Keyword search over records, events, event full text and facts (Postgres
  full-text, with every word matched as a prefix and exact matches ranked
  first, accents ignored, email and website domains indexed, and a trigram
  fallback for misspelled names). Context packs fitted to a token budget
  give a record's fields, linked records, facts and recent events.
  `GET /v1/records/:id/linked` lists the records linked to a record in both
  directions.
- Consolidator: fact deduplication and supersession, merge suggestions from
  shared emails, phones or URLs and similar names, and record merges.
  `forget` erases a person for a privacy request: their emails, phones and
  erased event identities are kept only as keyed hashes, and the suppression
  key can be rotated with `RETAINER_SUPPRESSION_PREVIOUS_KEYS`.
- Change feed: `GET /v1/changes`, `list_changes` and `get_change` return
  record changes in commit order.
- Files: an optional byte service (`docker/compose.files.yml`) stores
  private attachments for `files` fields, uploaded and downloaded through
  short-lived signed URLs, with quotas and durable erasure.
- REST API under `/v1` with idempotency keys, saved views (table, board and
  calendar, stored by field key so they follow renames) and aggregates with
  `groupBy`. MCP over Streamable HTTP at `/mcp` has generic tools that never
  grow with the schema. `describe_schema` returns each field type's
  `valueFormats`, and validation errors name the field and the expected
  value. Guides, also MCP prompts, cover `discover_schema`, `schema_design`,
  `log_from_chat` and `memory`.
- Key mode, the default: API keys with scopes (`read`, `write`,
  `schema:write`, `admin`) and actors, with row-level security between
  workspaces. `retainer-ops`, the operator CLI in the image, manages
  workspaces, keys, organizations, members, quotas, deleted workspaces and
  model usage directly in the database.
- Accounts mode, turned on by `RETAINER_AUTH_SECRET` and a Google or
  Microsoft client: people sign in with Google, Microsoft or a passkey,
  belong to organizations, and get a viewer, editor or admin role in each
  workspace. Sign-up is open. Members invite people by link and create agent
  keys in the web app. MCP clients such as Claude's web app connect over
  OAuth, choosing a workspace on a consent page. `/mcp/w/<workspace ID>`
  pins a connection to one workspace, and `list_workspaces` gives each
  workspace's address. Accounts mode also adds a per-workspace rate limit,
  optional organization quotas and workspace deletion that can be undone for
  7 days.
- Extensions (development preview when self-hosted): reviewed first-party
  releases that an operator adds to the catalog, which is empty by default.
  An admin approves each installation's access, secrets, model use and
  destinations (where its data goes in this workspace's schema), with an
  optional read-only configure step that suggests them. Extensions can be
  upgraded, automatically when nothing needs a new approval, disabled and
  uninstalled. Runs execute in fresh, isolated containers behind an egress
  proxy (`docker/compose.extensions.yml`). Source sync keeps provenance and
  honors erasure. Members can connect their own accounts over OAuth or with
  a key, and public webhooks are verified.
- Standalone apps: reviewed services that run their own code connect to an
  installation with an installation key or OAuth. They can own fields, call
  and publish tools, and add a sign-in link to the web app's sidebar.
- Model proxy: extensions and routines may call an Anthropic model with
  `RETAINER_MODEL_API_KEY`, which they never hold. The proxy records token
  counts, never content. Without a key, it answers `503 model_unavailable`.
  The core never calls a model.
- Routines: a workspace's own automations as short TypeScript, written by an
  agent over MCP or by the built-in builder from a description, and approved
  by an admin. They run on a record change, on a schedule in the workspace's
  time zone, or from a button on a record. Code runs in a closed sandbox
  with no network or credentials and writes as an agent. A retry replays
  recorded effects instead of repeating them. A routine pauses after three
  failed runs in a row. Routines appear only on servers that configure the
  routine runner.
- One image runs as `api`, `worker`, `control`, `extensions`, `files` or
  `all` (`RETAINER_ROLE`). It requires Postgres 18 or later.
  `RETAINER_RUNTIME_DATABASE_URL` gives the API and workers their own
  database login, and `RETAINER_DB_POOL_MAX` sets the API's pool size.
- Web app at `/app`, signed in with a personal API key in key mode, or with
  an account at `/app/w/<slug>/` in accounts mode. Home is a feed of new
  conversations, new records and grouped updates. The review inbox has four
  categories: proposed updates, structure changes, possible duplicates and
  participant issues.
- Web app records: tables with filters, sorting, resizable and reorderable
  columns, compact or expanded rows, per-column calculations, bulk delete and
  merge, inline editing, field descriptions on hover, and copying emails,
  phones and links. Saved views can show a table, a board grouped by a
  single-select field, or a month calendar. Records open in a side sheet or
  on a full page with provenance, linked records, activity, comments and
  Markdown text fields that follow the text's direction. An add-record
  composer creates records, and a schema page shows objects, fields, a
  diagram and change history.
- Web app tools: a ⌘K command palette searches records, facts and events and
  moves around the app. The Extensions, Routines and Settings pages cover
  members, invitations, agents and connected apps, memory and the
  workspace's time zone. The app works on phones and from the keyboard, and
  it keeps open forms through a maintenance pause.

### Bundled extensions (`packages/runner`)

Reviewed releases built from this repository. An operator packages and
enables each one; none is on by default.

- Company enrichment: fills company details such as employee count,
  LinkedIn URL and headquarters through Exa, with a model picking the
  matching company when one is available.
- Tamloot: each member connects their own Tamloot account and imports
  completed meetings, with notes and participants, and their tasks into the
  shared workspace. Setup can ask a model to suggest destinations, or be done
  by hand. Connect with Tamloot uses OAuth where the server has a registered
  client, and an API key otherwise.
- Gmail, through Nango: read-only. It imports a member's messages to and
  from existing People as conversations, with full bodies and threads.
- Granola: syncs shared Granola meeting notes, attendees and transcripts,
  with optional webhooks.
- Last contact: keeps a last-contact date on people and companies from their
  conversations.

### `@retainer/shared`

- Field types, value validation and formats, schema definitions, roles, MCP
  address parsing, schedule descriptions and the public request and response
  types shared by the server, the SDK, the CLI and the web app.

### `@retainer/extension`

- Build-time contracts for reviewed extensions: `defineExtension`,
  `defineFunction`, `defineTool` and `defineView` validate manifests, and
  `modelClient`, `RetryLater` and webhook and cron helpers serve the code
  that runs.

### `@retainer/sdk`

- Typed client for every REST route, including events, search, context
  packs, linked records, aggregates, views, comments, merges, files, the
  change feed, extensions and routines; `RetainerAccountClient` for accounts
  mode; typed `RetainerApiError`.
- `facts`, `remember` and `context` take `workspace` and `me`; `remember`
  takes `supersedes`; `clearMyMemory()`.
- Retries a server's maintenance response within a bounded budget: reads
  always, writes only when the server says they never ran or when they carry
  an idempotency key.

### `@retainer/mcp`

- stdio bridge (`retainer-mcp`) for MCP clients that only speak stdio,
  configured with `RETAINER_URL` and `RETAINER_API_KEY`.

### `@retainer/cli`

- `retainer`, a CLI for accounts mode that signs in through the browser.
  It lists workspaces, members, keys, connections, pending reviews,
  extensions and routines, and gives a workspace's MCP address. Decisions
  such as approving schema changes, merging duplicates or creating keys need
  a short window that a person approves in the browser, with passkey
  verification when they have one. The web app shows those decisions as made
  "through Retainer CLI".

### Claude Code plugin (`plugins/retainer`)

- Installs from this repository's marketplace with
  `/plugin install retainer@retainer`: the Retainer MCP server over OAuth
  (`RETAINER_URL` for a self-hosted server in accounts mode), and a
  background Stop hook. The hook asks Claude Haiku, through the person's own
  sign-in, whether a turn holds CRM information, and if so wakes Claude to
  follow the server's `log_from_chat` guide. `RETAINER_CRM_HOOK=off` turns
  the check off. A `retainer-cli` skill teaches Claude the CLI.
