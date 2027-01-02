<p><img src="https://raw.githubusercontent.com/Tamloot-cc/Retainer/main/packages/web/public/favicon.svg" alt="Retainer logo" width="80" height="80" /></p>

# Retainer documentation

Retainer is open-source memory for AI agents that work with customer
relationships. Agents read conversations with their own models and write what
matters: typed fields, plain-language facts and a log of events, each
linked to who wrote it and where it came from. Retainer validates, stores,
resolves conflicts and searches. Its core never calls a language model;
extensions, Jobs, recording notes and the agents built on it may.

## Guides

| Guide | For |
| --- | --- |
| [Published guides](guides/index.mdx) | Getting started, hosted and self-hosted, the Mac app, reviewing, automations |
| [Pages](pages.md) | Asking an agent for a page, sharing its link and reading answers |
| [Self-hosting](self-hosting.md) | Running the server, workspaces and API keys, configuration |
| [Connecting agents](agents.md) | MCP over HTTP or stdio, the tools, how an agent should write |
| [TypeScript SDK](sdk.mdx) | `@retainer/sdk`: calling the REST API from your own code |
| [Retainer CLI](cli/index.mdx) | Sign in from a terminal and administer or review a workspace |
| [REST API](rest-api.md) | Authentication, errors, pagination, idempotency and every route |
| [Files](files.md) | Storing file bytes outside Postgres |
| [Running extensions](extensions-execution.md) | Enabling first-party extensions on your own server |
| [Standalone apps](standalone-apps.md) | Connecting an app that runs its own code |
| [Migration compatibility](migration-compatibility.md) | The advisory check on migration PRs |
| [Releasing](releasing.md) | How maintainers cut a release |

## Specs

Specs record why a feature works the way it does. Many were written before the
feature was built and keep that voice. For current behavior, read
[ARCHITECTURE.md](../ARCHITECTURE.md) and [FRONTEND.md](../FRONTEND.md).
[Explainer pages](../artifacts/README.md) show the main designs in pictures, and
[TLA+ models](tla/README.md) check the state machines.

### Memory and schema

| Spec | Status | About |
| --- | --- | --- |
| [Minimal workspace schema](specs/minimal-workspace-schema.md) | Built | What an agent-designed workspace must declare |
| [No built-in objects](specs/no-built-in-objects.md) | Built | Workspaces start empty; linked records replace open tasks |
| [Schema, events and history](specs/schema-events-and-history.md) | Built | Event records, relations, rollups and the record timeline |
| [Conversations and activity](specs/conversations-and-activity.md) | Built | The conversation event type and the activity feed |
| [Comments](specs/comments.md) | Built | Comments on any record, and the object-or-event rule |
| [Personal and workspace memory](specs/user-and-workspace-memory.md) | Built | Private memory about a person, shared memory about the workspace |
| [Workspace upgrades](specs/workspace-upgrade.md) | Built | Bringing workspaces up to new internal definitions |
| [Removing `forget`](specs/remove-forget.md) | Built | Why the privacy hard delete went, and what a new one needs |
| [Duplicate record classification](specs/duplicate-record-classifier.md) | Not built | A model that filters merge suggestions; a pilot is recommended |

### Calendar and recordings

| Spec | Status | About |
| --- | --- | --- |
| [Calendars](specs/calendars.md) | Built | The core calendar: sources, copies, entries and availability |
| [Calendar display](specs/calendar-display.md) | Built | How the Calendar page draws meetings |
| [Calendar objects](specs/calendar-objects.md) | Built | Show records alongside synced meetings |
| [Records that block time](specs/calendar-blocking.md) | Built | Appointments make their members busy, and voice agents offer the chosen member’s times |
| [Recording and transcription](specs/recording.md) | Built | Audio intake, transcription and the event it becomes |
| [Notes and memory from recordings](specs/recording-notes.md) | Built | AI notes and facts from a transcript |
| [Companion app](specs/companion-app.md) | Built | The desktop recorder; its code is in a private repository |
| [LinkedIn message sync](specs/companion-linkedin-sync.md) | Built | LinkedIn conversations captured by the Companion |

### Automations: Jobs and voice

