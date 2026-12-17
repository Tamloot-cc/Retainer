# Connect with Tamloot: implementation spec

Status: **built** and live since 2026-11-16 (#105, #106). Written
2026-11-15 and revised the same day after a review of both
products' specs (session lifecycle, cleanup, the `401` contract, the
callback). Spike corrections, same day, from real GoTrue
answers and a client harness (branch `spike/oauth-client-lifecycle`): §5.4,
§5.7, §5.8, §9 and §11 checks 1, 4 and 8.
Implements [extensions-tamloot-connect-prd.md](extensions-tamloot-connect-prd.md)
on the member connections in
[extensions-tamloot-implementation.md](extensions-tamloot-implementation.md).
Tamloot's side is `docs/superpowers/specs/2026-11-15-connected-apps-design.md`
in the Tamloot repository; its §10 is the contract this spec builds against.
§12 lists what this spec needs from Tamloot beyond it. Existing-code
references were checked on `6ae1e7b`, and those added in the revision on
`0669340`. Paths are relative to `packages/server/src` unless a package is
named.

## 1. Summary

A member clicks **Connect with Tamloot**, approves Retainer once in Tamloot and
lands back on the Connections tab with a connection that is starting. Retainer
is an OAuth client of Tamloot (authorization code with PKCE). Each connection
holds its own Tamloot session: an access token that lasts about an hour and a
refresh token.

The work has two parts, like member connections had:

- **Part A, the platform (§4).** A member registration can declare that it
  connects by OAuth. The server runs the browser handshake: it creates the
  state and the PKCE verifier, builds the authorize address, and on return
  hands the code to the registration's `connect` function. Nothing in Part A
  names Tamloot.
- **Part B, the Tamloot bundle (§5).** The bundle exchanges the code, keeps
  the tokens fresh, and gives up the session when the member disconnects.

The paste-a-key connection stays as it is. It is the only method where no
OAuth client is configured, which is every self-hosted server.

## 2. Decisions

| Question                                  | Decision                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Who calls Tamloot's token endpoint?       | The bundle, in its job function. The server never calls Tamloot.                                  |
| Who holds the OAuth client secret?        | Operator configuration. A run reads it through one runtime route; it is never stored in Postgres. |
| Where do tokens live?                     | In the secret broker, as one connection secret the bundle writes.                                 |
| What does the server own?                 | State, PKCE, the authorize address, the pending request, and starting `connect`.                  |
| Where does the member land after Tamloot? | On a page of the web app, which posts the code to the API.                                        |
| Can a connection change its method?       | No. Key or OAuth is fixed when the connection is created. To switch, disconnect and connect.      |
| Does the key option stay on hosted?       | Yes, as a secondary link, until the PRD's open question is decided (§13).                         |
| Which OAuth library?                      | None. One URL and two form posts do not need one.                                                 |
| What if access can't be given up?         | Retried for 24 hours, never dropped silently; then a notice, where the member can see it (§6.2).  |
| When is an exchanged session used?        | Only after `verifySource` passes. Until then it is `pending`, and a refused one is released.      |

**Why the bundle exchanges and refreshes.** On the hosted service the
function that holds the secret broker (`extensions`) and the `api` function
sit in subnets with no route to the internet. Only the sign-in function
(`control`) has one, and it has neither the secret broker nor run
credentials. Job functions run outside the VPC with open egress and already
call `api.tamloot.cc`. Doing the token calls there needs no new function, no
NAT and no protocol between functions, and "refresh once on 401" (Tamloot's
contract) happens in the same call that got the 401. The cost is that a
first-party bundle sees the client secret. It already holds each member's
tokens, and the secret alone reads nothing.

Twenty exchanges and refreshes app connections on its server
(`connection-provider-oauth-flow.service.ts`), because its server can reach
the internet. If Retainer later gives a trusted function egress, token
handling can move behind the broker without changing the handshake in §4.

**Why no library.** `@better-auth/core/oauth2` was the earlier candidate. Its
helpers would run either on the server, which cannot reach Tamloot, or inside
the MIT runner bundle, where they bypass the bundle's guarded transport
(timeouts, size caps, `redirect: 'error'`). The API also does not import
Better Auth (ARCHITECTURE.md §9).

## 3. What exists today

Read these first.

| Area               | Where                                                     | What it does                                                                                                   |
| ------------------ | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Member connections | `extensions/connections.ts`                               | `stage`, `connect`, reconnect, `disconnect`, `list`. The owner comes from the caller, never the payload.       |
| Pending secrets    | `extension-runtime/secrets.ts`, `0103_…_admission.sql`    | A secret is staged encrypted, bound to owner, installation and draft connection, for 15 minutes, then adopted. |
| Generated secrets  | `api/routes/extension-runtime.ts`                         | A run may write a secret declared `generated`, with a revision check (`PUT …/runtime/secrets/:name`).          |
| One run at a time  | `extension_jobs_one_running_connection_uq`                | A connection never has two running jobs.                                                                       |
| Needs reconnect    | `extension-runtime/lifecycle.ts`                          | A job failing with `provider_unauthorized` sets `needs_reconnect` and deletes the connection's schedules.      |
| Disconnect         | `extension-runtime/connections.ts`                        | Fences runs, retires secrets at once, queues the `disconnect` hook for up to 24 hours, without secrets.        |
| Tamloot bundle     | `packages/runner/src/tamloot*.ts`                         | Reads `apiKey`, calls six GET endpoints through `TamlootProvider`.                                             |
| Connections tab    | `packages/web/src/routes/extensions/connections.tsx`      | "Your connection" card, the connect form, and the admin table.                                                 |
| Hosted functions   | `lambda/extensions.ts`, `docs/specs/extensions-lambda.md` | `/v1/extensions` and the broker are served by `extensions`. Job functions have open egress and no database.    |

## 4. Part A: OAuth for member connections

### 4.1 Operator configuration

New setting `RETAINER_EXTENSION_OAUTH_CLIENTS` (`config.ts`): a JSON object
keyed by registration universal ID.

```json
{
  "54326882-cc28-4983-a5fe-cf0298520b68": {
    "clientId": "<client uuid>",
    "clientSecret": "<secret>",
    "authorizationEndpoint": "https://app.tamloot.cc/oauth/start",
    "tokenEndpoint": "https://db.tamloot.cc/auth/v1/oauth/token",
    "apiOrigin": "https://api.tamloot.cc",
    "scope": "email",
    "keyFallback": true
  }
}
```

- `clientId`, `clientSecret`, `authorizationEndpoint` and `tokenEndpoint` are
  required. The token endpoint above is an example; take the real one from
  Tamloot's authorization server metadata (§12).
- `apiOrigin` is optional: where the bundle sends the tokens it gets. Without
  it the bundle uses the origin built into its release. It exists so a staging
  deployment can use Tamloot's staging client and API together.
- `scope` is optional and sent as is. Without it no `scope` parameter is sent.
- `keyFallback` is optional, default `true`. `false` hides and refuses the key
  method for this registration.
- Every address must be `https`. `http` is accepted only for `localhost` and
  `127.0.0.1`, for tests and local work.

These are operator inputs, like the catalog. A workspace cannot set or read
them. `extension-control/configuration.ts` parses the value and fails startup
with the existing redacted configuration error when it is malformed, or names
a registration whose releases declare no `oauth`. Pass the parsed map to the
app as `AppDeps.extensionOAuthClients`.

OAuth is **available** for an installation when its release declares `oauth`
(§4.2), a client is configured for its registration, the secret broker is
configured and `RETAINER_PUBLIC_ORIGIN` is set.

The redirect address is fixed per deployment:
`<RETAINER_PUBLIC_ORIGIN>/app/connect/callback`.

Set the variable on every process that serves `/v1/extensions`: the
`extensions` function on the hosted service, the API container in Compose.

### 4.2 Manifest (`@retainer/extension`, MIT)

Two optional blocks, with no zod defaults, so manifests that omit them keep
their digests.

```ts
oauth: z.strictObject({
  verifierSetting: name, // the PKCE verifier, staged by the server at start
  codeSetting: name,     // the authorization code, staged by the server on return
  tokenSetting: name,    // whatever the bundle stores after the exchange
  keySetting: name.optional(), // a secret a member may paste instead
  revokeUrl: z.url(),          // where a member revokes the app (§6.2)
}).optional(),
gettingStarted: z.strictObject({
  text: z.string().min(1).max(300),
  linkLabel: z.string().min(1).max(60),
  url: z.url(), // https only
}).optional(),
```

Validation, in `checkConnections`:

- `oauth.revokeUrl` and `gettingStarted.url` must use `https:`; any other
  scheme is refused. `z.url()` alone accepts any scheme, and both are shown
  to members as links.
- `oauth` and `gettingStarted` require `connection: 'member'`.
- The verifier, code and token settings are three different settings, each
  `level: 'connection'`, `secret: true` and `generated: true`. `generated`
  already means "never a form input": `MemberConnections.stage` refuses it, so
  only the server can stage handshake material.
- `keySetting`, when present, is a connection-level secret that is not
  generated.
- With `oauth`, no connection-level secret may be `required: true`. The method
  decides which secrets a connection needs (§4.5).
- The `connect` function's `secrets` must list the verifier, code and token
  settings.
- A `disconnect` hook may now declare `secrets`, limited to generated
  connection secrets. Replace the "disconnect hooks cannot request secrets"
  rule with this one. `functionSecrets` returns `fn.secrets ?? []` for a
  disconnect hook; today it always returns `[]`.

### 4.3 Persistence

Generate the structural migration with
`pnpm db:generate --name connection_authorizations`, and a separate custom
migration for the SQL functions in §4.7. Never edit a generated migration.

New table `extension_authorizations`, one row per handshake in progress:

| Column                             | Notes                                                             |
| ---------------------------------- | ----------------------------------------------------------------- |
| `id`, `workspace_id`               | RLS by workspace, like its siblings                               |
| `installation_id`                  | Tenant FK to the installation, cascade                            |
| `connection_id`                    | The existing connection (reconnect) or the draft ID of a new one  |
| `owner_id`                         | The member who started it                                         |
| `state_hash`                       | SHA-256 of the state, hex. Unique with `workspace_id`             |
| `verifier_ref`                     | The pending secret that holds the PKCE verifier                   |
| `settings`                         | The non-secret connection settings chosen at start                |
| `reconnect`, `expected_generation` | Set for a reconnect                                               |
| `created_at`, `expires_at`         | `expires_at` is the verifier's pending-secret expiry (15 minutes) |
| `consumed_at`                      | Set once, by the completion that wins                             |

New columns on `extension_connections`:

- `credential text not null default 'key'`, checked in `('key', 'oauth')`.
- `authorization_started_at timestamptz`: when the member clicked, copied from
  the request. Used for the measure in §7.
- `disconnect_secrets text[] not null default '{}'`: the secrets the reviewed
  disconnect hook declares. Written wherever `disconnect_function_id` is
  written (connect, reconnect, release adoption), for the same reason: the
  lower layer must not import the catalog.
- `release_incomplete_at timestamptz` and `release_notice_dismissed_at
  timestamptz`: set when a cleanup that holds provider credentials did not
  finish (§4.7). They drive the member's notice (§6.2).
- `release_incidents text[] not null default '{}'`: the incident IDs already
  recorded for this connection (§4.7), each matching the result pattern
  (at most 89 characters), at most 32, oldest dropped first.

### 4.4 Starting an authorization

`POST /v1/extensions/:id/connections/authorize`, scope `read`, a person only
(the existing `human` check).

```ts
// request
{ settings: Record<string, string | boolean | number>,
  connectionId?: string, expectedGeneration?: number, // reconnect
  loginHint?: string }                                // an email, at most 254 characters
// 201
{ authorizationUrl: string, state: string, expiresAt: string }
```

Steps, in `MemberConnections` (new method `authorize`), following `stage`:

