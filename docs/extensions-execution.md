# Running first-party extensions

A self-hosted server starts with an empty catalog: you build and enable the extensions you want. The fixture tests execution without a provider account. The platform supports [file storage](files.md), staged uploads, source identities and revisions, durable deletion, commit-ordered change feeds, verified webhooks, and reviewed reconnects and grant changes. Test an adapter’s source prerequisites before enabling it. Hosted deployment is managed in `retainer-cloud`.

## Local verification

Build the API and runner, and generate the development fixture.

```sh
pnpm install
pnpm build
node scripts/build-extension-artifacts.mjs --development
docker build -f docker/Dockerfile -t retainer:extensions-review .
digest=$(node -p "JSON.parse(require('fs').readFileSync('artifacts/extensions/fixture/metadata.json')).releaseDigest")
docker build -f docker/Dockerfile.extension-runner \
  --build-arg RELEASE_DIGEST="$digest" --build-arg BUNDLE_ID=fixture \
  -t retainer:extension-runner-fixture .
pnpm test:extensions:compose
```

The Compose test uses disposable keys, its own project and ports, and a fresh Postgres volume. It approves the extension over the API, runs setup in a fresh container, checkpoints its child job atomically, verifies the CRM write and redacted status, then disables and uninstalls. It deletes only its own resources and keeps keys out of output.