| Spec | Status | About |
| --- | --- | --- |
| [Automations](specs/automations.md) | Built | Start here: one place for Jobs and calling |
| [Persistent agents](specs/persistent-agents.md) | V1 design | Agents pursue assignments across runs, events and communication channels |
| [Outside services for agents](specs/agents-services.md) | Proposed | MCP servers and HTTP APIs as agent tools |
| [Authoring and managing](specs/automation-authoring.md) | Built | Preparing, editing and retiring work across Chat, MCP, CLI and SDK |
| [Simpler publishing](specs/automation-publishing.md) | Built | One review to publish, Editor permissions, account consent |
| [Jobs](specs/jobs.md) | Built | The engine: plan, trigger, job, run |
| [Jobs contract](specs/jobs-contract.md) | Built | Jobs tables, routes and the sandbox SDK |
| [Authoring Jobs](specs/jobs-authoring.md) | Built | Drafts, validation and review |
| [Jobs upgrade](specs/jobs-upgrade.md) | Built | One job per record at scale |
| [Jobs with a fenced agent](specs/jobs-agent-fence.md) | Built | An agent that does the work inside a data fence |
| [Voice agents](specs/voice-agents.md) | Built | Agents that answer calls, messages and web links |
| [Outbound calls from Jobs](specs/voice-agents-outbound.md) | Built | A job that phones someone |
| [WhatsApp templates from Jobs](specs/whatsapp-templates.md) | Built | A job that sends an approved template |
| [WhatsApp page, version 0](specs/whatsapp-page-v0.md) | Built | A read-only first version of the WhatsApp page |
| [WhatsApp page](specs/whatsapp-page.md) | Proposed | Members read and answer the workspace's WhatsApp chats |

### Workspace agent and chat

| Spec | Status | About |
| --- | --- | --- |
| [Workspace agent](specs/agent.md) | Built | The chat and task agent, its runtime and its store |
| [Building with agents](specs/feature-builds.md) | Built | Prepared dashboards, views and voice agents in chat and MCP |
| [Building in the chat](specs/chat-builds.md) | Built | The earlier draft flow, for older chats |
| [Chat on WhatsApp](specs/whatsapp-agent-channel.md) | Built | Members chat with the workspace agent on WhatsApp |
| [Workspace capabilities](specs/workspace-capabilities.md) | Built | The same outcomes over MCP, SDK and CLI |
| [Agent view](specs/agent-view.md) | Built | Showing people what agents are told |

### Web app

| Spec | Status | About |
| --- | --- | --- |
| [Simple view](specs/simple-view.md) | Proposed | Daily work with fewer configuration controls |
| [Views](specs/views.md) | Built | Saved tables, boards and calendars |
| [Dashboards](specs/dashboards.md) | Built | Live dashboards the agent writes |
| [Pages](specs/pages.md) | Built, partly replaced | The first version: the public host, its isolation and how answers are received |
| [Pages, agent first](specs/pages-agent-first.md) | Partly built | Live pages an agent makes over MCP or the CLI, with a web app for viewing and deciding |
| [Pages interface](specs/pages-interface.md) | Built | What the Pages core provides to clients and hosts |
| [Command palette](specs/command-palette.md) | Built | ⌘K search and commands |
| [Right-click menu](specs/context-menu.md) | Built | Record actions on right-click |
| [Visual design refresh](specs/web-visual-design.md) | Built | The first refresh; DESIGN.md holds today's rules |
| [Animated mark](specs/assistant-avatar.md) | Built | The loading indicator and the assistant's moods |
| [Record images in tables](specs/record-images.md) | Not built | Logos and photos beside record names; deferred |

### Accounts, CLI and hosting

| Spec | Status | About |
| --- | --- | --- |
| [Accounts and access](specs/accounts-and-access.md) | Built | Sign-in, organizations, roles and MCP OAuth |
| [Hosted onboarding](specs/hosted-onboarding.md) | Built | Connecting an agent from the MCP address |
| [Platform admin](specs/platform-admin.md) | Built | Staff access to hosted workspaces |
| [The `retainer` CLI](specs/cli.md) | Built | The command line for admins and their agents |
| [CLI remote approval](specs/cli-upgrade.md) | Built | Approval by email, and unattended mode |
| [Trusting agents](specs/agent-trust.md) | Step 1 built | Fewer approvals: trust an agent once, then rely on undo and notices |
| [Deployment availability](specs/deployment-availability.md) | Built | Background-first drains and writer admission |
| [Short deploy pause](specs/deploy-pause.md) | Proposed | Getting a migration's pause down to a minute |

### Extensions