1. In a workspace transaction, with the same locks as `connect`
   (the schema lock, the member lock, the installation and queue locks): the
   installation is active, OAuth is available (else `409 oauth_unavailable`),
   and `validateConnectionSettings` passes.
2. New connection: the caller has no live connection (else
   `409 connection_exists`). Reconnect: the connection is the caller's, not
   disconnected (else 404), its `credential` is `oauth` (else
   `409 credential_mismatch`) and `expectedGeneration` matches (else
   `409 stale_plan`). For a reconnect, a `{ keep: 'current' }` cleanup of
   this connection that is **running** refuses the start with
   `409 cleanup_running`; the web app shows "Retainer is finishing an
   earlier attempt. Try again in a moment." One that is **queued** is left
   queued and deferred while this request is open (§4.7).
3. Create the verifier (32 random bytes, base64url; the challenge is its
   base64url SHA-256) and the state:
   `v1.<workspaceId>.<installationId>.<nonce>`, where the nonce is 32 random
   bytes, base64url. The two IDs are routing hints for a callback that
   opens in another tab (§6.1). They are not secret and grant nothing: the
   server stores the SHA-256 of the whole state and accepts it only by
   exact match, after the ordinary membership and owner checks.
4. Stage the verifier through `broker.stage` under the manifest's
   `verifierSetting`, bound to the caller and to the connection ID (the
   existing one, or a new UUID for a new connection).
5. Delete the caller's other unconsumed requests for this installation, and
   rows of this workspace that expired more than an hour ago. Insert the
   request. A member has one handshake in progress per installation;
   starting again replaces the earlier one.
6. Return the authorize address: `authorizationEndpoint` with
   `response_type=code`, `client_id`, `redirect_uri`, `state`,
   `code_challenge`, `code_challenge_method=S256`, `scope` when configured,
   and `login_hint` when the request carried one.

`loginHint` is a suggestion that Tamloot shows in its sign-up form. It carries
no authority: the server checks only that it looks like an email and forwards
it. The owner still comes from the credential.

### 4.5 Completing it

`POST /v1/extensions/:id/connections/authorize/complete`, scope `read`, a
person only. The web app sends it with `X-Retainer-Workspace` set to the
workspace named in the state, through the ordinary session middleware and
its CSRF header check. Nothing about either is relaxed.

```ts
// request: exactly one of code and error
{ state: string, code?: string, error?: string }
// 200
{ id: string, state: 'connecting' } | { cancelled: true }
```

1. Find the request by the SHA-256 of the whole `state` in this workspace
   and installation. It must belong to the caller, be unconsumed and
   unexpired. Anything else is `409 authorization_expired`, including a
   state that does not parse or whose IDs name another workspace or
   installation. The answer does not say which check failed. A caller who
   is not a member of the named workspace gets the middleware's ordinary
   refusal, the same for a workspace that does not exist; so a state, real
   or forged, tells the caller nothing they could not learn without it.
2. With `error`: claim the request the same way a code does,
   `delete … where id = … and consumed_at is null and expires_at >
   clock_timestamp()`, after the same queue lock. One row deleted returns
   `{ cancelled: true }`. No row means a code completion won or the request
   expired, and the answer is `409 authorization_expired`; a decline never
   reports success beside a connection that started.
3. With `code` (1 to 2,048 characters): stage it through `broker.stage` under
   `codeSetting`, bound to the request's connection ID.
4. Run the existing connect transaction with the request's settings, both
   pending references and `credential: 'oauth'`. Its first statement marks the
   request consumed: `update … set consumed_at = now() where id = … and
   consumed_at is null and expires_at > clock_timestamp()`, run after the queue
   lock that claiming a job takes is held. `clock_timestamp()`, not `now()`:
   `now()` is the transaction's start, and a wait for the lock can cross the
   expiry. No row means another completion or a decline won, or the request
   expired in the meantime: `409 authorization_expired`, and the transaction
   rolls back. So a request is either consumed while unexpired, and the same
   transaction cancels the connection's deferred partial release job
   (`superseded`, §4.7), or it is not, and the job may run. The same transaction
   copies `created_at` to `authorization_started_at`.

`connect` (`extensions/connections.ts`) changes in three places:

- It takes the credential from its caller. The public connect and reconnect
  routes always mean `key`.
- It replaces the "required connection secret missing" loop for a manifest
  with `oauth`. An `oauth` connection needs references for the verifier and
  the code and none for `keySetting`. A `key` connection needs `keySetting`,
  staged or already stored, and no handshake reference. A `key` connect is
  refused with `422 invalid_connection` when OAuth is available and
  `keyFallback` is `false`.
- A reconnect with the other credential is `409 credential_mismatch`.

Everything after that is unchanged: the row is `connecting`, the `connect`
function is queued, and a failure there is `setup_failed`.

### 4.6 What a run can read

`GET /v1/extensions/:id/runtime/oauth-client`, a live run only.

```ts
{ clientId: string, clientSecret: string, tokenEndpoint: string,
  redirectUri: string, apiOrigin?: string }
```

It is admitted like a runtime secret read (`admitRun` with purpose
`runtime`), and only for a function whose declared `secrets` include the
release's `tokenSetting`. A `configure` run is refused. The response is sent
with `cache-control: no-store`. Without a configured client it answers
`409 oauth_unavailable`.

The handshake secrets and the token secret are ordinary connection secrets:
the run reads them with `GET …/runtime/secrets/:name` and writes the token
secret with `PUT`, as generated secrets work today.

### 4.7 Disconnect hooks read their secrets

Disconnecting must give up the session in Tamloot, and the token is the only
way to name it. Today `retainer_retire_member_secrets` makes every secret
unreadable at once and `retainer_admit_secret_run` refuses disconnect jobs.

- `retainer_retire_member_secrets`: secrets named in the connection's
  `disconnect_secrets` get `delete_after = disconnected_at + 24 hours`, the
  window in which the cleanup job can run. All others are retired at once, as
  today.
- `retainer_admit_secret_run`: admit a read, never a write, for a job with
  `trigger_kind = 'disconnect'` whose connection is `disconnected` at the
  job's generation and inside its 24 hours, under the same installation
  conditions `admitRun` uses for cleanup (`extension-runtime/admission.ts`).
- When the cleanup job of a **disconnected** connection reaches a final state
  (succeeded, failed for good or expired), retire the retained secrets at
  once, in the transaction that records the result. A new function
  `retainer_finish_member_cleanup` does it, granted to the role that records
  job results. It never runs for the failed-connect cleanup below, which
  retires nothing.
- `retainer_connection_secret_names` already hides retired secrets, so reads
  of a disconnected connection list none.

A hook that declares no secrets behaves exactly as before.

**Every path that disconnects.** All of them call `disconnectConnection`
(`extension-runtime/connections.ts`), which queues the hook. This works
today; the spec documents it and adds tests (§9), it does not redesign it.

- **Member or admin disconnects one connection** (`extensions/connections.ts`).
  The hook is queued and claimed while the connection is `disconnected` and
  inside its 24 hours (`0109`, `retainer_extension_jobs_due`).
- **The member leaves or is removed** (`workspaces/leaving.ts`).
  `disconnectMemberConnections` does the same for each of the member's
  connections.
- **An admin uninstalls the extension** (`extensions/service.ts`). Each
  connection is disconnected first. `retainer_retire_extension_secrets` then
  sets a 24-hour `delete_after`, the same window. The installation stays
  `uninstalling` until every `disconnect` job succeeds (`queue.ts`, then
  `retainer_finish_extension_cleanup`), or until maintenance ends cleanup at
  24 hours.
- **The workspace is deleted** (`extension-runtime/workspace-deletion.ts`).
  The same as uninstall: `0109` still claims `uninstall` and `disconnect`
  jobs for a workspace with `deletion_scheduled_at` set.

`retainer_retire_extension_secrets` sets `delete_after` 24 hours out and does
not shorten the window. The rule to keep, and test: on every path the
retained token secret stays readable by the hook for 24 hours after the
disconnect, and is deleted when the hook finishes or at the deadline.

**Cleanup after a failed connect.** A connect that fails can leave sessions
the bundle holds but no longer wants: one rejected by `verifySource`, or old
ones it could not release yet (§5.5). Ordinary runs stop when the connection
leaves `active`, so the platform runs the hook for them, with input
`{ "keep": "current" }`: a **partial release job**. It reuses the bundle's
`disconnect` hook, so the manifest and the extension protocol gain no new
trigger kind; the server tells it apart by one named predicate, never by a
guard written at each site.

- **Queued.** `failInstallation` (`extension-runtime/lifecycle.ts`) queues
  it in the same transaction when it moves an OAuth connection whose
  `disconnect_secrets` is not empty to `setup_failed` (a `connect` job) or
  to `needs_reconnect` (any other job), at the connection's generation after
  the move, with dedupe key `abandoned:<connection>:<generation>`. Its
  deadline is fixed then: `expires_at = clock_timestamp() + 24 hours`.
  Nothing extends it: carrying the job across a disable keeps it, and the
  manual retry route (`POST …/runs/:run/retry`) leaves `expires_at` as it is
  for a partial job instead of resetting it. Nothing else queues it, and it
  never queues itself.
- **Input.** `lifecycleInputSchema` for `disconnect` becomes
  `{ keep?: 'current' }`. Jobs queued today carry `{}`: release everything.
- **One predicate.** A SQL function
  `retainer_partial_release_job(trigger_kind text, input jsonb)`, true for
  `trigger_kind = 'disconnect'` with `input->>'keep' = 'current'`, and its
  TypeScript twin `isPartialReleaseJob(job)` in
  `extension-runtime/lifecycle.ts`. "Disconnect cleanup" everywhere below
  means `trigger_kind = 'disconnect'` and **not** this predicate. Every site
  in the list after the table uses one of the two; a test asserts that no
  query in `extension-runtime/` or `extensions/` reads
  `trigger_kind = 'disconnect'` without it.
- **One blocking rule.** Whether a partial job holds a release change is
  one expression, defined once as the SQL function
  `retainer_partial_release_blocking(job extension_jobs)` with its
  TypeScript twin `isPartialReleaseBlocking(job, now)`:

  ```sql
  retainer_partial_release_job(j.trigger_kind, j.input)
    and j.status in ('queued', 'running')
    and (clock_timestamp() < j.expires_at
         or (j.status = 'running' and clock_timestamp() < j.lease_until))
  ```

  Before its deadline the job blocks whether it is queued, running, or
  `running` with an expired lease after its worker died and before the
  claim path reclaims it, so a crashed attempt is never cancelled by a
  release change. After its deadline only an attempt with a live lease
  blocks, since it may have a `DELETE /v1/access` in flight.
  `cleanupPending`, `retainer_extension_upgrades_due` and the table's
  "Counted" column all use this function and nothing else.

- **Every admission layer** admits it while the connection is
  `setup_failed` or `needs_reconnect` at the job's generation, the job's
  `expires_at` has not passed, and the installation is `active`:
  - `retainer_extension_jobs_due` claims it;
  - `admitRun` (`extension-runtime/admission.ts`) counts it as cleanup:
    `purpose` other than `crm`, no CRM, KV or children, exactly like the
    `disconnect` branch for a disconnected connection;
  - `retainer_admit_secret_run` admits a read, never a write, of the
    secrets the hook declares;
  - the runtime routes a cleanup run already uses (the installation read
    behind `sdk.extension(id)`, and secret reads) admit it through
    `admitRun`, and so does `GET …/runtime/oauth-client` (§4.6), which a
    hook needs to refresh a session before releasing it. The same holds for
    the full hook on a disconnected connection.
