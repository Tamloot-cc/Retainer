<p><img src="https://raw.githubusercontent.com/Tamloot-cc/Retainer/main/packages/web/public/favicon.svg" alt="Retainer logo" width="80" height="80" /></p>

# Retainer documentation

Retainer is open-source memory for AI agents that work with customer
relationships. Agents read conversations with their own models and write what
matters: typed fields, plain-language facts and a log of events, each
linked to who wrote it and where it came from. Retainer validates, stores,
resolves conflicts and searches. Its core never calls a language model;
extensions may, through Retainer's model proxy.

## Guides

| Guide                           | For                                                             |
| ------------------------------- | --------------------------------------------------------------- |
| [Self-hosting](self-hosting.md) | Running the server, workspaces and API keys, configuration      |
| [Connecting agents](agents.md)  | MCP over HTTP or stdio, the tools, how an agent should write    |
| [TypeScript SDK](sdk.mdx)        | `@retainer/sdk`: calling the REST API from your own code        |
| [Retainer CLI](cli/index.mdx)   | Sign in from a terminal and administer or review a workspace    |
| [REST API](rest-api.md)         | Authentication, errors, pagination, idempotency and every route |
| [Releasing](releasing.md)       | How maintainers cut a release                                   |

## Specs

Specs record why a feature works the way it does. For current behavior, read
[ARCHITECTURE.md](../ARCHITECTURE.md) and [FRONTEND.md](../FRONTEND.md), which
hold the design, the data model, the write rules and the web app's design.

| Spec                                                                | Status                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [Minimal workspace schema](specs/minimal-workspace-schema.md)       | Implemented: contact and conversation mappings for agent-designed workspaces                 |
| [Schema, events and history](specs/schema-events-and-history.md)    | Implemented: event records, collection and polymorphic relations, rollups, record timeline |
| [Conversations and Activity](specs/conversations-and-activity.md)   | Implemented: the conversation event type and the Activity screen                           |
| [Comments](specs/comments.md)                                       | Implemented: comments on any record, entity-only event links, the object-or-event rule     |
| [Workspace upgrades](specs/workspace-upgrade.md)                    | Implemented: bringing existing workspaces up to new built-in definitions                   |
| [Accounts and access](specs/accounts-and-access.md)                 | Implemented: login with Better Auth, passkeys, organizations, roles, MCP OAuth             |
| [Hosted onboarding](specs/hosted-onboarding.md)                     | Implemented: connect Codex or Claude Code from the MCP URL, including first workspace creation |
| [Animated mark](specs/assistant-avatar.md)                          | Implemented: the loading indicator and the assistant avatar's moods                        |
| [Personal and workspace memory](specs/user-and-workspace-memory.md) | Implemented: private memory about each person, shared memory about the workspace           |
| [Duplicate record classification](specs/duplicate-record-classifier.md) | Proposed: API spike, OpenAI Decisions classifier and sourced merge explanations          |
| [Dashboards](specs/dashboards.md)                                   | Proposed: live dashboards the agent writes in OpenUI Lang, pinned by people               |
| [Modules](specs/modules.md)                                         | Parked: experimental features as switchable core modules; no module is planned            |
| [Automations](specs/automations.md) | Implemented workspace, one-off scheduling and combined call setup |
| [Authoring and managing Automations](specs/automation-authoring.md) | V1 implementation plan for Chat, MCP, the CLI and the SDK |
| [Voice agents](specs/voice-agents.md)                               | Proposed: agents that answer customers by phone, browser call and WhatsApp message |

## Research

| Research                                                                     | About                                                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [Retainer and Twenty](research/twenty-comparison.md)                         | How Retainer's schema differs from Twenty's CRM schema                               |
| [Schema expressiveness coverage](research/schema-expressiveness-coverage.md) | How well Retainer models ten CRMs, plus Affinity. Predates PR #26                    |
| [Animated mark playground](research/assistant-avatar-playground.html)        | The page used to design the mark's moods and light-mode colors; open it in a browser |
| [Decisions classifier experiments](experiments/duplicate-record-classifier/README.md) | Five-round evidence archive and interactive API/input/output walkthrough |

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
- **Facts** are plain-language statements about a record (`remember`), each
  citing the event it came from.
- **Actors**: every write is attributed to the actor of the API key that made
  it (`user`, `agent`, `integration` or `system`), never to anything in the
  request body.