`pnpm test:extensions:sandbox` separately uses an HTTP stub to inspect container
flags, resource limits, fresh internal networks, denied metadata/private IPs,
denied raw internet egress, absence of host mounts, and cleanup. That test expects
a runner built with release digest `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.
It does not establish CRM authentication; the Compose proof above does.

## Compose topology

`docker/compose.extensions.yml` is an optional overlay for `docker/compose.yml`.
The API verifies run credentials with an Ed25519 public key. The executor owns
the private signing key, claims fenced jobs, and calls the launcher on a private
control network. It has no Docker socket or provider secrets. The secret broker
uses a separate SQL role and external versioned encryption keys.

The launcher has host-level privilege through the Docker socket. Restrict access
to its service and bearer token to the executor. Only the launcher mounts the
socket. Every invocation receives a new non-root container, a read-only root
filesystem, bounded tmpfs, no capabilities, no host mounts, and CPU/memory/PID and
deadline limits. Container output is bounded and is not persisted as logs. The
run token arrives through stdin rather than environment or command arguments.

Each execution has a fresh internal bridge in isolated gateway mode: it has no
bridge-host address or route to other Docker networks. Only the egress proxy
joins it, and carries the run's API calls over `extension-egress`, a lasting
network it shares with the API. The API never joins an open run's network: the
proxy could then route another run's calls over it, and they would hang when the
network is removed. A closed Job run has no proxy, so the API joins its network
instead. DNS results are checked and pinned at the proxy, including new
connections following redirects. The configured API authority and, when the files overlay is enabled, its exact byte-service authority are the only
private-network exceptions; loopback, metadata and link-local remain forbidden.
Only reviewed first-party bundles are supported; this is not a certification for
executing hostile third-party code.

The API uses role `api`; the separate executor process also runs the ordinary
background workers. Managed login URLs can separate migration, application,
executor-discovery and secret-broker privileges. Without login URLs, the existing
self-hosted owner-connection/`SET ROLE` mode is used. Use dedicated managed logins
when distributing those privileges between independently operated services.

## Release and key inputs

Only operator-provisioned configuration can add catalog or executable entries.
Workspace requests cannot upload code, choose an image/module, or choose an actor
ceiling. `scripts/build-extension-artifacts.mjs` writes reviewed manifest,
catalog, executable map and build metadata beneath ignored `artifacts/extensions`.
Production artifact generation requires clean `main`; development output is
explicitly marked. Runner mappings use immutable image IDs or digests, with
matching protocol/runtime/release/bundle labels verified before launch.

- `RETAINER_EXTENSION_CATALOG`: reviewed manifests and actor ceilings. The
  operator-owned `runtimeEnabled` flag is distinct from manifest data.
- `RETAINER_EXTENSION_EXECUTABLES`: exact registration/release/function mapping
  with handler/package digests and a launcher bundle target. Both API and worker
  validate it; an incomplete or mismatched map fails startup.
- `RETAINER_EXTENSION_RUN_PUBLIC_KEY`: public Ed25519 JWK. Private material in
  this setting is refused. API services receive only this key.
- `RETAINER_EXTENSION_RUN_PRIVATE_KEY`: private JWK, executor only. Startup proves
  the key pair matches. `RETAINER_EXTENSION_RUN_KEY_ID` identifies the version.
- `RETAINER_EXTENSION_ISSUER`: stable credential issuer, separate from
  `RETAINER_EXTENSION_API_ORIGIN`, which may use the internal API address.
- `RETAINER_EXTENSION_SECRET_KEYS`: `{currentVersion, keys:{version:base64}}`.
  Each decoded key is 32 bytes. Retain old key versions through rotation.
- `RETAINER_EXTENSION_OAUTH_CLIENTS`: optional OAuth clients for member
  connections, a JSON object keyed by registration universal ID:
  `{clientId, clientSecret, authorizationEndpoint, tokenEndpoint, apiOrigin?,
  scope?, keyFallback?}`. Addresses use `https` (`http` only for `localhost`).
  A registration with no release that declares `oauth`, or a malformed value,
  fails startup. OAuth needs the secret broker and `RETAINER_PUBLIC_ORIGIN`;
  the redirect address is `<RETAINER_PUBLIC_ORIGIN>/app/connect/callback`. Set
  it on every process that serves `/v1/extensions`. Only a run whose function
  holds the release's token secret reads the client, through
  `GET …/runtime/oauth-client`; it is never stored in Postgres. Without it,
  members connect with a key (`docs/specs/extensions-tamloot-connect.md`).
- `RETAINER_EXTENSION_LAUNCHER_ORIGIN` and `RETAINER_LAUNCHER_TOKEN`: executor's
  private launcher endpoint and independently generated bearer token.
- `RETAINER_EXTENSION_BUNDLES`: launcher's immutable bundle allowlist, separate
  from invocation payloads. `RETAINER_DOCKER_SOCKET` names the host socket.
- `RETAINER_EXECUTOR_DATABASE_URL` and
  `RETAINER_SECRET_BROKER_DATABASE_URL`: optional managed-login URLs.

Run credentials have a dedicated audience, last at most five minutes, contain no
personal-memory identity, and are checked against live lease/fence, generation,
release and installation grant in every admitted CRM transaction. They cannot
approve installations, change schema, or retry runs as an admin.

## Model calls

Declare `uses: ['model']` and get admin approval to use the [model proxy](specs/extensions-model-calls.md). The invocation carries a model-only token and base URL. Build the client with `modelClient(invocation)` from `@retainer/extension/model`. The proxy validates the token and request, calls Anthropic with Retainer’s key, and streams the result. It records token counts in `ai_usage` without storing content.

On disconnect, the self-hosted proxy aborts the upstream request and records `partial` usage. Hosted calls continue until completion or token expiry. The full upstream call is billed and recorded.

- `RETAINER_MODEL_API_KEY`: the Anthropic key, set on the API service that
  serves `/v1/extensions/runtime/model`. Without it the proxy answers
  `503 model_unavailable`, and each extension decides what to do without a
  model.
- `RETAINER_MODEL_ORIGIN`: the proxy's base URL that runs receive, executor
  only. Defaults to the execution API origin plus
  `/v1/extensions/runtime/model`, which the egress proxy already allows. An
  override must be a public HTTPS URL: runs reach it through the egress
  proxy, which refuses private addresses other than the API's.
- `RETAINER_MODEL_UPSTREAM_ORIGIN`: where the proxy forwards requests.
  Defaults to `https://api.anthropic.com/`.