- **Not beside a member's reconnect.** It takes the connection's one running
  slot (`extension_jobs_one_running_connection_uq`). Starting a reconnect (§4.4)
  is refused while it runs. While the connection has an unconsumed, unexpired
  `extension_authorizations` row, `retainer_extension_jobs_due` does not claim
  it: the check runs under the queue lock that starting an authorization also
  takes, so no attempt the platform admits gives up a session while a reconnect
  is open. An attempt fenced by a disable is the one exception, below. Starting
  the browser handshake changes nothing else, and the job's `expires_at` is not
  extended. The table below says what each outcome of the handshake does.
- **Changes nothing about the connection.** It never releases `current`
  (after a rejected reconnect, that is the member's previous session). It
  writes no secret, so entries it released stay in the store until a later
  run finds them gone and removes them (§5.7: releasing a session that is
  already gone counts as done). Its result never calls `failInstallation`,
  never sets `state`, `health` or `last_error`, never retires or deletes a
  secret, and never queues another job. The connection keeps the code and
  status of the failure that queued it, such as `source_account_changed`.
  Its only effect, when it does not succeed, is `release_incomplete_at`
  below.

Who ends a partial release job, for every event. "Counted" is whether
`cleanupPending` (`extensions/service.ts`) counts it, which holds a release
change or an auto-upgrade with `409 cleanup_pending`.

| Event                                                                                       | Owner                                                  | What happens to the job                                                                                                          | Counted        |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Claimed while admitted (above)                                                              | the claim and result path (`queue.ts`)                 | runs; the result ends it: succeeded, failed (`cleanup:<job id>`), or `retry` inside the deadline                                 | yes, see below |
| `expires_at` passes while it is not claimed, for any reason                                 | the maintenance sweep (below)                          | failed, `cleanup_deadline_expired`, and `cleanup:<job id>`                                                                       | no             |
| A reconnect starts                                                                          | `authorize/start` (§4.4)                               | running: the start answers `409 cleanup_running`. Queued: stays queued, not claimed while the request is open                    | yes            |
| A reconnect completes (the connection leaves its failed state)                              | the connect transaction of `authorize/complete` (§4.5) | cancelled, `superseded`, in the same transaction; the reconnect's `connect` gives the sessions up in step 7                      | no             |
| The request is declined or expires                                                          | the claim path                                         | claimed again as before, inside the same `expires_at`                                                                            | yes            |
| Disconnect, member removal                                                                  | `disconnectConnection` (exists today)                  | cancelled with every job of the connection; the full hook it queues takes over the same sessions                                 | no             |
| Install completion moves the connection to `connecting` (re-enable, install retry, upgrade) | the install completion in `queue.ts`                   | cancelled, `superseded`, in the same transaction; the `connect` it queues gives the sessions up, or queues a new job if it fails | no             |
| The installation is disabled                                                                | `transition` → `cancelRuns` (`locks.ts`)               | carried to the new generation with its `expires_at`; a disabled installation never admits it, so re-enable or the sweep ends it  | yes, see below |
| Uninstall, workspace deletion                                                               | `cancelRuns`, then `disconnectConnection`              | cancelled; the full hook takes over; never holds the installation in `uninstalling`                                              | no             |
| A release change or an auto-upgrade                                                         | `cleanupPending`                                       | refused while the job is counted; once not counted, the change first fails it as the sweep does, then cancels the rest           | yes, see below |

So every event that makes the job unclaimable either ends it in the same
transaction or leaves `expires_at`, which the sweep owns. "Counted" is the
blocking rule above: a queued job past its deadline holds nothing, even
before the sweep runs, and a running attempt with a live lease holds until
it settles. A release change therefore waits at most 24 hours from when the
job was queued, plus the time an attempt already running then takes to
settle, which its lease bounds.
While the job is counted, the change never cancels it: a job of the old
release could not be admitted after the change, and an upgrade whose
`install` fails would leave its sessions with no run and no report. Once it
is no longer counted, the release change in `commitPlan`
(`extensions/service.ts`), which calls `cancelRuns` with no cleanup
generation and so cancels every job of the installation, first runs the
sweep's step for that installation under the same queue lock: each partial
job past its `expires_at` is failed with `cleanup_deadline_expired` and
`cleanup:<job id>` is recorded before anything is cancelled. So a release
change made after the deadline but before the next maintenance tick loses
no incident. Auto-upgrade already runs after `maintain()` in the same tick,
and takes the same step.

**An attempt already in flight when the installation changes.** Disabling
calls `cancelRuns` with a cleanup generation, which requeues a running
disconnect job, clears its lease and fences its credential
(`extension-runtime/locks.ts`; its comment says provider side effects are
at least once). The fence stops the old attempt's platform calls (secret
reads, its result), but a `DELETE /v1/access` it already sent still reaches
Tamloot. A partial job is no different: after a quick disable and re-enable,
the install completion supersedes it (table) and queues a `connect`, or the
member starts a reconnect, while that request may still finish. Its target
was chosen when it was sent: `pending` or an entry in `release`, not
`current` at that time, and never a session from a code exchanged after it
was sent. A `pending` session can be promoted to `current` before the
delayed request lands, so the request can end what has since become
`current`. This spec keeps those framework semantics rather than adding a
cancellation protocol. What can happen depends on when the request lands:

- **Before the next `connect` verifies `pending`:** step 5's
  `GET /v1/me` gets `401`, then `invalid_grant` on refresh, and the
  `connect` fails with `provider_unauthorized`: the connection is
  `setup_failed` and nothing is imported. The member connects again.
- **After that `connect` promoted the session:** imports so far came from
  the account `verifySource` checked. The next request with `current` gets
  `401` and a failed refresh, and the connection becomes `needs_reconnect`
  (§5.6). The member reconnects.
- **It ended Retainer's last session:** Tamloot revokes the approval
  (§5.5, Order), and a code exchanged in the meantime fails the same way
  at its first check; the member sees Tamloot's approval screen again.

In every order, promotion still needs `verifySource`, so nothing is ever
imported from the wrong account, and no access is hidden: the request only
ends access, and a session it ended counts as given up (§5.7). An entry it
ended but could not remove is checked or retried by the next run as usual.

**The maintenance sweep.** `retainer_extension_maintenance_due` (`0109`)
also returns an installation, in any state, that has a partial release job
`queued`, or `running` with an expired lease, whose `expires_at` has
passed. `maintain()` (`queue.ts`) locks the queue for it and, for each such
job, sets `failed` with `cleanup_deadline_expired`, fails its open attempt,
and records `cleanup:<job id>` in the same transaction (below). It never
depends on the job being admittable, never changes the connection's
`state`, `health` or `last_error`, and retires no secret.

**Sites that use the predicate.**

- `cancelRuns` (`extension-runtime/locks.ts`) takes why it runs: for a
  disable or an enable (`extensions/service.ts`) it carries a partial job
  like disconnect cleanup, keeping `expires_at`; for an uninstall
  (`transition`) or a workspace deletion (`workspace-deletion.ts`) it
  cancels it. Before a release change or an auto-upgrade calls it with no
  cleanup generation, the sweep's step runs for that installation (above),
  so no partial job past its deadline is cancelled without its incident.
- `failDisconnectCleanup` (`locks.ts`) and the uninstall completion checks
  in `queue.ts` (after a `disconnect` and after the `uninstall` job) read
  disconnect cleanup only.
- `cleanupPending` counts disconnect cleanup, and a partial job only
  through `retainer_partial_release_blocking`; so does
  `retainer_extension_upgrades_due`
  (`0107`), which picks the installations auto-upgrade tries.
- `runnable` in `queue.ts`, used at claim, on every leased call and by the
  retry route: a partial job is runnable while the installation is
  `active` and the connection is `setup_failed` or `needs_reconnect`, never
  under the disconnected-connection rule.
- The claim path's `cleanup_deadline_expired` check for a disconnected
  connection (`queue.ts`, `connection_cleanup_live`) applies to disconnect
  cleanup only; a partial job's deadline is its `expires_at`.
- The `health='ok'` reset after a lifecycle job, `finishLifecycle` and
  `retainer_finish_member_cleanup` skip a partial job.
- The install completion in `queue.ts` and the connect transaction of
  `authorize/complete` cancel the connection's partial job, as in the
  table.
- The retry route keeps a partial job's `expires_at`.
- The admission layers above (`retainer_extension_jobs_due` and
  `retainer_admit_secret_run`, last replaced in `0103`), and the sweep.

**When cleanup does not finish.** Reports are idempotent and kept by the
server, never by the bundle's store, so a crash can repeat a report but
never lose one. The execution result (`@retainer/extension`,
`executionResultSchema`) gains `releaseIncomplete?: string[]`: at most 8
incident IDs, each matching `^[a-z]{1,8}:[a-z0-9-]{1,80}$` (at most 89
characters; a lowercase canonical UUID fits), allowed with any status. The
transaction that records a job's result locks the connection row
(`for update`) and, for each ID not yet in the connection's
`release_incidents`, appends it and stamps `release_incomplete_at` with
`greatest(clock_timestamp(), release_incomplete_at + 1µs,
release_notice_dismissed_at + 1µs)`, so a new incident is always later than
the last one and than the last dismissal. An ID already there changes
nothing. It
also records the incident `cleanup:<job id>`, the job's UUID in lowercase
with hyphens, when a `disconnect` job of a connection with non-empty
`disconnect_secrets` fails (for good, out of retries, or at the 24-hour
deadline).

The Tamloot bundle uses two kinds of ID:

- `exchange:<codeHash>`: an exchange that may have left a session nobody
  holds (§5.5). Every `connect` and every cleanup run reports each one in
  `lost`.
- `release:<id>`: a session in `release` that Retainer has been trying to
  give up for 24 hours or more (§5.3). A run reports it only when it tried
  to give the entry up in that run, or checked it with a read that does not
  revoke, and could not confirm Retainer has no access through it (§5.5,
  §5.6, §5.7). An entry merely still in the store is not reported.

It keeps reporting them; the server's dedupe makes that safe. At most four
of each kind fit in a store, so a result never carries more than eight.

**Two different 24-hour limits.** A cleanup job, the full hook after a
disconnect or the `{ keep: 'current' }` hook, has a **deadline**: at 24
hours it stops, `cleanup:<job id>` is recorded and, after a disconnect, the
tokens are deleted. An active connection has **no deadline** for its
`release` list: its runs keep giving each entry up for as long as the
connection runs (§5.6). Twenty-four hours after an entry's `since`, they
report `release:<id>`, so the member sees the notice while the retries go
on. A session given up after the notice showed does not withdraw it; the
member dismisses it. Dropping the oldest of
32 recorded IDs can at worst show one old incident again, never hide a new
one.

A cleanup job cancelled by a completed reconnect or a disconnect sets
nothing: the run that replaced it reads the same store and reports the same
IDs. Starting a browser handshake alone replaces nothing; it only defers the
job. The member
sees a notice whenever `release_incomplete_at` is later than
`release_notice_dismissed_at` (or nothing was dismissed). A dismissal hides
what was reported before it. The same incident reported again after a
dismissal is deduped and stays hidden; a new incident sets a later
`release_incomplete_at` and shows again (§6.2).
**Dismissing.**
`POST /v1/extensions/:id/connections/:cid/release-notice/dismiss`, the owner
only, with `{ at }`: the `releaseNotice.at` the member saw. `at` is an
opaque string: the server writes it as `release_incomplete_at::text`, at
full microsecond precision as the cursors do (`created_at::text as stamp`
in `comments/service.ts`, checked by `db/pagination.ts`), and the
web app sends it back unchanged, never through a JS `Date` or
`toISOString()`, which would keep milliseconds only. Under the same row
lock, if `release_incomplete_at = at::timestamptz` in SQL, it sets
`release_notice_dismissed_at = release_incomplete_at`, the stored value, not
the click time and not the client's value. Otherwise it answers
`409 notice_changed`, changes nothing, and the web app reloads the notice.
Before the cast, the server checks `at` against the cursor stamp pattern in
`db/pagination.ts` (at most 64 characters, an ISO time with up to six
fractional digits and an offset). An `at` that doesn't match is
`409 notice_changed`, never a database error.
So a dismissal hides exactly the incident on screen. One recorded between
loading the page and clicking stays visible. A forged or future `at` never
matches, so it hides nothing. Retainer never claims the access ended when it
did not.

