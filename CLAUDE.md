# Retainer

Open-source memory for AI agents that work with CRM data. Optional web app
in `packages/web`, plus a REST API, MCP endpoint and background workers on Postgres. Read
`ARCHITECTURE.md` before changing the data model, the schema engine, or write
rules.

## Engineering principles

### Feature boundaries

Design features so we can change or remove them without rewriting unrelated
code. Apply these rules to new features and when refactoring existing ones.

1. **Each feature owns its data.** Other features call the owner's operations
   to change that data. Operations can share a Postgres transaction.
2. **Each feature exposes an explicit public interface.** Keep implementation
   details private. Callers should know which operations they can use without
   knowing how the feature stores or processes data.
3. **Dependencies flow in one direction.** Higher-level features compose
   lower-level capabilities. Keep the lower layers independent of their callers.
4. **Keep feature-specific behavior inside the feature.** Shared infrastructure
   provides general-purpose capabilities. For example, a publishing feature
   decides when to publish a file. File storage handles the bytes.

- Server folders import only from their own layer and those below it
  (`ARCHITECTURE.md` section 8); `pnpm lint` checks this.
- `packages/server`, `docker/`, `docs/` and `apps/docs` are AGPL-3.0; every other package
  (`shared`, `sdk`, `mcp`, `web`, `extension`, `runner`, `cli`, `agent`, `voice`) and
  `plugins/retainer` are MIT. Don't import server code into the MIT packages.

### Agents and people

- Agents must always be able to work with Retainer. Whatever a person can see
  or do in the web app, their agent can do through MCP, with the REST API and
  CLI to match. A feature isn't done until it has that: tools and schema that
  expose it, names beside IDs, errors that say how to fix the call, and an
  updated guide. Decisions reserved for a person are the exception: the agent
  can still see them and say where to decide.
- Don't add approvals. A new feature ships with direct agent actions and undo.
  A gate that needs a person must name the row of the fixed list it falls
  under (`docs/specs/agent-trust.md` §4). If none fits, there is no gate.
- Apply the same permissions and limits across interfaces. A trusted Editor
  should generally be able to automate actions they can perform manually
  (`DESIGN.md`).
- The web app uses `@retainer/sdk` over REST. Build CRM lists, forms and
  filters from the workspace schema so they work with custom objects and
  fields (`FRONTEND.md` section 1).

### Data integrity and access

- Run ordinary workspace reads and writes as `retainer_app` under Postgres
  row-level security (`ARCHITECTURE.md` section 7).
- Every write carries an `Actor`, taken from the credential (an API key, a
  person's session or an app's OAuth token), never from the payload.
- `records.data` is keyed by `fields.key`, never by field name.
- `records.data` is derived from `field_assertions`; write assertions, not data.
- All schema changes go through the schema engine; never write to
  `object_types` or `fields` directly.

### Deterministic core

- Retainer's core (writes, conflict resolution, search, consolidation) stays
  deterministic and calls no model or embedding provider. Agents decide what
  to write; the server validates, stores and retrieves. Extensions, jobs, and
  the transcription and notes of recordings may call one, through the model
  proxy (`docs/specs/extensions-model-calls.md`,
  `docs/specs/jobs.md`, `docs/specs/recording.md` §6,
  `docs/specs/recording-notes.md` §6).
- No embeddings or semantic search: search is Postgres full-text only.

### Reliability and consistency

- **Fail safely.** If a filter or constraint cannot be applied, report the
  failure. Never silently broaden the scope of a read or write.
- **Isolate failures.** Keep independent operations available when one fails.
  Make partial results explicit so callers can distinguish missing data from
  an empty result.
- **Make retries safe.** Prevent duplicate submissions. Before retrying a
  write or external action, ensure repeating it cannot duplicate its effects.
- **Apply the same rules at every entry point.** Route equivalent actions
  through the same validation, permission checks and required approvals,
  whether invoked from the UI, CLI, API, MCP or an automation.

### Testing

See `ARCHITECTURE.md` section 11 for the test layers and CI.