## Job model calls


- `RETAINER_JOB_MODEL`: the model for job actions.
  Defaults to `claude-opus-5-6`.
- `RETAINER_JOB_MODEL_CALLS_PER_DAY`: job model calls per workspace
  per UTC day. Defaults to 1000.
- `RETAINER_MODEL_USAGE_SECRET`: hosted service only, set on the `model` and
  `extensions` functions. It mounts the internal usage route the `model`
  function reports to; self-hosting writes usage directly.

The proxy forwards only Messages, token counting and the models list, and only
listed body fields and beta flags, so no request reaches anything stored in the
Anthropic account. `retainer-ops model usage [--days <n>]` prints the tokens used
per day across workspaces; each extension's Overview tab shows its month.

## Jobs

Jobs uses a separate first-party `job-runner` bundle. Register its entries from
`artifacts/extensions/job-runner/executables.json` in
`RETAINER_EXTENSION_EXECUTABLES` and its immutable image and `metadata.json`
in `RETAINER_EXTENSION_BUNDLES`. Give the API and executor the same random
`RETAINER_JOB_ENDING_SECRET` and configure the run signing keys. The API and
executor use the extension overlay from `docker/compose.extensions.yml`.
Plan checks start without a network. A run gets a fresh internal network
with the API as its only peer. `RETAINER_JOBS_CONCURRENCY` (default 4, at
most 32) sets how many job runs one workspace has live at a time; the
executor runs at most `RETAINER_EXECUTOR_CONCURRENCY` of them.

Fixed-step model calls use the model proxy. For agent visits, add
`docker/compose.agent.yml` and set `RETAINER_AGENT_UPSTREAM=http://agent:8788`
for the extension executor with the same `RETAINER_AGENT_RUNTIME_SECRET`.
The chat can draft plans and show a Start card. Starting a one-off job
requires the reviewing member's session. A shared plan can offer a record
action. Before starting, Retainer shows the exact records, pinned version,
inputs, permissions, and accounts. CLI and MCP can stage the same review
for the member to confirm in their browser.

To verify the task-to-Done and Dana follow-up scenarios with disposable
Postgres, the real sandbox and local provider fixtures, run:

```sh
pnpm build
node scripts/build-extension-artifacts.mjs --development
pnpm test:jobs:compose --build
```

Add `--phase3` to exercise Jobs in Chromium. The browser checks the dry-run
report, approval, record and bulk starts, a durable chat review, answers in
Review, and the schedule controls. Install the repository's Playwright
Chromium first. The acceptance build uses the committed Git tree and the
runner artifacts generated for that commit.

Jobs use their action ledger for Gmail, Google Calendar, and runnable
installed-extension tools whose contracts and account bindings were approved
for the pinned plan version.

## Lifecycle and recovery

Human approval atomically applies additive schema/views, adopts staged encrypted
secrets, persists an installation receipt, and queues setup. Runtime-ready
releases start `installing` (or `upgrading`); other reviewed manifests remain
`disabled`. Unsupported trigger runtimes cannot be activated. Nothing is marked
active merely because schema application succeeded.

Setup may read its own connection and use runtime KV/checkpoints, but cannot read
or write CRM data before activation. Child jobs wait durably until every setup
handler succeeds. A server acknowledgement supplies the same lifecycle when no
hook is declared. Terminal initial setup failure becomes `setup_failed`; failed
upgrade becomes `disabled`, retaining the new schema and fenced old generation.
Run inspection returns safe codes, IDs and timestamps, never input or credentials.
An admin may retry a failed current-generation job, including reserved built-in lifecycle jobs. Explicit disable clears the
failure authorization and prevents a retry from undoing revocation.