### 4.8 Reads

- `ExtensionConnection` gains `credential` and `hasImportedItems`: whether
  the connection's source account has at least one source item past
  `reserved`. `list` computes it through `source_bindings`.
- `ExtensionConnection` also gains `releaseIncompleteAt`. `list` already
  returns disconnected connections (all of them to an admin, the caller's
  own otherwise), so the warning is read back from the database, not from
  the browser, and survives the disconnect.
- `ExtensionInstallation` gains `releaseNotice: { connectionId, at } | null`,
  with `at` the opaque full-precision string described in §4.7,
  for the caller: their most recent connection on this installation whose
  `release_incomplete_at` is later than its `release_notice_dismissed_at`,
  or has no dismissal. It stays until the member dismisses it. It is
  computed from the caller only, so it never shows another member's
  connections.
- `ExtensionInstallation` gains `connectionMethods` for a member
  registration: `['oauth', 'key']`, `['oauth']` or `['key']`, from the
  manifest and §4.1.

### 4.9 Interfaces

- SDK: `authorizeExtensionConnection(id, input)`,
  `completeExtensionAuthorization(id, input)`,
  `dismissReleaseNotice(id, connectionId, at)` and, for runs,
  `extensionOAuthClient(id)`.
- MCP stays read-only. `list_extension_connections` shows `credential`.
- New error codes: `oauth_unavailable`, `authorization_expired`,
  `credential_mismatch`, `cleanup_running`, `notice_changed`. New job
  result codes from the Tamloot bundle: `release_backlog`, `lost_backlog`,
  `exchange_interrupted`, `release_incomplete` (§5), and the result field
  `releaseIncomplete` (§4.7).

## 5. Part B: the Tamloot bundle

### 5.1 Contract (`packages/runner/src/tamloot-contract.ts`)

- `apiKey` becomes `required: false`.
- Three new settings, each `type: 'string'`, `level: 'connection'`,
  `secret: true`, `generated: true`, `required: false`: `oauthVerifier`,
  `oauthCode`, `oauthTokens`.
- `oauth: { verifierSetting: 'oauthVerifier', codeSetting: 'oauthCode',
  tokenSetting: 'oauthTokens', keySetting: 'apiKey', revokeUrl:
  'https://app.tamloot.cc/dashboard/settings?tab=apps' }`.
- `gettingStarted: { text: 'No meetings to import yet. Record a meeting with
  Tamloot and it shows up here a few minutes after it ends.', linkLabel:
  'Open Tamloot', url: 'https://app.tamloot.cc' }`.
- A new function `disconnect` with trigger `{ kind: 'disconnect' }`,
  `timeoutSeconds: 60` and a new fixed UUID, `TAMLOOT.disconnect`.
- Function secrets: `connect` reads all four; `poll`, `scan` and
  `sync-session` read `apiKey` and `oauthTokens`; `disconnect` reads
  `oauthTokens`.

The release changes settings and adds a function, so it is not a code-only
upgrade: an admin reviews it once (`extensions/auto-upgrade.ts`). The upgrade
runs `connect` again for every connection. Key connections reconnect with
their key.

### 5.2 Which credential a run uses

A run reads the installation once (`sdk.extension(id)`), as today. Its
`secrets` map says which secrets the connection has. `oauthTokens` or
`oauthCode` present means OAuth: `connect` receives both, and `poll`,
`scan` and `sync-session` receive `oauthTokens` but not `oauthCode`
(§5.1). Otherwise the run uses `apiKey` exactly as today. The method is
fixed per connection (§2), so the two never mix.

### 5.3 The token secret

`oauthTokens` holds one JSON value, parsed with zod on every read:

```ts
const session = z.strictObject({
  accessToken: z.string(), refreshToken: z.string(),
  expiresAt: z.iso.datetime({ offset: true }),
});
const tokenStore = z.strictObject({
  codeHash: z.string().length(64),        // SHA-256 of the last code this connection was given
  exchange: z.enum(['ready', 'started', 'exchanged', 'promoted', 'refused', 'lost']), // that code's state (§5.5)
  uncertain: z.boolean(),                 // sticky: an attempt for codeHash may have been processed unseen
  failure: z.string().nullable(),         // terminal failure code for codeHash, replayed on a same-code run
  lost: z.array(z.string().length(64)).max(4), // unique codeHashes of exchanges that may have left a session nobody holds
  current: session.nullable(),            // the verified session runs use
  pending: session.nullable(),            // exchanged, not yet verified; never used to import
  release: z.array(z.strictObject({       // sessions to give up in Tamloot
    id: z.uuid(),                         // stable incident ID, set when the entry is added
    session, since: z.iso.datetime({ offset: true }),
    reason: z.enum(['replaced', 'rejected']),
  })).max(4),
});
```

A connection holds at most six sessions: `current`, `pending` and four to
release. A session gets its `id`, a random lowercase UUID, and its `since` when
it joins `release`, and keeps both until it leaves: a refresh or a retry
rewrites its tokens, never its `id` or `since`. Nothing is ever removed from
`release` except by releasing it (§5.7), and nothing is ever removed from
`lost`. `lost` holds each hash once: adding a hash that is already there changes
nothing, so repeating a stage after a backlog failure never inflates it. Both
caps are kept by refusing new work (§5.5 step 3), never by dropping an entry.
The store records what happened; it never records whether something was reported
(§4.7).

Every write uses the revision the run read (`expectedRevision`). On
`revision_conflict` the run reads again and uses what is stored; it does not
write over it.

### 5.4 Token calls (`packages/runner/src/tamloot-oauth.ts`, new)

Both are form posts to `tokenEndpoint` with HTTP Basic client
authentication, through the injected transport, with a 20-second timeout,
`redirect: 'error'`, a 64 KiB response cap and no logging of bodies.

- Exchange: `grant_type=authorization_code`, `code`, `redirect_uri`,
  `code_verifier`.
- Refresh: `grant_type=refresh_token`, `refresh_token`.

A response must carry `access_token` and a positive `expires_in`. A refresh
response without `refresh_token` keeps the old one.

Tamloot's token endpoint is GoTrue, and its refusals do not all use the RFC
6749 `error` field. Observed on GoTrue v2.197.0, local and hosted staging
(spike 2026-11-15):

| Call     | Situation                                                         | Answer                                          |
| -------- | ----------------------------------------------------------------- | ----------------------------------------------- |
| Exchange | spent, expired or unknown code; wrong client; bad PKCE            | `400`, `error: invalid_grant`                   |
| Refresh  | session ended (revoked, released), user deleted, or unknown token | `400`, `error_code: refresh_token_not_found`    |
| Refresh  | a token two rotations old, outside the reuse interval             | `400`, `error_code: refresh_token_already_used` |
| Refresh  | the Tamloot user is banned                                        | `400`, `error_code: user_banned`                |
| Refresh  | the session is past its `not_after` (seen locally only)           | `400`, `error_code: session_expired`            |
| Refresh  | another client's credentials                                      | `400`, `error: invalid_client`                  |
| Either   | client authentication missing or wrong                            | `400`, `error_code: invalid_credentials`        |

So a refresh answer counts as `invalid_grant` when it is `400` with
`error: invalid_grant`, or with `error_code` `refresh_token_not_found`,
`refresh_token_already_used`, `user_banned` or `session_expired`. Only those
codes, and only on the refresh grant: any other `error_code` stays a setup
error (§5.8). A banned member sees "Needs reconnect" and cannot reconnect
until Tamloot lifts the ban; that is still the member's state, not an
operator's.