- Every feature lands with unit tests and, if it touches the database,
  integration tests against real Postgres. Never mock the database.
- Each test file gets its own fresh database cloned from a migrated
  template; never share rows between test files.
- Rules described as serialized, atomic or idempotent need a test that runs
  the competing operations concurrently.
- Test documented agent workflows end to end. Update the scenario when the
  workflow changes.

## Commands

- `pnpm install`, `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm lint`
- Postgres for dev: `docker compose -f docker/compose.yml up -d postgres`
  (set `RETAINER_PG_PORT` if 5432 is taken, and match `DATABASE_URL`). Once
  per volume, raise its connection limit like CI does, or the parallel
  integration tests run out of connections and time out:
  `docker compose -f docker/compose.yml exec postgres psql -U retainer -c "alter system set max_connections = 300"`,
  then `docker compose -f docker/compose.yml restart postgres`.
- `pnpm db:generate --name <name>` after editing `packages/server/src/db/schema.ts`;
  `pnpm db:migrate` to apply. Never hand-edit generated migrations.
- Web: `pnpm dev:web` alongside `pnpm dev`; `pnpm build` builds static assets.
- `pnpm test:web` runs Playwright against the built web app and real Postgres
  (`DATABASE_URL` required; fresh cloned database per test).
- `pnpm dev` runs the server with `RETAINER_ROLE=all` from `.env`.
- `pnpm test:docker` runs the Docker tests (extension sandbox; extensions,
  file storage, recording, Pages, the workspace agent and voice in Compose).
  CI runs them during releases. Run them before pushing a change to `docker/`,
  the extension runtime or any of those features.
- `pnpm test:jobs:compose --build` runs Jobs in Compose. It is not part of
  `test:docker`; CI runs it with the full suite. It needs `pnpm build` and
  `node scripts/build-extension-artifacts.mjs --development` first.

## Worktrees

- Make every new worktree inside `.worktrees/` at the repo root, which is
  gitignored: `git worktree add .worktrees/<name> -b <branch> origin/main`.
- Remove your own worktree when its work is merged or dropped
  (`git worktree remove .worktrees/<name>`). Leave other worktrees alone;
  they may belong to another session.

## CI

- PR CI (every workflow but the review bots) skips its jobs until the PR has
  the `ci:go` label, and the `CI Gate` check fails until then. Settle the
  review bots first, then `gh pr edit <PR> --add-label ci:go` to run the full
  suite (`.github/workflows/ci-gate.yml`).

## TypeScript

In TypeScript 7, `types: ["node"]` is set in `tsconfig.base.json` because TS no
longer includes `@types/*` by default.

## Deployment

- Self-hosting is Docker Compose only (`docker/`, `docs/self-hosting.md`).
  Don't add one-click deploys to cloud providers.
- The hosted service (`retainer.tamloot.cc`) runs on AWS Lambda from the
  private `Tamloot-cc/retainer-cloud` repo: its Terraform, deploy workflow and
  ops guide live there, not here. Its Lambda entry points
  (`packages/server/src/lambda/`) are product code and stay here. Each merge
  to main that changes what ships deploys it once CI passes; docs, tests and
  the plugin don't (`.github/workflows/deploy-hosted.yml`). Only commits on
  main can be deployed.
- To check a deploy, find the retainer-cloud `deploy-aws.yml` run whose log
  has `Retainer <merge-sha>`. `Ship Retainer: true` and a green run mean it
  shipped; `Ship Retainer: false (<reason>)` means nothing shipped and says
  why. Then check `https://retainer.tamloot.cc/health`. A failed cloud run
  is reported, not fixed in this repo.

## Web localization

Follow [the web localization spec](docs/specs/web-localization.md), especially the
[source-file groups and screen recipe](docs/specs/web-localization.md#3-recipe-for-every-screen).
Mark product copy using Lingui macros, preserve stored values, translate Hebrew
and run `pnpm --filter @retainer/web i18n:extract`, `i18n:check` and `i18n:lint`
with the web filter. The lint covers production TSX. Verify both reading directions using the
account or key-mode language selector.