Disable cancels runs and schedules after admitted operations drain. Enable
revalidates retained schema/settings/grants, advances generation and queues setup
again. Uninstall revokes access first, then enters `uninstalling` for bounded
cleanup. Cleanup may access only its retained connection and acknowledge; it
cannot use CRM, KV or enqueue children. Success removes credentials and completes
uninstall. After 24 hours, maintenance cancels outstanding cleanup, fences its
lease and deletes credentials even if a provider is unavailable. Imported CRM
records, schema, saved views and provenance remain available to the workspace.

Jobs retry with bounded backoff only when the handler asks (it throws `RetryLater`
from `@retainer/extension` or returns `retry`), when it times out
(`execution_timeout`, recorded within a 15-second lease grace), or when the
platform fails to run it. Any other handler exception is a terminal
`handler_failed`, including raw network errors the handler did not turn into
`RetryLater`. Stopping the executor returns running jobs to the queue; the first
three such releases of a job consume no attempt. Hosted coordinator timeouts must
cover the longest handler timeout plus the 15-second grace. The executor refills each of its slots as soon as a run
finishes, so a long run never holds back other installations. Terminal failures
are retained for inspection. Schedule maintenance
recovers missed ticks and initialization after a worker crash; disabled installs
accumulate none. An expired worker cannot acknowledge or write after replacement.

## Connection health

A member connection's `health` and an installation's `connectionHealth` follow the same rule:

- `needs_reconnect`: the provider rejected the credential. Jobs and tools can't use the
  account until it reconnects. For a workspace-level extension, retry the failed run or
  save the settings again.
- `degraded`: a background run failed. People see it with the last error, but it never
  stops Jobs or tools from using the account.
- `ok`: set by a successful run once the current generation has no unresolved failure.

A later success of the same scheduled function resolves its failed run, which stays listed
and can still be retried. Any other failed run, such as one item's import, and any
rejected credential stay unresolved until the run is retried. While a rejected credential
is unresolved, no other failure or success replaces `needs_reconnect`. Failed runs are pruned after
30 days, and one that is gone no longer counts. Failed tool calls and
configure runs never count, and a member connection's failures never count against the
installation.

## Automatic upgrades

The executor checks about once a minute for the newest deployed release. It applies upgrades under the schema and installation locks, including changes to access, triggers, settings, and views. A new destination on another workspace object waits for an admin while the extension runs. A release that needs input or conflicts with the schema stays pinned. An explicit rollback holds the newer release until the admin chooses to upgrade.

The installation list and detail return a held release in `availableUpgrade`, with its version, digest, reason, and any requested input keys. They list undecided destinations in `waiting`. An admin-disabled installation stays disabled. An installation disabled by failed upgrade setup is eligible for recovery on the next newer release.

## Unavailable releases and server upgrades

A missing or incompatible pinned release pauses its pending work in that runtime. It
does not change provider connection health, discard jobs, consume attempts or advance
change/schedule cursors. `GET /v1/extensions` and installation inspection report
`runtimeAvailability`, computed on read from the answering process's catalog and its
deployed executables (a hosted release without one is `incompatible_runtime`, matching
`runtimeReady`); the failure code is a safe operator diagnostic. The web app explains when the server cannot
run an extension.

The API answers a run the same way. A run's release comes from the database, so a
process that does not hold it in its catalog is one a deploy has not reached yet: a
rolling deploy updates its functions one at a time, and the executor can start a run on
a new release before the process serving the run's API calls has it. The routes a run
calls (`/runtime/*`, the source routes, mapped writes, webhook binding) answer
`503 release_not_loaded` (`ExtensionCatalog.forRun`), which runners retry like any other
5xx, never a 403 or 404 that would fail the run, move its connection to `setup_failed`
or `needs_reconnect`, or record a release incident.