The token helper returns the status and the native `error` and `error_code`
as they came, and each caller classifies them. In an ordinary run (an
import, `connect`) all four refresh codes are `invalid_grant`, so
`provider_unauthorized`. Giving a session up (§5.7) and the backlog check
(§5.5 step 3) count only `refresh_token_not_found` as done: GoTrue has no
session for that token. No other refresh error counts as done there: a bare
RFC `error: invalid_grant` (never observed on GoTrue's refresh) is kept and
retried like the three codes below. Ordinary runs still treat it as
`provider_unauthorized`. The other three may leave the session behind: a ban
only sets `banned_until`, so the same refresh token works again once it is
lifted; reuse and `not_after` do not prove the session row is gone. For
them Retainer keeps the tokens and the obligation, retries within the
bounded cleanup, and then gives the notice (§5.7). Add a code only
after it is observed on the token endpoint. The parent of the active refresh
token returns the active one even outside the reuse interval, so a run that
dies between a refresh and its write, or a disconnect hook that cannot write
what it refreshed, recovers on its next run (§11 check 1, observed).

### 5.5 `connect`

The store keeps one state per code, `exchange`, with one meaning per value,
and one sticky flag, `uncertain`:

| `exchange`  | Means                                                                                                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`     | No token call for `codeHash` is in flight, and the last one was answered as not processed (`429`, or failed before sending); an earlier one may still have been (`uncertain`) |
| `started`   | A token call for `codeHash` was sent, or may have been, and no answer was read yet                                                                                            |
| `exchanged` | Tokens came back and are in `pending`, not yet verified                                                                                                                       |
| `promoted`  | This code's session passed `verifySource` and became `current`                                                                                                                |
| `refused`   | The code can never succeed and no session can exist for it; `failure` holds why                                                                                               |
| `lost`      | The code can never succeed and a session may exist that nobody holds; `codeHash` is in `lost`                                                                                 |

`uncertain` starts `false` for a new code and only ever becomes `true`: an
answer that says "not processed" never clears an earlier attempt that may
have been. `failure` holds the code's terminal failure and is replayed on
any run with the same code. `current` is used for a code only after
`promoted`.

**One token call (an attempt).** Before sending, if the store says
`started` (the previous attempt ended without an answer, or the run died),
set `uncertain: true`. Then write `exchange: 'started'` and send. Write the
answer before any other call:

| Answer to one token call                                               | Write                                                                | Then                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------- |
| tokens                                                                 | `pending`, `exchanged`                                               | step 5                      |
| `429`, or a failure before any byte was sent (DNS, connection refused) | `ready`; `uncertain` unchanged                                       | `retry`                     |
| timeout, connection lost after sending, `5xx`                          | nothing: `started` stays                                             | `retry`                     |
| `invalid_grant`, `uncertain` false                                     | `refused`, `failure` = `provider_unauthorized`                       | fail with it                |
| `invalid_grant`, `uncertain` true                                      | `lost`, `failure` = `exchange_interrupted`, add `codeHash` to `lost` | fail `exchange_interrupted` |
| other OAuth `4xx` (not `429`), `uncertain` false                       | `refused`, `failure` = its §5.8 code                                 | fail with it                |
| other OAuth `4xx` (not `429`), `uncertain` true                        | `lost`, `failure` = its §5.8 code, add `codeHash` to `lost`          | fail with it                |

So a code that only ever got `429`s and then expired is `refused`, with no
notice. A code whose first attempt timed out and whose retry got `429` and
then `invalid_grant` is `lost`, because the first attempt may have created
a session.

**Steps.**

1. Read the client (`sdk.extensionOAuthClient`), `oauthCode`, `oauthVerifier`
   and `oauthTokens` if stored.
2. **Stage.** If the store is for an earlier code: a `pending` session moves
   to `release` (`rejected`); `started`, or `ready` with `uncertain`,
   becomes `lost` with that `codeHash` added to `lost`, the same test §5.7
   uses. Any other state names no unknown session: after `exchanged`,
   `promoted` or `refused` the code's session, if any, is in `release` or
   `current`, even when `uncertain` is still true. Write.
   No session is given up here: `connect` makes **no** `DELETE /v1/access`
   call before the new code's session is promoted (step 7), whether or not
   `current` is set. A stored `current` does not prove its session is still
   live, so releasing anything earlier could end the member's last live
   session and revoke the approval the new code depends on.
3. **New code** (nothing stored, or `codeHash` is not this code's hash):
   - If `release` holds four entries, check each with `GET /v1/me` (a read,
     which never revokes anything), refreshing once on `401` as §5.6 does
     and writing any new tokens. Drop the entries that still answer `401`
     or whose refresh answers `refresh_token_not_found`: Retainer has no
     access through them, which §5.7 already counts as done. The other
     refresh codes in §5.4 keep the entry, as §5.7 does. This is how entries
     that the cleanup hook gave up, but could not remove because it cannot
     write, leave the list. If four remain, fail with `release_backlog`
     without exchanging; the cleanup in §4.7 gives them up, and the member
     connects again later.
   - If `lost` holds four entries, fail with `lost_backlog` without
     exchanging. This is a chosen, bounded stop: four codes may each have
     left a session, Retainer cannot tell which, and it stops adding more.
     The way out is to disconnect and connect again, which starts a new
     connection with an empty store; the reason text says so and points to
     revoking in Tamloot. No acknowledgement or pruning protocol is added.
   - Write `{ codeHash, exchange: 'ready', uncertain: false, failure: null,
     pending: null }`, keeping `current`, `release` and `lost`. Make an
     attempt.
4. **Same code** (a retry, or the `connect` an upgrade or re-enable queues):

| Same code, store says      | Run                                                    |
| -------------------------- | ------------------------------------------------------ |
| `failure` set (any state)  | fail with `failure`; no token call                     |
| `ready` or `started`       | an attempt (above)                                     |
| `exchanged` with `pending` | step 5; no token call                                  |
| `promoted`                 | verify `current` as today; no token call, no promotion |
| anything else              | fail `provider_unauthorized`; no token call            |

5. **Verify.** `GET /v1/me` and `verifySource` with `pending`.
   - Success: in one write, `pending` becomes `current`, the previous
     `current`, if any, joins `release` as `replaced`, `pending` is cleared
     and `exchange` becomes `promoted`.
   - Refused (`source_account_changed`, or any other final failure): in one
     write, `pending` joins `release` as `rejected`, `pending` is cleared
     and `failure` takes the code. The session is then only in `release`,
     so it can never be promoted or counted twice. `current` is untouched:
     after a rejected reconnect the member's previous session stays where
     it was. The rejected session is not given up in this run; the cleanup
     in §4.7 does it. Then fail with the code.
   - `429`, `5xx` or a network error: `retry`. `pending` is kept.
6. The cursor and backfill, as today.
7. Give up every entry in `release`. A failure here never fails the
   connect.

Every `connect` result, whatever its status, carries `releaseIncomplete` with
`exchange:<hash>` for every hash in `lost`, and `release:<id>` for every entry
whose `since` is 24 hours ago or more that this run tried and failed to give up:
in step 7, or kept by step 3's check because it still has access (§4.7). An
entry the run never asked Tamloot about is not reported: a `connect` that ends
before step 7 may hold entries the cleanup hook already gave up but could not
remove, and the cleanup a failed `connect` queues reports any it leaves. That is
at most eight IDs, the field's limit. The server records each once.

**Bounds.** Step 3 checks both lists before the exchange. One run adds at
most one entry to `release` (step 5) and at most one to `lost` (an
attempt), and step 2 moves at most one stale `pending` and one stale code,
so neither list exceeds four.

**Order.** Tamloot revokes the member's approval when Retainer gives up its
last session. So `connect` gives up sessions only in step 7, after the new
session is promoted and holds the approval. Before that it only reads (step
3's check). Sessions from a failed `connect`, including a same-code replay,
are given up by the cleanup in §4.7.

**Crash safety.** Every write happens before the call or the result that
depends on it. `started` is written before each send, so a run that dies
mid-call leaves `started` and the next attempt sets `uncertain`. A run that
dies after writing `lost` but before its result is recorded is retried, or
followed by a cleanup run or a later `connect`; each reads `lost` and
reports the same IDs, and the server records them once. Nothing is marked
"reported" in the store.

**The window Retainer cannot close.** Between Tamloot answering an exchange
and the run writing `pending`, only Tamloot knows the session. If the run
dies there, a retry, a cleanup run (§5.7) or the next `connect` (step 2)
finds `started` and the member is told (§6.2). Retainer cannot release that
session, and if no later run of the connection ever happens it cannot even
tell. Only the member's revoke in Tamloot ends it, and Tamloot's Connected
apps lists Retainer while it lasts.

### 5.6 Access in every other function

`TamlootProvider` takes a credential source in place of a key string.

- Key: the bearer is the key. Nothing changes.
- OAuth: read `oauthTokens`. If `current.expiresAt` is less than 5 minutes
  away, refresh first and write the store at once. Requests go to `apiOrigin`
  when the client names one.
- On a `401` from the API with OAuth: refresh once, write, and repeat the
  request. A second `401`, or a refresh that fails with `invalid_grant`, is
  `provider_unauthorized`.
- Every run of the connection (`poll`, `scan`, `sync-session`) drains
  `release` before it imports, so an active connection keeps retrying until
  each entry is gone. A failure here does not fail the run. The result
  carries `release:<id>` for every entry still in `release` after the drain
  whose `since` is 24 hours ago or more. Reaching 24 hours warns the member;
  it does not stop the retries.

No module-level caches: a warm Lambda environment serves other installations
next (extensions-lambda.md §3.2).

### 5.7 Giving up a session, and `disconnect`

To give up one session: `DELETE /v1/access` with its access token. `204` is
done. On `401`, refresh that session once and repeat; a second `401` or
a refresh answering `refresh_token_not_found` (§5.4) means Retainer has no
access through that session now, which is also done: Retainer drops its tokens and can do nothing more with it. A
`401` does not mean Tamloot deleted the session (Tamloot §10, "Known limit:
re-approval"; see §13). `429`, a `5xx` or a network error means try again
later. A `403`, a refresh answering `refresh_token_already_used`,
`user_banned` or `session_expired` (§5.4: the session may outlive them), or a
refresh refused as a setup error (`oauth_client_rejected`,
§5.8), is never done: Retainer still holds the tokens and the obligation to
give the session up. The entry stays and is retried like a `5xx`: on an
active connection by every run, with `release:<id>` after 24 hours; in a
cleanup job until its deadline, which then records `cleanup:<job id>` as
today. The run names the setup error in the result's existing `code` field
(`provider_forbidden` or `oauth_client_rejected`; the three refresh codes
name `provider_unauthorized`), without changing its
status: a cleanup job returns `retry` with it, and an ordinary run that
otherwise succeeds returns `succeeded` with it. The queue already stores a
code on any status, and a `succeeded` code does not change the connection's
health. A run that fails for its own reason keeps its own code. No new result
field.

The `disconnect` function reads `oauthTokens`. `409 connection_required`
means a key connection, or nothing stored, so no exchange ever started: succeed.
Otherwise it gives up `pending`, every entry in `release` and, unless its input
is `{ keep: 'current' }` (§4.7), `current`. It writes nothing. If any attempt
must be retried it returns `retry`; the platform retries inside the 24-hour
cleanup window. Its result carries `releaseIncomplete` with every hash in `lost`
and, when the store says `started`, or `ready` with `uncertain`, that `codeHash`
too: an attempt may have been processed and was never resolved, so a session may
exist, and `release:<id>` for every entry it could not give up whose `since` is
24 hours ago or more. The hook writes nothing; the server's dedupe (§4.7) keeps
a hook and a later `connect` reporting the same ID from showing it twice. It
fails with `release_incomplete` only when the store does not parse. A failure,
or the 24 hours running out, is its own incident and the member is told (§4.7,
§6.2).

Add `DELETE /v1/access` to the provider's path allowlist. It stays the only
request that is not a GET.

### 5.8 Results

| Where          | Response                   | Result                            | Connection becomes                   |
| -------------- | -------------------------- | --------------------------------- | ------------------------------------ |
| Token endpoint | `invalid_grant` (§5.4)     | `failed`, `provider_unauthorized` | `needs_reconnect`, or `setup_failed` |
| Token endpoint | `invalid_client`, or 401   | `failed`, `oauth_client_rejected` | `degraded`: an operator setup error  |
| Token endpoint | any other non-429 `4xx`    | `failed`, `oauth_client_rejected` | `degraded`: an operator setup error  |
| Token endpoint | 429, 5xx, timeout, network | `retry`                           | unchanged                            |
| API            | 401 twice (§5.6)           | `failed`, `provider_unauthorized` | `needs_reconnect`                    |
| API, OAuth     | 403                        | `failed`, `provider_forbidden`    | `degraded`: a bug or a setup error   |
| API, key       | 401 or 403                 | `failed`, `provider_unauthorized` | `needs_reconnect`, as today          |
| API            | 429, 5xx                   | `retry` with `Retry-After`        | unchanged, as today                  |
| `connect`      | §5.5 step 3, full release  | `failed`, `release_backlog`       | `setup_failed`                       |
| `connect`      | §5.5 step 3, full `lost`   | `failed`, `lost_backlog`          | `setup_failed`                       |
| `connect`      | §5.5 step 4, spent code    | `failed`, `exchange_interrupted`  | `setup_failed`, and the notice       |
| `connect`      | §5.5 step 2, earlier crash | as the run ends, IDs reported     | as the run ends, and the notice      |
| `disconnect`   | a store that doesn't parse | `failed`, `release_incomplete`    | unchanged (§4.7); the notice         |

`invalid_grant` here includes the refresh `error_code`s in §5.4; giving a
session up classifies them its own way (§5.7). A `429` from the token
endpoint, whatever its body or code, is always `retry`. Any
other token-endpoint `4xx` except `429`, with or without an OAuth error
code (`invalid_request`, `unauthorized_client`, `unsupported_grant_type`,
`invalid_scope`, GoTrue's `invalid_credentials`, or one Retainer doesn't
know), is `oauth_client_rejected`:
Retainer sent what the client registration should accept, so it is a setup
error, not the member's. So every terminal token answer has one code to store
in `failure` and replay (§5.5).

`provider_unauthorized` already deletes the connection's schedules and leaves
its queued jobs to be cancelled at claim, so a revoked connection fails once
and then stops (PRD requirement 4). A `403` with OAuth must not ask the
member to reconnect: reconnecting would not fix it.

**This table rests on Tamloot answering `401` for a JWT it issued and no
longer accepts (expired, released or revoked).** A bearer that is not a JWT
answers `403` and stays `provider_forbidden`, as Tamloot's §10 specifies.
An API Gateway authorizer that denies a request makes the gateway
answer `403 Forbidden`, which would send a revoked or expired token down the
`403` row: `degraded`, never "Needs reconnect". Tamloot owns the fix, and its
revised spec (PR #2410 at `d283f1fd6`, §5.1–§5.2 and §10) makes it: a rejected
approval token passes the authorizer with a context that carries no
identity, and the application answers `401 invalid_token`; that context can
never become a principal. `401` codes are `invalid_token`, `access_revoked`
or none, all handled by the `401` rows. Tamloot answers `500` for its own
misconfiguration, which the `5xx` row retries and never treats as a revoke.
Retainer does not guess around it: every OAuth `403`, whatever its `code`,
is `provider_forbidden`. The staging check in §11 (check 7) through the real
gateway is a launch blocker.

## 6. Web (`packages/web`)

### 6.1 The round trip

- **Start.** `MemberConnectionPanel` calls `authorizeExtensionConnection`,
  saves `{ workspaceId, installationId, returnPath, startedAt }` in
  `sessionStorage` under `retainer:connect:<state>`, and navigates to
  `authorizationUrl`. `loginHint` is the signed-in person's email from the
  account session; in key mode it is left out.
- **Return.** A new page at `/app/connect/callback`, handled before the
  workspace router like `/app/oauth/consent` (`main.tsx`). It reads `state`
  and `code` or `error`, removes them from the address bar with
  `history.replaceState`, and reads the workspace and installation IDs from
  the state (§4.4). A state that does not parse goes straight to the generic
  message below. Otherwise it opens that workspace, calls
  `completeExtensionAuthorization`, and replaces the location with that
  installation's Connections tab, plus `connect=declined` or
  `connect=failed` when there is something to say. It needs nothing the
  starting tab saved. A saved entry for this state, if this tab has one, is
  deleted; it is used only for the "never completed" notice below.
- **A different tab.** Signing up for Tamloot may continue in another tab or
  window, for example from an email link, depending on how Tamloot's sign-up
  is configured. Retainer does not depend on that setting: the callback
  works in any tab of a browser signed in to Retainer as the member who
  started.
- **Support boundary: a browser not signed in to Retainer** (an email link
  opened on a phone). The page says "Sign in to Retainer, then open the
  extension's Connections tab and connect again." and links to `/app/`. It
  never posts the code. The code is never exchanged, so no Tamloot session
  is created; the approval in Tamloot stays, and the next attempt skips its
  screen.
- **Signed in as someone else, or not a member of that workspace.** The
  same page as an expired request: "This page can't finish connecting. Open
  the extension's Connections tab and try again." The other person's
  connection is never touched.

### 6.2 The Connections tab

Not connected, when `connectionMethods` includes `oauth`:

- The connection's non-secret settings inline (for Tamloot, "Days of
  history", default 31).
- A primary button **Connect with Tamloot** (`Connect with <name>`).
- When `key` is also offered: a text button "Use an API key instead", which
  opens today's form.

Without `oauth` the tab is exactly as today.

One notice after returning, from the `connect` search parameter or from a
saved entry that never completed:

| Case                                    | Notice                                                                  |
| --------------------------------------- | ----------------------------------------------------------------------- |
| `connect=declined`                      | "Tamloot isn't connected: the request was declined. You can try again." |
| `connect=failed`                        | "Tamloot isn't connected: connecting took too long. Try again."         |
| A saved entry, no connection, no result | "Tamloot isn't connected. You can try again." Then delete the entry.    |

Connected with OAuth:

| Connection                                 | The card shows                                              |
| ------------------------------------------ | ----------------------------------------------------------- |
| `connecting`                               | "Connecting…", as today                                     |
| `active`, first scan not finished          | "Importing…" and today's scan line                          |
| `active`, scan finished, no imported items | The manifest's `gettingStarted` text and link               |
| `active`, with imported items              | Today's lines                                               |
| `needs_reconnect`                          | "Needs reconnect", the reason, and **Connect with Tamloot** |
| `setup_failed`                             | The reason and **Connect with Tamloot**                     |

For `needs_reconnect` and `setup_failed`, the card adds: "If you don't
connect again, disconnect: imports stay stopped and Retainer gives up its
access in Tamloot, retrying for up to a day. Revoking Retainer in Tamloot
always ends it." Until the member does one or the other, Retainer may still
hold the previous session.

Reconnecting an OAuth connection is the same button, with the connection's
ID and generation. It shows the same inline settings, filled with the current
values. "Disconnect account" and "View your runs" stay. The note under the
card becomes: "Disconnecting stops imports now and keeps imported records in
the workspace. Retainer then gives up this workspace's access in Tamloot,
retrying for up to a day."

When `releaseNotice` is set, the tab shows it above the card, or above the
connect button when the member has no connection, until they dismiss it:

> Retainer couldn't confirm it ended its access in Tamloot. To be sure,
> revoke Retainer in Tamloot: Settings → Connected apps. That disconnects
> every Retainer workspace that uses this Tamloot account.

with a link **Open Connected apps** to
`https://app.tamloot.cc/dashboard/settings?tab=apps` and a **Dismiss**
button. The words are Tamloot's §10, so both products say the same thing.
The link is part of the manifest's OAuth metadata (§4.2, `revokeUrl`), so
Part A names no provider.

The notice lives on the Connections tab, so it reaches a member only while
they can open it. Uninstalling the extension, deleting the workspace or
removing the member takes that away, and Retainer adds no notice outside the
workspace. What the member has instead:

- Tamloot's Connected apps lists Retainer for as long as it has any access,
  so that list is always the place to check.
- The uninstall confirmation (`extensions/detail.tsx`), for an installation
  whose `connectionMethods` include `oauth`, adds: "Retainer will try for up
  to a day to give up each member's access in Tamloot. Members can check
  Tamloot's Connected apps."

This is a stated limit (§13), not a promise.

Reasons, for an OAuth connection (extend `connectionError`, which takes the
credential and the state):

| State and code                             | Text                                                                                                                                                                                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `needs_reconnect`, `provider_unauthorized` | "Retainer's access to this Tamloot account ended. Connect again to resume imports."                                                                                                                                                                     |
| `setup_failed`, `provider_unauthorized`    | "Tamloot didn't finish connecting. Try again."                                                                                                                                                                                                          |
| `source_account_changed`                   | "You approved a different Tamloot account. Connect again with the first one, or disconnect to switch."                                                                                                                                                  |
| `setup_failed`, `release_backlog`          | "Tamloot couldn't be reached to end an earlier connection. Try again in a few minutes."                                                                                                                                                                 |
| `setup_failed`, `exchange_interrupted`     | "Tamloot didn't finish connecting. Try again."                                                                                                                                                                                                          |
| `setup_failed`, `lost_backlog`             | "Connecting to Tamloot was interrupted too many times. Disconnect, then connect again. To end any access left behind, revoke Retainer in Tamloot: Settings → Connected apps. That disconnects every Retainer workspace that uses this Tamloot account." |
| Anything else                              | Today's texts                                                                                                                                                                                                                                           |

The admin table gains a "Reason" column with the same text, so admins see why
a connection needs reconnecting (PRD requirement 4). For a connection with
`releaseIncompleteAt`, disconnected or not, the column says "Tamloot access
may remain. The member can revoke Retainer in Tamloot." Admins see it until
the connection row is deleted with the installation or workspace.

## 7. Measuring success

| PRD measure                                            | How                                                                                    |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Most new connections use Connect with Tamloot          | New `extension_connections` rows by `credential`                                       |
| Under a minute from the click to the first import      | `connected_at − authorization_started_at`; the backfill is published before activation |
| Few reconnects for reasons other than a revoke         | OAuth connections that reached `needs_reconnect`, against Tamloot's count of revokes   |
| Accounts created while connecting, and a first meeting | Tamloot's analytics (its spec §9). Retainer cannot tell a new account from an old one. |

A new operator command prints the first three for the last `n` days, per
registration: `retainer extension connections [--days <n>]`, beside
`model usage` in `operator/commands.ts`. It also prints how many connections
got `release_incomplete_at`, and how many `connect` jobs failed with
`release_backlog`, `lost_backlog` or `exchange_interrupted`, so a leak is
counted, not silent. It reads counts and timings only. Reconnects and those
failures are counted from failed jobs, which are kept 30 days, so `n` is at
most 30 (and 30 by default).

## 8. Security

- `state` is `v1.<workspaceId>.<installationId>.<nonce>` with a 256-bit
  random nonce (§4.4). The whole state is stored only as a hash, single-use,
  good for 15 minutes and bound to the member, workspace and installation. A completion
  from another member's session is refused, so a code cannot be planted in
  someone else's connection.
- The workspace and installation IDs in the state only route the callback.
  The server trusts them for nothing: it matches the hash of the whole state
  after the ordinary membership and owner checks (§4.5). Changing an ID makes
  the hash miss. A forged state reveals nothing a caller could not learn by
  sending that workspace ID in the header today, and the route keeps the
  session's CSRF check.
- The verifier never reaches the browser. The code passes through the
  browser once and is useless without the verifier and the client secret.
- The client secret lives in process configuration. It is not written to
  Postgres, logs, job inputs, KV or diagnostics, and one run-only route
  returns it.
- Tokens are broker secrets under the connection's encryption identity. They
  never appear in reads, KV, job inputs or diagnostics.
- The web app navigates only to the address the server built from operator
  configuration, and returns only to a path under `/app/`.
- The bundle can call six GETs and `DELETE /v1/access`. Tamloot refuses
  anything else for Retainer's client whatever Retainer sends (PRD
  requirement 7).