| Spec | Status | About |
| --- | --- | --- |
| [Extensions](specs/extensions.md) | Built | Start here: the platform |
| [Simpler access and upgrades](specs/extensions-simple-access.md) | Built | Automatic upgrades and when an admin decides |
| [Configure suggestions](specs/extensions-configure.md) | Built | Suggested destinations after setup |
| [Model calls](specs/extensions-model-calls.md) | Built | The model proxy |
| [Extension tools](specs/extensions-tools.md) | Built | Functions that chat, Jobs and voice agents call |
| [Hosted runtime on Lambda](specs/extensions-lambda.md) | Built | How hosted extension code runs |
| [Gmail](specs/extensions-gmail.md) | Built | Email in, drafts and sending |
| [Google Calendar](specs/extensions-google-calendar.md) | Built | The first calendar provider |
| [Tamloot](specs/extensions-tamloot.md) | Built | Importing Tamloot meetings |
| [Member connections](specs/extensions-tamloot-implementation.md) | Built | Connections each member makes, and the Tamloot bundle |
| [Connect with Tamloot: PRD](specs/extensions-tamloot-connect-prd.md) | Built | Product requirements for OAuth connections |
| [Connect with Tamloot](specs/extensions-tamloot-connect.md) | Built | The OAuth design |
| [Exa enrichment](specs/extensions-company-enrichment.md) | Built | Company and people details from Exa |
| [Enrichment v1 implementation](specs/extensions-company-enrichment-implementation.md) | Built | Output mappings and the first bundle |
| [treg](specs/extensions-treg.md) | Built | Live lead and web data tools |
| [Resend Inbox](specs/extensions-resend-inbox.md) | Built | An email address for a workspace |
| [Workspace email, built in](specs/workspace-email.md) | Accepted, not built | Moves Resend Inbox from an extension into Settings |
| [WhatsApp Business](specs/whatsapp-coexistence.md) | Built | A business number shared with the phone app |
| [Slack](specs/extensions-slack.md) | Not built | Importing Slack threads |
| [PostHog](specs/extensions-posthog.md) | Not built | Product usage on people and companies |
| [Booking](specs/booking-extension.md) | Not built | Staff scheduling and public self-booking |
| [Booking implementation plan](specs/booking-implementation.md) | Not built | How Booking would be built |
| [Modules](specs/modules.md) | Parked | Switchable core modules for experiments |

## Research

| Research | About |
| --- | --- |
| [Where a feature lives](research/extension-levels.md) | Four levels, from workspace configuration to a separate app |
| [Retainer and Twenty](research/twenty-comparison.md) | How Retainer's schema differs from Twenty's CRM schema |
| [Schema expressiveness coverage](research/schema-expressiveness-coverage.md) | How well Retainer models ten CRMs, plus Affinity. Predates PR #26 |
| [Macro feature map](research/macro-features.md) | What Macro offers, and what is in its public code |
| [Booking features](research/booking-features.md) | Inventory and assessment behind the Booking spec |
| [Rapid Image features](research/rapid-image-features.md) | What an Israeli clinic CRM offers |
| [Animated mark playground](research/assistant-avatar-playground.html) | The page used to design the mark's moods; open it in a browser |
| [Duplicate classifier experiments](experiments/duplicate-record-classifier/README.md) | Findings of ten rounds behind the classifier spec |

## Concepts in one minute

- **Workspace**: one tenant. Every API key belongs to exactly one workspace,
  so agents never name a workspace in their calls.
- **Objects and fields**: the schema is data. A workspace starts empty or
  from a template (`starter`, or `sales`, `services`, `clinic`,
  `real_estate` or `recruiting`, which extend it), and agents can propose new
  fields and objects at runtime.
- **Records** hold typed field values. Each value is the winner among
  _assertions_ from agents and people: people outrank agents, newer
  observations outrank older ones, and an agent that would overwrite a
  person's value leaves a pending assertion for review instead.
- **Events** are records of event types: conversations (meetings, calls,
  emails and chats, told apart by their `medium`), notes and any type the
  workspace adds. Agents log them first, then cite
  them as the `source` of what they write.
- **Facts** are plain-language statements about a record (`remember`). A fact
  cites the events it came from, or rests on whoever wrote it.
- **Jobs** are work that runs over time: a checked plan, the triggers that
  start it, and one job for each record or request.
- **Extensions** bring data in from other services and publish tools that
  agents and Jobs can call.
- **Actors**: every write is attributed to the actor of the API key that made
  it (`user`, `agent`, `integration` or `system`), never to anything in the
  request body.