Nothing about availability is stored. Each worker passes the `(registration, release
digest)` pairs it can run now (they resolve in its catalog, fit the server range, are
`runtimeEnabled`, and have a deployed executable when it knows them) to the job,
maintenance and change discovery functions, which return only work pinned to one of
them. Like Twenty skipping a stopped app, unavailable work simply is not seen: it stays
queued at the same attempt, never fills a small discovery window, and a worker with a
newer catalog runs it at once. Restoring a release needs nothing beyond a worker that
can run it; there is no upgrade or generation change. Claim re-checks the pin and leaves
the job queued if it cannot resolve it. An admin can still uninstall when the release
cannot load: local access is revoked, callbacks/secrets are retired, and unavailable
cleanup code is skipped. Expired jobs, uninstall cleanup deadlines and file cleanup are never
filtered and keep running.

Where a process knows its deployed executables (it loads
`RETAINER_EXTENSION_EXECUTABLES` with run keys), its change dispatcher and webhook
ingress use them too: a hosted release without one gets no change jobs (the cursor
waits) and its callbacks get 503 before the verifier runs. A process without that
registry judges by its catalog alone and can still enqueue such jobs; they wait for an
executor and expire with the job lifetime (24 hours) if none appears.

Accepted trade-offs. When maintenance queues cleanup for an uninstalling installation
whose release this worker cannot run, it uninstalls directly (`cleanup_unavailable`)
rather than waiting for another worker. That is safe because the deploy lock keeps one
server version live, so no newer worker is expected to run it. Work paused by
`runtimeEnabled: false` for longer than the job lifetime expires like any job: an
install job then fails setup (`setup_failed`, or `disabled` for an upgrade), which the
admin can retry.

First-party manifests declare the supported extension runtime contract from
`scripts/extension-release.mjs`. Artifact generation refuses a contract that is
absent from the packaged server's `extensionRuntimeContracts`. A compatible
server release keeps the installed manifest digest, executable and workspace
approval, independently of server version. Legacy manifests retain their
bounded range or exact version list. A reviewed digest in
`extensionRetainedContracts` can run beyond its original range while the host
supports the mapped contract, as can a matching exact server exception in
`extensionServerCompatibility`. These retained-only releases can dispatch and
run cleanup but cannot be selected for a new install or upgrade. A digest
exception never overrides a declared contract.

Verify the candidate and executable inventory against every reference,
including disabled installations, transitions and outstanding cleanup. A
contract break requires a tested migration or adapter and a support retirement
plan. Hosted preflight refuses a rollout with unsupported pins. See
[Independent releases](specs/independent-releases.md) for the admission table
and retirement policy.

Migration `0095_record_change_schema_operation` (schema-level changes) adds
two CHECK constraints to `record_changes` and validates them over existing
rows while holding `ACCESS EXCLUSIVE` on the table, so feed reads and every
record write wait for it. Retention bounds the table to 30 days of changes,
so this is an accepted one-time cost; deploy it outside peak write hours.

## Change feeds and retention recovery

`GET /v1/changes` (`list_changes`, SDK `changes`) returns minimal IDs, permanent
field keys, operation, cause and cursors; it never carries record bodies.
Persist `nextCursor` even when authorization filters a page to no visible rows.
For a full current-record rescan, first capture `headCursor` from a fresh page,
scan current records, then replay changes after that saved cursor. Writes during
the scan may be seen twice; recompute from current state. A cursor older than
30 days returns `410 cursor_expired` rather than silently skipping history.
Deleting a field or object type, or changing an object's label field, appends
one `schema` change per affected object type instead of one per record:
`recordId` is null and `changedKeys` lists the hidden field keys. A handler
that receives one rescans that type's current records.

The dispatcher atomically queues a matching job and advances its own durable
checkpoint. A job receives only `changePosition`; `get_change`/SDK `change`
returns its currently authorized minimal snapshot even after public-feed pruning.
Direct self-matches are
counted and skipped; repeated installations in a cause chain or depth beyond
eight are skipped with a visible `trigger_cycle_blocked` diagnostic.