## 9. Tests

Real Postgres, a fresh database per file, no mocked database.

- **Manifest (unit):** every rule in §4.2, including `http:`, `javascript:`
  and `data:` refused for `revokeUrl` and `gettingStarted.url`; a manifest
  without `oauth` keeps its digest.
- **Authorize and complete (API):** the happy path to `connecting`; each
  refusal in §4.4 and §4.5; another member's state; an expired request; a
  denied request leaves nothing connected; `keyFallback: false` refuses a key
  connect; an agent key cannot start.
- **Concurrency:** two completions of one state at once (one connection, one
  `409`); two starts by one member (the earlier state stops working);
  completion racing the member's removal from the workspace.
- **Broker (database):** a disconnect job reads a retained secret and cannot
  write it; a retained secret is unreadable by any other job; it is gone when
  the cleanup job finishes and after 24 hours; a hook with no secrets retires
  everything at once, as before.
- **Runtime route:** `oauth-client` refuses a non-run caller, a `configure`
  run and a function that does not declare the token secret.
- **Token answers (unit):** the fixtures use the bodies in §5.4, not RFC
  guesses. A refresh answering any of the four refresh `error_code`s in §5.4
  is `provider_unauthorized` in an ordinary run; in a release and the §5.5
  backlog check only `refresh_token_not_found` is done, and
  `refresh_token_already_used`, `user_banned`, `session_expired` and a bare
  `error: invalid_grant` keep the entry; a `429` with any body is `retry`; the same codes on an exchange, `invalid_credentials`,
  `error: invalid_client` and an unknown `error_code` are
  `oauth_client_rejected`. A `403` or a client refusal during a release keeps
  the entry and names the code (§5.7).
- **Bundle, against HTTP fixtures (`packages/runner`, `test/api/tamloot.test.ts`):**
  exchange then import; a retried `connect` does not exchange twice; refresh
  when close to expiry; `401`, refresh, retry; `invalid_grant` gives
  `needs_reconnect` and no further runs; `5xx` and `429` at the token
  endpoint retry and never mark the connection; a write conflict uses the
  stored tokens; a token `400` with `invalid_request`, `invalid_scope`, an
  unknown code or none is `oauth_client_rejected`, stored in `failure` and
  replayed by a same-code run without a token call; OAuth `403` with any
  code, or none, is `provider_forbidden`
  and never `needs_reconnect`; a key connection behaves exactly as before;
  `poll`, `scan` and `sync-session` of an OAuth connection, which receive
  `oauthTokens` and no `oauthCode`, use the tokens and never `apiKey`;
  two handler runs in one process share nothing.