Queue pressure leaves the checkpoint pending and reports degraded health. If an
internal cursor expires, dispatch stops with `cursor_expired`. A reviewed adapter
must offer a current-state catch-up path: disable it to fence old jobs, then
re-enable with setup that queues the catch-up scan before normal processing.
The platform does not claim that restarting an arbitrary handler repairs lost
history. Runtime readiness is granted only after the adapter's scan/replay and
delete/retraction behavior is verified.

The regular worker runs bounded dispatch/retention passes. The dedicated hosted
entry point accepts only `{"task":"dispatch-record-changes"}` and holds the shared
deployment lock. Its AWS schedule and IAM wiring belong in `retainer-cloud`.
Retention expires abandoned jobs with a visible `job_expired` result, removes
terminal diagnostics after 30 days and prunes only the expired feed prefix.
Source replay receipts have a separate durable lifetime.

## Isolated verifier protocol (ingress wiring in progress)

Verifier code has a separate envelope and launcher capability. It receives exact
raw bytes, selected headers and one candidate secret, and has neither a CRM token
nor a target workspace selector. Its fresh container uses `NetworkMode=none`,
no proxy environment and the ordinary non-root/read-only/resource limits. A
five-second host deadline terminates unresponsive code. Verifiers have their own
launcher slots: one launcher runs up to 32 runs and 8 verifiers at once.
Launches reuse a passing engine health check for 30 seconds, so busy runs do not
make webhook ingress fail. Results are bounded to 16 KiB and cannot name another workspace. The Standard Webhooks fixture checks
HMAC-SHA256 over message ID, attempt timestamp and exact bytes, a five-minute
clock tolerance and a rotation signature list, following the
[published signature contract](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md).
This is one provider protocol, not a universal verifier for every webhook.

`RETAINER_VERIFIER_TOKEN` enables the launcher's `/verify` capability. It must be
at least 32 characters and differ from `RETAINER_LAUNCHER_TOKEN`; neither bearer
can invoke the other's endpoint. The ingress service will receive only the
verifier credential. `verifierFunctionIds` in the immutable bundle allowlist are
separate from ordinary `functionIds`, with duplicates rejected across both.

Development artifact generation also creates an inert `verifier-fixture` bundle.
It is not runtime-ready and includes an intentionally unresponsive test handler:

```sh
pnpm build
node scripts/build-extension-artifacts.mjs --development
verifier_digest=$(node -p "JSON.parse(require('fs').readFileSync('artifacts/extensions/verifier-fixture/metadata.json')).releaseDigest")
docker build -f docker/Dockerfile.extension-runner \
  --build-arg RELEASE_DIGEST="$verifier_digest" --build-arg BUNDLE_ID=verifier-fixture \
  -t retainer:extension-verifier-fixture .
pnpm test:extensions:verifier
```

The disposable real-Docker proof checks raw-byte signatures/tampering, no network
connection, no CRM/environment credential, separate function and bearer
capabilities, hard termination and cleanup. It does not prove public ingress,
account routing, rate limiting, durable receipt/job atomicity or provider setup;
those remain required before any webhook adapter can be activated.

## Provider-generated connection secrets

Optional secret settings can declare `generated: true`. These are hidden from
human configuration forms and cannot be supplied through pending-secret staging.
A live run may store a provider's signing/refresh material through SDK
`setExtensionSecret` (the run-only PUT secret endpoint), with an expected revision
or `null` for create-only. Competing writes produce one winner and a revision
conflict. The response contains only the revision. Ordinary human-provided API
keys remain read-only to runs.

The secret broker checks the installation generation and current lease/fence
inside its own transaction, holding revocation and lease locks through the
secret operation. API metadata validation finishes before requesting that broker
transaction; it does not hold one connection's locks while waiting on another.
Uninstall cleanup may read its retained connection but cannot write generated
secrets. This provides encrypted CAS storage, not a claim that arbitrary provider
refresh calls are exactly once: each adapter must handle provider-specific token
rotation, uncertain outcomes and reconnect behavior.

## Isolated transcript uploads with local file storage

When combining execution and private file storage, add the integration overlay
last, after configuring both services as described above and in [files](files.md):

```sh
docker compose -f docker/compose.yml -f docker/compose.extensions.yml \
  -f docker/compose.files.yml -f docker/compose.extensions-files.yml up -d
```

Only the trusted proxy joins `files-control`; its exact byte origin is added to
the private-authority allowlist. Runners keep their fresh isolated network and
receive a short-lived upload ticket through their own API credential. The byte
service receives no database or provider credential. Other private authorities,
metadata and loopback remain blocked.

`pnpm test:extensions:files` exercises a signed synthetic callback, isolated
source job, staged ownership, upload/finalization, immutable source import and
an authorized download with a real Compose byte volume and Postgres. Build the
API and generated webhook-fixture image first, as for the webhook verification
command. This proof uses no real provider account.

## Granola bundle

Build the Node 24 runner with the digest from `artifacts/extensions/granola/` and `BUNDLE_ID=granola`. Configure its reviewed catalog and ordinary and verifier executables. Artifact generation leaves the default catalog empty. Add the files overlay for transcripts. The verifier can stay private if you skip public Granola notifications.

An admin supplies a Granola API key and explicitly approves sharing the accessible
summaries/transcripts. The default creates no people and imports 31 days of
history. `contacted_first` requires explicit owner/organizer evidence. Webhooks
are off by default; enabling them requires public HTTPS and a workspace API key.
Use reconnect for key rotation, and an explicit larger backfill for newly shared
old notes when polling alone cannot discover them. The Extensions page reports
last successful enumeration separately from pending/failed imports.

The Granola transport, mapping, verifier and lifecycle have deterministic provider
fixtures. API integration tests use real RLS Postgres, the secret broker and file
byte storage. They cover backfill, edits, availability recovery, reviewed key
rotation, uninstall and reimport after deletion. They do not call a
real Granola account. Hosted deployment and provider-account acceptance remain
separate launch evidence.

Build `retainer:extension-granola` with the emitted digest, then run `pnpm test:extensions:granola-bundle`. It checks immutable labels and runs the Node 24 verifier as non-root with a read-only filesystem and no network. It accepts signed payloads and rejects tampering, mismatched signed event IDs, and wrong release digests. It uses disposable signing material and never calls Granola.

## Exa enrichment bundle

Build the Node 24 runner with the digest from `artifacts/extensions/enrichment/` and `BUNDLE_ID=enrichment`. Select its catalog and executables as for Granola. Exa uses HTTPS at `api.exa.ai` and needs no webhook verifier. Set `EXA_API_KEY` before starting the launcher. It passes the key only to Exa jobs. Hosted Retainer configures its enrichment Lambda and covers Exa usage.

A workspace admin approves sending company names and websites, and people's
details (their name with the rest of their record), to Exa. A model suggests which objects hold companies and
people and where each detail goes; the admin reviews every choice, and can skip
People so no person is sent. An agent can propose the destinations with
`preview_extension`; only an admin approves them. When a company is created or
its name or domain changes, the extension looks it up in Exa company search and
fills only mapped fields that have no value and were not cleared: employee
count, LinkedIn URL, headquarters, description, industry, founded year, revenue,
funding and the latest round, and monthly web visits. When a person is created or
their name, email, company or LinkedIn URL changes, it reads their LinkedIn
profile, or searches by name with the rest of their record (email address
included) and by name alone, and a model picks the profile. It fills job title,
headline, location, seniority, department and LinkedIn URL the same way. Values people or other agents set are
never replaced, and existing records are not backfilled. **Edit mapping** on the
installation reviews a new mapping; it applies to later changes only. A company
lookup is one Exa search (about $0.008); a person costs two searches and a model
call, or one LinkedIn read ($0.001). Spec: `docs/specs/extensions-company-enrichment.md` §7.