- **Session lifecycle (bundle fixtures, one test per failure):**
  - The exchanged session is stored as `pending` before `/v1/me` is called;
    nothing is imported with it before `verifySource` passes.
  - Reconnect with the same account: the new session becomes `current` and
    the old one is released only after that write.
  - Reconnect with another account: `verifySource` refuses, `current` is
    still the old session, the new one is in `release` as `rejected`,
    `pending` is empty, no `DELETE /v1/access` is made in the run, and it
    fails with `source_account_changed`. The queued `{ keep: 'current' }`
    hook then releases the rejected session without touching `current`;
    with `DELETE /v1/access` answering `503` it retries.
  - Four live entries in `release`: step 3 reads each, keeps them, and fails
    with `release_backlog` with no token call and no `DELETE /v1/access`.
  - Four entries the cleanup hook already gave up: step 3's reads get `401`
    and a failed refresh, drops them, and the new code is exchanged.
  - **No release call before promotion.** A first connect leaves `P1` in
    `pending` and fails at `/v1/me` with `5xx`; the member connects again
    at once with `C2`. No `DELETE /v1/access` is made before `C2` is
    promoted; `P1` is given up in step 7. The same with a stored `current`
    whose session is already gone in the fixture. The fixture's approval is
    never revoked before `C2` is promoted.
  - No path removes an entry from `release` except a `204` or a session that
    is already gone. A property test over random sequences of reconnects,
    rejections and release outcomes: the store never holds more than six
    sessions, and every session ever stored is either released or still
    stored.
  - Every row of the §5.5 attempt and same-code tables, one test each,
    checking the write, the token calls made and the result.
  - **Only `429`s, then expired:** `429`, `429` with `Retry-After` past the
    code's lifetime, then `invalid_grant`. The store says `refused` with
    `uncertain` false, nothing is reported, and no notice is shown.
  - **Timeout, then `429`, then `invalid_grant`:** the second attempt sets
    `uncertain` before sending; the `429` writes `ready` and keeps
    `uncertain`; the final answer gives `lost`, reports `exchange:<hash>`
    and shows the notice.
  - Timeout, then `invalid_client`: `lost`, reported, with
    `oauth_client_rejected`.
  - A failure before any byte was sent, then `invalid_grant`: `refused`,
    nothing reported.
  - The run dies after the token endpoint answered and before `pending` is
    written: the retry sees `started`, sets `uncertain`, exchanges again,
    gets `invalid_grant`, writes `lost` and fails with
    `exchange_interrupted`, reporting `exchange:<hash>`.
  - The first exchange answered `invalid_grant` or `invalid_client` with
    `uncertain` false: the store says `refused` with `failure` set, nothing
    is reported, and an
    upgrade's later `connect` fails with the same code and makes no token
    call. The same for a new connection (no `current`) and a reconnect
    (`current` is the old session, which is not reactivated).
  - The same crash, then the member connects again with a new code before
    any retry: step 2 moves it to `lost` before the new exchange, and the
    `connect` that succeeds reports it, so the connection is `active` with
    the notice shown.
  - **Crash between the store write and the result:** the run writes `lost`
    and dies before its result is recorded. The retry, the cleanup run and
    the next `connect` each report the same ID. The server sets
    `release_incomplete_at` once.
  - `disconnect` releases `current`, `pending` and `release`, tolerates a
    session that is gone, and reports every `lost` hash and a `started` or
    uncertain `ready` one; it fails with `release_incomplete` only for a
    store that does not parse.
  - Step 2 after an `exchanged` code refused by `verifySource` with
    `uncertain` true adds nothing to `lost`. Repeating step 2 for the same
    earlier code, after a `release_backlog` failure, adds no duplicate.
  - `lost` at four: a new code fails with `lost_backlog` without a token
    call, and the card shows its reason text. After a disconnect, a new
    connection starts with an empty store and connects.
  - `poll`, `scan` and `sync-session` drain `release` before importing, and
    still import when the drain fails.
  - An upgrade's `connect` with the same code and `promoted` makes no token
    call, promotes nothing and leaves `release` as it was apart from the
    drain. With the same code after a `verifySource` refusal, a token
    refusal or `exchange_interrupted`, it replays `failure` and never uses
    `current`, so a reconnect's old account is never reactivated by a
    failed new authorization.
  - Entries the `{ keep: 'current' }` hook already released are removed by
    the next `connect` or `poll` without error.
  - **An entry that outlives 24 hours on an active connection:** a
    successful reconnect moves the old session to `release` and
    `DELETE /v1/access` answers `503` on every try. Runs before 24 hours
    report nothing for it. The first `poll` after reports `release:<id>`
    and the notice shows; later runs report the same ID, which the server
    records once. The runs keep trying, and when Tamloot answers `204` the
    entry is removed and nothing new is reported. Refreshing that session
    leaves its `id` and `since` unchanged.
  - A result from a store with four hashes in `lost` and four aged entries
    in `release` carries eight IDs and is accepted.
  - **`connect` reports only what it tried:** the `{ keep: 'current' }` hook
    gives up `P1` (`204`) but cannot remove it from the store. More than 24
    hours later a reconnect returns `retry` at step 5 (`503`), and another
    fails with `source_account_changed`, both before step 7. Neither result
    carries `release:<P1 id>` and no notice appears. When a later run's
    step 7 tries `P1`, it gets `401` then `refresh_token_not_found`, counts it as done
    and removes it.
- **Cleanup paths (database and API):**
  - A failed `connect` queues the `{ keep: 'current' }` hook in the same
    transaction. It is claimed while the connection is `setup_failed` and
    its `expires_at` has not passed, and not after; it reads the token
    secret and cannot write it; `admitRun`, the installation read and
    `oauth-client` admit it; CRM, KV and children refuse it; a completed
    reconnect cancels it; a disconnect cancels it and queues the full hook.
    The same for `needs_reconnect`.
  - **The lifecycle table (§4.7), one test per row**, each checking the
    job's final status and code, whether `cleanup:<job id>` is recorded,
    and whether a release change answers `409 cleanup_pending`.
  - **Deadline while unclaimable:** a partial job is deferred by an open
    request until past its `expires_at`, then the request is declined. The
    sweep fails it with `cleanup_deadline_expired`, records
    `cleanup:<job id>` and the notice shows; the connection's `state`,
    `health` and `last_error` are unchanged and no secret is retired. The
    same with the installation disabled for more than 24 hours.
  - **Disable, then re-enable:** the job is carried with its `expires_at`
    and not claimed while disabled. The install completion that moves the
    connection to `connecting` cancels it (`superseded`) in the same
    transaction, and a release change is accepted right after.
  - **`cleanupPending` is bounded:** with a partial job still `queued` past
    its `expires_at` and the sweep not yet run, a release change is
    accepted.
  - **A running hook crossing its deadline:** a partial job's attempt is
    `running` with an unexpired lease and a `DELETE /v1/access` held open
    in the fixture when `expires_at` passes. A release change and an
    auto-upgrade answer `409 cleanup_pending` until the attempt ends, or
    its lease expires and the sweep fails the job; only then is the
    change accepted, and no upgrade `connect` runs while the `DELETE` is
    in flight. Run the release change concurrently with the attempt's
    completion and with the sweep: in no order does the upgrade's
    `connect` promote a session the old hook then deletes.
  - **A release change between the deadline and the sweep:** a partial job
    is `queued` past its `expires_at` and the sweep has not run. An admin's
    release change is accepted; the job ends `failed` with
    `cleanup_deadline_expired`, not `cancelled`, `cleanup:<job id>` is
    recorded and the notice shows. Run the release change concurrently
    with the sweep: the job is failed once and the incident recorded once.
  - **A disable while the hook's `DELETE` is in flight**, with the fixture
    holding a `DELETE /v1/access` for the `pending` session open across a
    disable and re-enable, in each order:
    - It completes `204` before the superseding `connect` verifies
      `pending`: the `connect` fails with `provider_unauthorized`, the
      connection is `setup_failed`, nothing is imported, and a later
      reconnect connects.
    - It completes `204` after that `connect` promoted the session: the
      imports made before it all came from the verified account; the next
      `poll` gets `401` and a failed refresh, and the connection is
      `needs_reconnect`.
    - It ended the last session, so the fixture revokes the approval: a
      code exchanged in the meantime fails at its first check.
  - **A crashed attempt before the deadline:** the worker running the hook
    dies, leaving the job `running` with an expired lease, before
    `expires_at`, while an open request keeps it from being reclaimed. A
    release change and an auto-upgrade answer `409 cleanup_pending`; the
    job is not cancelled, and is reclaimed once the request ends.
  - **One blocking rule:** a table-driven test of
    `retainer_partial_release_blocking` and `isPartialReleaseBlocking` over
    `queued`/`running`, live/expired lease and before/after `expires_at`
    gives the same answers, and `cleanupPending` and
    `retainer_extension_upgrades_due` agree with them on every case.
  - **Deadlines are never extended:** carrying the job across a disable, a
    deferral by an open request, and a manual retry through
    `POST …/runs/:run/retry` all leave `expires_at` unchanged.
  - **One predicate:** a test fails if a query under
    `extension-runtime/` or `extensions/` filters on
    `trigger_kind = 'disconnect'` without
    `retainer_partial_release_job` or `isPartialReleaseJob`.
  - The `{ keep: 'current' }` hook succeeding leaves the connection's
    `state`, `health`, `last_error` (still `source_account_changed`) and
    generation unchanged, retires no secret and queues nothing. Failing for
    good, or reaching 24 hours, changes the same nothing except
    `release_incomplete_at`, and queues no further cleanup.
  - The full hook on a disconnected connection retires the retained
    secrets when it finishes; the `{ keep: 'current' }` hook never does.
  - **Uninstall with a keep-current job queued** (also deferred by an open
    handshake, or retrying while Tamloot is down): the job is cancelled,
    and the installation becomes `uninstalled` as soon as the full hooks
    succeed, not at the 24-hour deadline. The same for workspace deletion.
  - A release change and an auto-upgrade answer `409 cleanup_pending` while
    `retainer_partial_release_blocking` holds for a keep-current job, and
    go through once it does not (§4.7).
  - Member disconnect, admin disconnect, member removal, uninstall and
    workspace deletion each queue the hook and let it read the token secret
    within 24 hours. For uninstall and deletion, the installation stays
    `uninstalling` until the hook succeeds, the secrets are deleted after
    it, and `retainer_retire_extension_secrets` does not end the hook's read
    early.
  - A hook that fails for good, runs out of retries or reaches 24 hours
    records its own incident; one that succeeds records nothing of its own.
    A result with new IDs in `releaseIncomplete`, succeeded or failed, sets
    `release_incomplete_at` in the same transaction; a result whose IDs are
    all recorded already changes nothing. Two results with the same new ID
    recorded at the same moment set it once.
  - `releaseNotice` shows only the caller's own connection, dismissing is
    the owner's alone, and it stays until dismissed.
  - A malformed `at` (`"invalid"`, too long, no offset) answers
    `409 notice_changed`.
  - **Sub-millisecond round trip:** an incident stamped with a non-zero
    microsecond part is read, sent back as `at` unchanged, and dismisses.
    An `at` truncated to milliseconds gets `409 notice_changed`.
  - **A new incident between reading and dismissing:** the member reads
    incident A, incident B is recorded, and the dismiss with A's `at` gets
    `409 notice_changed` and B stays visible. A forged future `at`, or an
    old one, also gets `409` and hides nothing.
  - **Dismiss racing a result:** a dismissal and a result recording a new
    incident run at the same moment. In either commit order the new
    incident's `release_incomplete_at` is later than the dismissal and the
    notice shows.
  - **Reconnect versus a running cleanup:** with a `{ keep: 'current' }` hook
    running, starting a reconnect answers `409 cleanup_running` and the hook
    finishes. With it queued, the start leaves it queued, it is not claimed
    while the request is open, and no `DELETE /v1/access` is made before the new
    session is promoted. Run the start and a claim concurrently: no order lets
    an admitted attempt release a session after the start has committed.
  - **Handshake abandoned:** the member declines, closes Tamloot, or the
    request expires. The deferred hook is claimed and runs, and its
    deadline is still 24 hours from when it was queued.
  - **Deadline during the handshake:** the request stays open past the
    hook's deadline. The hook ends at its deadline and records its
    incident, and the notice shows.
  - **Handshake completed:** the completion's transaction cancels the
    deferred hook (`superseded`), and the reconnect's step 7 gives the
    sessions up. Run a completion and the sweep concurrently: the job ends
    once, cancelled or failed, never both. **The same incident
    after a dismissal** stays hidden. **A later, different incident** shows
    the notice again.