The adapter's Exa transport, matching and lifecycle have deterministic fixtures,
and the API integration tests use real RLS Postgres. They verify installation
without a workspace secret and an upgrade from the workspace-key release.
Staging acceptance with a real Exa key is covered in
`docs/specs/extensions-company-enrichment-implementation.md` §4.3.

## treg bundle

Build the Node 24 runner with the digest from `artifacts/extensions/treg/` and
`BUNDLE_ID=treg`. Select its catalog and executables as for Granola. Allow
HTTPS egress to `treg.to` for this release. Set `TREG_TOKEN` on the Compose
launcher or in the hosted treg job Lambda's environment. The Compose launcher
passes the token only to treg jobs. The extension needs no webhook verifier.
Setup fails with `provider_not_configured` if the token is missing.

Before releasing a change to the extension, run
`node scripts/snapshot-treg-catalog.mjs` to refresh the checked-in snapshot.
The script reads the public catalog without credentials and prints the
providers in each route's plan next to the extension's fixed settings.

## Resend Inbox bundle

Build the Node 24 runner with the digest from `artifacts/extensions/resend-inbox/`
and `BUNDLE_ID=resend-inbox`. Select its catalog and executables as for Granola.
Allow HTTPS egress to `api.resend.com` for this release. It needs no webhook
verifier: it polls every minute.

Use a Resend team for this deployment alone if you can: the key reaches all the
mail in its team. Give it a domain named
`inbox.<your domain>` with receiving on and verified MX, SPF and DKIM records; the
name keeps workspaces off a domain with your own mail. Create a full-access key in
that team and set it as `RESEND_INBOX_API_KEY` on the Compose launcher or in the
hosted job Lambda's environment. The Compose launcher passes it only to Resend
Inbox jobs. The key can read and send from every inbox in the team, so the
bundle confines each installation to its own inbox
(`docs/specs/extensions-resend-inbox.md` §4.5).

Also set `RESEND_INBOX_DOMAIN` to that domain, such as `inbox.example.com`, on every
process that serves `/v1/extensions`. It isn't secret. An admin chooses the
workspace's address on it at install, and can't change it later. Without it, the
address check and installing fail with `domain_not_configured`. Setup fails with
`provider_not_configured` without the key, and with `domain_not_configured` unless the
same domain is verified in the team with receiving on.

Uninstalling keeps the workspace's mailbox at Resend. After a workspace is
permanently deleted, delete the inbox named `retainer:<workspace ID>` in the
team yourself. Until then Resend refuses its address to anyone else.

## Standalone app keys in key mode

A reviewed standalone installation becomes active immediately after the admin
approves its schema and read/write grant. Open **App credentials**, select access
and create a key. Copy it before closing; only a hash and prefix are stored.
Use it as a bearer credential for the REST API. Credential lists contain safe
metadata, and revocation waits for admitted writes to finish. Keys bind to the
installation's grant: upgrades that keep the same actor and scopes, and ordinary
settings changes, keep them working. Disable, uninstall, an actor or scope change
and reconnect revoke them; issue a new key afterward. The same app actor owns its uploads across keys. Standalone keys
access ordinary CRM operations, authorized files, the change feed and their own
installation metadata. Hosted execution state and provider-secret capabilities
remain lease-bound. Accounts-mode standalone apps connect through the separate
installation OAuth consent flow, which is still pending implementation.

### Google Calendar bundle

The artifact builder emits Google Calendar's catalog and executable metadata
under `artifacts/extensions/google-calendar/`. The installed release reads
from `https://www.googleapis.com` and exchanges and refreshes tokens through
`https://oauth2.googleapis.com`. The operator supplies the Google OAuth
client configuration and allowlists those origins. See the
[Google Calendar extension design](specs/extensions-google-calendar.md#3-connect)
for the registration ID, scope and callback.