- **Completion and the state (API):** completion with the workspace named in
  the state works with nothing else from the starting tab. Each gives the
  same `409 authorization_expired` body: a state whose workspace or
  installation ID was changed, a state with the nonce changed, a state that
  does not parse, another member's state, an expired state, a replayed
  (consumed) state, and a state whose owner has left the workspace. A caller
  who is not a member gets the same refusal for a real and a made-up
  workspace ID. A request without the CSRF header is refused. Two
  completions of one state from two tabs at once: one connection, one
  `409`. A decline and a code completion of one state at once: either the
  connection starts and the decline gets `409`, or the decline returns
  `{ cancelled: true }` and the code gets `409`; never both successes. A
  completion arriving as the request expires is consumed only if the
  request was still unexpired under the lock; otherwise it gets `409` and a
  deferred cleanup may be claimed. **Lock wait across the expiry:** a
  completion and a decline each start before `expires_at` but wait for the
  queue lock until after it; both get `409 authorization_expired`.
- **Web (unit and Playwright):** the button and inline days; the round trip
  through a stub authorize page to "Connecting…"; declined; the
  getting-started text; "Needs reconnect" with its reason for the member and
  in the admin table; no OAuth client shows today's tab. Also:
  - The stub authorize page returns to the callback in a new page of the
    same browser context, with empty `sessionStorage`: it completes and
    lands on the Connections tab.
  - The callback in a new browser context with no Retainer session: the
    sign-in message, and no completion request is sent.
  - The callback signed in as another member: the generic message, and the
    first member's connection is unchanged.
  - A tampered or malformed state in the address: the generic message.
  - `releaseNotice` shows its text and the `revokeUrl` link, and dismisses.

## 10. Delivery

Two PRs.

1. **Platform.** §4 and §6 with their tests, using a fixture registration.
   Nothing changes for any installed extension, and no manifest uses `oauth`
   yet.
2. **Tamloot.** §5 and §7, the new release metadata, and the documents below.

Then the rollout, with Tamloot's PRs live on the same environment:

1. Tamloot registers the client with the redirect address from §4.1 and
   hands over the client ID and secret through the secret store (its §11).
2. `retainer-cloud` sets `RETAINER_EXTENSION_OAUTH_CLIENTS` on the
   `extensions` function and publishes the new Tamloot release. The release
   adds a `disconnect` function: confirm the hosted executable map and the
   cloud allowlist cover it before the catalog changes.
3. Run Tamloot's acceptance list (its §14) on staging, then on production.

Documents to update in the PR that changes the behavior:
`docs/extensions-execution.md` (the new setting), `docs/specs/extensions.md`
and `extensions-tamloot.md` (OAuth beside the key, the disconnect hook),
`docs/self-hosting.md` (self-hosted servers connect with a key) and
ARCHITECTURE.md where it lists connection secrets.

## 11. Check these first

Each is believed true or is Tamloot's to fix, and each is cheap to check on
staging. The observations below come from the spike; the complete product
acceptance run is still required. Rows 7 to 10 go through Tamloot's real
API Gateway with Retainer's staging client, not a fixture.

1. **Refresh recovery.** Observed 2026-11-15 on local and hosted staging
   (§5.4). Supabase accepts a refresh with the parent of the
   active refresh token, outside the reuse interval, and returns the active
   session (its documented exception). Test: refresh, drop the response,
   refresh again with the old token. If not: a run that dies between a
   refresh and its write costs the member a reconnect; then serialize
   refreshes behind the server.
2. **Client authentication.** The token endpoint accepts HTTP Basic. If not:
   send the client ID and secret in the form body.
3. **Scope.** A refresh token is issued for the scope Retainer sends, or for
   none. If not: settle `scope` with Tamloot (its §13 item 6).
4. **Code lifetime.** Measured 2026-11-15: the authorization lasts 600
   seconds from `/oauth/authorize`, and that budget covers Tamloot sign-in or
   sign-up, the approval and the exchange. The hosted executor runs every
   minute and drains until 15 seconds idle, so a `connect` on an idle queue
   waits about 60 to 75 seconds plus a cold start. That is an estimate from
   the configuration, not a bound: queue load, a deploy holding the pass
   lock, or `Retry-After` can make it longer. A member who spends more than about eight
   minutes signing up gets `invalid_grant` on a certain first attempt:
   `refused`, `setup_failed`, no notice and no stranded session; they connect
   again. Measure the pickup on staging. If it is often too slow: start the
   executor when a `connect` job is queued (extensions-lambda.md §3.3,
   "optional, later").
5. **Speed.** The hosted executor picks up a `connect` job fast enough for
   "under a minute". If not: the same fix as 4.
6. **Routes.** `/v1/extensions/*` and `/app/*` reach the right functions
   without new routes. If not: add them in `retainer-cloud` first.
7. **`401` through the gateway.** An expired access token, a token whose
   session was released and a token after a revoke each answer `401`, never
   `403`. A launch blocker: Tamloot fixes its gateway (§5.8), and Retainer
   does not reinterpret `403`.
8. **Token endpoint errors.** Observed 2026-11-15 and recorded in §5.4,
   which §5.8 now reads. Re-run on staging with Retainer's client before
   launch.
9. **Concurrent last disconnects.** Two workspaces of one member disconnect
   at the same moment: Tamloot revokes the approval once and stops listing
   Retainer. If not: Tamloot serializes its release per member and client;
   nothing changes in Retainer.
10. **Release racing an unexchanged code.** One workspace releases the
    member's last session while another holds an approved code it has not
    exchanged, one after the other and at the same moment. Tamloot (PR
    #2410 at `d283f1fd6`, its §4.2 and §13 item 7) treats a session as live
    only while the member's approval is not revoked, so a session under a
    revoked approval reads nothing. Supabase's exchange does not check the
    approval, so the exchange itself returns tokens. Expected:
    - One after the other: the exchange returns tokens, the `connect`'s
      `GET /v1/me` answers `401 access_revoked`, the refresh and retry
      answer `401` again, and the connect fails `setup_failed` with
      `provider_unauthorized`. The `pending` session goes to `release`, and
      its release ends at the second `401` (§5.7).
    - At the same moment: either the same as above, or the new session
      existed first, the approval stays and the connection works.
    No Retainer change. A read that succeeds while Tamloot's Connected apps
    does not list Retainer is a Tamloot blocker.
11. **Load and isolation.** Several connections of one member, polling at
    the normal rate, stay inside the shared API throttle, and their sessions
    stay separate. If not: poll OAuth connections less often.

## 12. Needed from Tamloot

Setup values, and the fixes Tamloot owns.

- The redirect address registered per environment:
  `https://retainer.tamloot.cc/app/connect/callback`, and the staging and
  local ones.
- The token endpoint and its client authentication method.
- The scope string, if one is needed.
- The staging application and API addresses, for `authorizationEndpoint` and
  `apiOrigin`.
- The project's refresh-token reuse settings (check 1).
- The fixes in Tamloot PR #2410 (checked at `d283f1fd6`), live on the same
  environment: `401` for a token it refuses (check 7), its
  release serialized per member and client (check 9), the approval naming
  task contacts by email only, as `GET /v1/tasks` returns them, and the
  Connected apps tab at the `revokeUrl` in §5.1.
- Liveness that requires a non-revoked approval, for check 10.

## 13. Not in this spec

- **The PRD's open question.** This spec keeps the key option on hosted as a
  secondary link. The first success measure compares the two methods, so it
  needs both for the first month. Removing it later is `keyFallback: false`.
- Other providers. Part A is generic, but only Tamloot uses it.
- Moving token handling behind the server (§2).
- Changing what is imported, writing to Tamloot, signing in to Retainer with
  Tamloot.

Known limits. Giving up access in Tamloot is best effort, retried for 24
hours; Retainer never promises it unconditionally.

- **The exchange window.** If a run dies after Tamloot answers an exchange
  and before `pending` is written, Retainer cannot name that session. The
  retry detects it (§5.5 step 4), the connection is `setup_failed` and the
  member sees the notice. The session stays in Tamloot until the member
  revokes Retainer there.
- **Tamloot unreachable for 24 hours.** After a disconnect, sessions not
  given up in 24 hours stay in Tamloot: Retainer deletes its tokens at the
  deadline and shows the member the notice. After a failed connect,
  Retainer keeps its tokens, including the previous `current`: the
  `{ keep: 'current' }` cleanup stops at 24 hours and shows the notice, and
  the member's next reconnect or disconnect gives up what is left. On an
  active connection, a session it replaced is retried by every run with no
  deadline, and the notice shows once it has waited 24 hours.
- **No place to show the notice.** After an uninstall, a workspace deletion
  or the member's removal, the member cannot open the Connections tab. The
  cleanup still runs for 24 hours; if it does not finish, only the operator
  count (§7) records it, and the member's guidance is Tamloot's Connected
  apps (§6.2).
- **Upgrades can wait up to a day.** While a failed connect's cleanup is queued
  or running (§4.7), a release change or an auto-upgrade of that installation
  answers `409 cleanup_pending`, as disconnect cleanup already makes it do. The
  wait ends when the cleanup succeeds or reaches its 24-hour deadline, fixed
  when it was queued, plus the time an attempt already running then takes to
  settle, bounded by its lease. A queued job past its deadline holds nothing,
  even before the sweep ends it. This was chosen over cancelling the cleanup,
  which would lose its sessions if the upgrade then failed.
- **A browser not signed in to Retainer** cannot finish connecting (§6.1).
  The member connects again from Retainer.
- **Disabling during a running cleanup** (§4.7, "An attempt already in
  flight"). A `DELETE /v1/access` sent before a disable can still finish
  after a quick re-enable or a reconnect, and can end a session that has
  since been promoted to `current`. The member may have to connect again
  (`setup_failed` or `needs_reconnect`, depending on when it lands);
  nothing is imported from another account and no access is hidden.
- **Revoking is per member, not per workspace.** The only way for a member to
  end access Retainer could not give up is to revoke Retainer in Tamloot,
  which ends it in every workspace they connected.
- **Re-approval brings back a stranded session.** A session Retainer gave up
  after a `401` (§5.7), including one from the race in §11 check 10, may
  still exist in Tamloot under the revoked approval. If the member approves
  Retainer again, Tamloot clears the revoke and that session works again,
  though Retainer no longer holds its tokens. It counts as remaining
  access, so the last disconnect may leave Retainer listed in Tamloot's
  Connected apps. Revoking Retainer there ends it. This is Tamloot's
  documented limit (its §10).
- Retainer notices a revoke at its next request, up to 5 minutes later.
  Tamloot refuses reads from the moment of the revoke.

## 14. PRD coverage

| PRD item                                       | Where                                    |
| ---------------------------------------------- | ---------------------------------------- |
| 1. Connect without a key                       | §4.4, §4.5, §6                           |
| 2. Each member, per workspace; no admin proxy  | §4.4 (owner from the credential), §4.3   |
| 3. Stays active without further approvals      | §5.6                                     |
| 4. "Needs reconnect" with a reason, no pile-up | §5.8, §6.2                               |
| 5. Reconnect behaves as today                  | §4.5, §5.5                               |
| 6. Disconnect ends that connection's access    | §4.7, §5.7; limits in §13                |
| 7. Read-only                                   | §5.7, §8; enforced by Tamloot            |
| 8. Shown by name and address                   | Tamloot; the redirect address in §4.1    |
| 9. Everything else unchanged                   | §5.2, §5.5 step 4                        |
| 10. Self-hosted keeps the key                  | §4.1, §6.2                               |
| 11. Sign up while connecting                   | `loginHint` in §4.4, §4.5, §6.1; Tamloot |
| 12. Nothing imported yet                       | §4.2 `gettingStarted`, §4.8, §6.2        |
| 13. Told when access may remain                | §4.7, §5.5, §5.7, §6.2                   |
| Declining                                      | §4.5 step 2, §6.2                        |
| Success measures                               | §7                                       |
