# Extension installations and member connections (TLA+ audit)

Spec: `ExtensionInstalls.tla`, config `ExtensionInstalls.cfg`. Run from the repo root:

```
scripts/tlc.sh docs/tla/extension-installs/ExtensionInstalls.tla
```

The config has two switches:

| constant | `TRUE` | `FALSE` |
| --- | --- | --- |
| `WithSourceDisconnect` | includes `POST /extensions/:id/source/disconnect` as coded: TLC finds bug 1 in 4 states | leaves it out, so the other properties can be checked |
| `FixDisconnectFinish` | applies the suggested fix for bug 2 | the code as it is: TLC finds bug 2 in 8 states |

The committed config (`WithSourceDisconnect = FALSE`, `FixDisconnectFinish = TRUE`) is the
model with both bugs removed. It passes (see "Results").

## What is modelled

One hosted, member-connection installation in one workspace, one member, up to two
connection rows and two OAuth handshakes, generations up to 5, at most 6 jobs.

Every control path takes `lockSchemaShared`, then the exclusive registration advisory lock
(`lockExtension`, `extension-runtime/locks.ts:6-15`), and re-reads the installation row
inside one transaction. Job completion (`ExtensionQueue.complete` -> `withLease(..., true)`,
`queue.ts:1278-1323`) takes the same lock exclusively and re-checks generation, fence and
`runnable()`. So each of these is one atomic action in the model. The steps that are separate
actions are:

- job claim and job completion (the handler runs in between);
- `completeAuthorization`'s first transaction (reads the handshake, no lock,
  `extensions/connections.ts:367-384`) and its connect transaction (`connect()`, which
  consumes the handshake under the lock, `extensions/connections.ts:507-519`);
- maintenance (`queue.ts:908-1000`) and the job-expiry sweep (`worker/changes.ts:136-176`).

Jobs are abstract (kind, installation generation, connection fence, status). Leases,
backoff and partial-release (`{ keep: 'current' }`) jobs are left to the extension_jobs audit.
Not modelled: configure/turn-on (`configuring`), privacy erasure (`privacy/extension-erasure.ts`,
which takes every registration lock exclusively and moves `installing|upgrading` to
`setup_failed` with a generation bump), the one-off binding migration
(`workspaces/binding-migration.ts`), and Gmail's Composio flow (it uses the same consume-under-lock
step as generic OAuth, plus an installation-generation check).

## Transition table: `extension_installations.state`

`gen` = `generation`, `grant` = `grant_generation`. "Locked" means the exclusive registration
lock and a re-read in the same transaction.

| from (guard) | to | actor | gen | where | notes |
| --- | --- | --- | --- | --- | --- |
| no row, or `uninstalled` (plan: no `installationId`, `service.ts:732`) | `installing` (`active` standalone, `disabled` not ready) | admin install / reinstall | +1 (upsert) | `service.ts:1510-1527` (commitPlan) | locked; `cleanupPending` blocks (`service.ts:1305`); `cancelRuns` all |
| `active, disabled, setup_failed, installing, upgrading` (plan refuses `uninstalled/uninstalling`, `service.ts:731`; `configuring` needs turn-on, `service.ts:703`) | `upgrading` (or `installing` for turn-on/reconnect) | admin upgrade/reconnect | +1 | same upsert | locked |
| `active` with a due target | `upgrading` | auto-upgrade | +1 | `service.ts:1739-1816` -> commitPlan | re-checked under the lock (`service.ts:1770-1773`) |
| `active, uninstalled` or none, access-only | `configuring` | admin access review | +1 | `service.ts:1849-1860` | locked; `service.ts:891` refuses other states |
| `configuring` (14 days old) | `uninstalled` | maintenance | +1 | `queue.ts:928-939` | exclusive lock via `this.installation(...,false)` |
| `disabled, setup_failed` | `installing` (`active` standalone) | admin enable | +1 | `service.ts:2248-2252` | locked; other states return or 409 (`service.ts:2226-2228`) |
| any but `none, configuring, uninstalling, uninstalled` | `disabled` | admin disable | +1 unless already `disabled` with no error | `service.ts:2290-2295` | locked, `service.ts:2271` |
| any but `uninstalling, uninstalled` | `uninstalling` (hosted, deployed) or `uninstalled` | admin uninstall | +1 | `service.ts:2290-2295`, uninstall job `2317-2318` | locked; disconnects connections in the same tx |
| `active, installing, upgrading` | `upgrading`/`installing` (or `disabled` not ready) | admin settings | +1 | `service.ts:2199-2210` | locked; refuses `configuring/uninstalling/uninstalled` (`2123-2128`) |
| `disabled, setup_failed` | same state | admin settings | +1 | same | |
| **any existing row** | `disabled` | admin source disconnect | +1, grant +1 | `sources/service.ts:213` | locked, **no state guard** (bug 1) |
| any but `uninstalling, uninstalled` | `uninstalling` (`uninstalled` standalone/configuring) | workspace deletion | +1, grant +1 | `workspace-deletion.ts:58-61` | locked; queues **no** uninstall job |
| `installing, upgrading`, job gen = gen | `active` | install job succeeded | 0 | `queue.ts:1448` | completion under exclusive lock, all install jobs of gen succeeded (`1395-1398`) |
| `installing, upgrading`, job gen = gen | `setup_failed` (install) / `disabled` (upgrade) | install job failed or expired | 0 | `lifecycle.ts:186-188`, `queue.ts:1406, 1437` | WHERE guards state + gen + digest |
| `setup_failed`, or `disabled` + error + upgrade; failed install job at gen | `installing`/`upgrading` | admin retry | 0 | `queue.ts:1886` | exclusive lock |
| `uninstalling`, no unfinished disconnect job at gen | `uninstalled` | uninstall job succeeded | 0 | `queue.ts:1469-1475` | |
| `uninstalling`, no unfinished uninstall/disconnect job at gen | `uninstalled` | disconnect job succeeded | 0 | `queue.ts:1359-1367` | bug 2: true also when no uninstall job exists yet |
| `uninstalling`, deadline passed | `uninstalled` (`cleanup_deadline_expired`) | maintenance | +1 | `queue.ts:943-949` | |
| `uninstalling`, release not runnable here | `uninstalled` (`cleanup_unavailable`) | maintenance | 0 | `queue.ts:995-998` | |

Job-driven transitions keep the generation by design: they are fenced by the state and the
generation together, and every admin/control transition that changes the state advances it
(property `ControlBumpsGeneration`). The schema comment "every release, settings or state
change bumps it" (`schema.ts:1553`) is true of control changes only.

## Transition table: `extension_connections.state`

| from (guard) | to | actor | conn gen | where | notes |
| --- | --- | --- | --- | --- | --- |
| no live row for owner, installation `active` | `connecting` (insert) | member connect (key) or OAuth callback | 1 | `extensions/connections.ts:638-641` | locked; `assertNoConnection` (`574`) + partial unique index `schema.ts:1789` |
| live (not `disconnected`), gen = expected | `connecting` | member reconnect (key) or OAuth reconnect callback | +1 | `extensions/connections.ts:624-627` | locked; prior re-read and checked (`554-564`) |
| `connecting`, job fences match, installation `active` | `active` | connect job succeeded | 0 | `queue.ts:1356` (`and generation=`) | withLease re-checks `runnable()` (`queue.ts:153`) |
| conn gen = job cgen, job gen = installation gen | `setup_failed` | connect job failed / expired | +1 | `lifecycle.ts:169-174` | no state guard in SQL; fenced by the generation read in the same locked tx |
| `active` | `needs_reconnect` | any connection job failing with `connection_required`, `invalid_connection`, `provider_unauthorized` (e.g. a refused token refresh) | 0 | `lifecycle.ts:178-179` | `case ... and state='active'` |
| any but `disconnected` | `connecting` | install/upgrade setup succeeded | 0 | `queue.ts:1452-1454` | new connect job per connection |
| `connecting` | `setup_failed` | privacy erasure | +1 | `privacy/extension-erasure.ts:55-56` | |
| any but `disconnected` | `disconnected` | member/admin disconnect, admin uninstall, workspace deletion, membership removal | +1 | `extension-runtime/connections.ts:32` | `for update of c` under the lock; queues the disconnect hook |
| `disconnected` | (none) | | | | no write moves it back: every state write is either fenced by a generation a disconnect bumped, or has `state<>'disconnected'` |

## Transition table: `extension_authorizations` (handshakes)

| step | effect | where |
| --- | --- | --- |
| authorize (locked, installation `active`) | deletes the owner's unconsumed handshakes for this installation, inserts a new one with the state hash, `expected_generation` (reconnect) | `extensions/connections.ts:331-335` |
| callback, tx 1 (unlocked) | reads the row by state hash | `extensions/connections.ts:373-384` |
| callback, tx 2 = `connect()` (locked) | `update ... set consumed_at ... where consumed_at is null and expires_at>clock_timestamp()`; any later throw rolls it back | `extensions/connections.ts:507-519` |
| refusal callback | deletes the unconsumed row | `extensions/connections.ts:362-372` |

A callback whose handshake was superseded between its two transactions finds the row deleted
and answers `409 authorization_expired`; a reconnect callback after any other reconnect or
disconnect fails the generation or `disconnected` check (`extensions/connections.ts:554-562`).

## Properties checked

Invariants: `OneLiveConnection` (the partial unique index), `UninstallHookRan` (an
installation that finished uninstalling through its jobs ran an uninstall job at that
generation), `ActiveConnectionWasConnected`.

Action properties: `NoResurrection` (leaving `uninstalled` only by reinstall),
`UninstallingOnlyFinishes`, `ActivationIsFresh` (activation only by an install job of the
current generation), `GenerationMonotonic`, `ControlBumpsGeneration`, `DisconnectedIsFinal`,
`NeedsReconnectOnlyFromActive`, `SupersededCallbackInert`.

## Results

TLC 1.8.0, `MaxGen = 4, MaxJobs = 5, MaxConn = 2, MaxAuth = 2`:

| config | result |
| --- | --- |
| `WithSourceDisconnect = TRUE` | `UninstallingOnlyFinishes` violated in 4 states: Reinstall, Uninstall, SourceDisconnect (bug 1); from `uninstalled` it violates `NoResurrection` |
| `FixDisconnectFinish = FALSE` | `UninstallHookRan` violated in 8 states: Reinstall, Claim, Succeed_install, KeyConnect, WorkspaceDelete, Claim, Succeed_disconnect (bug 2) |
| committed config (both off/fixed) | no error: 11,776,404 states generated, 1,664,646 distinct, depth 23, about 1 minute |

One counterexample was a model error and was fixed: the first trace ran source disconnect
on an installation that did not exist yet, which the code answers with 404
(`sources/service.ts:205`). The model now has a `none` state for "no row".

## Confirmed bugs

### 1. Source disconnect has no state guard: it reverses an uninstall and cancels uninstall cleanup

TLC trace (`WithSourceDisconnect = TRUE`): install, admin uninstall (`uninstalling`), source
disconnect, and the installation is `disabled` (violates `UninstallingOnlyFinishes`). From
`uninstalled` the same call gives `disabled` (violates `NoResurrection`).

Steps in code:

1. Admin uninstalls: `Extensions.transition` sets `uninstalling`, queues the uninstall job,
   retires webhooks and secrets (`extensions/service.ts:2290-2318`). Or the uninstall finished
   and the row is `uninstalled`; the row is kept for reinstall.
2. An admin calls `POST /v1/extensions/:id/source/disconnect` (`api/routes/sources.ts:94-96`,
   human admin, `sources/service.ts:200-201`). `Sources.disconnect` locks the registration,
   reads only `generation`, runs `cancelRuns(tx, id, gen+1)` and then
   `update extension_installations set state='disabled',generation=generation+1,... where id=${id}`
   (`sources/service.ts:205-213`). Nothing checks `state`, or that the installation has a source.
3. From `uninstalling`: `cancelRuns` with a cleanup generation cancels the `uninstall` job
   (only `disconnect` jobs are carried, `locks.ts:44-51`). Maintenance looks only at
   `uninstalling` rows (`queue.ts:940`, `0114_partial_release_due_queries.sql:10-14`), so the
   cleanup deadline never applies and no uninstall hook ever runs. A finishing disconnect job
   no longer finishes the uninstall either (`queue.ts:1359` needs `uninstalling`).
4. From `disabled`, `enable` (`service.ts:2226-2252`) accepts it and queues setup: the
   uninstalled installation is back without the reinstall review the spec requires
   (extensions.md: "An uninstalled installation is not upgraded; it is reinstalled";
   `service.ts:2269` "Disable must never reverse an uninstall"; settings are refused in
   these states for exactly this reason, `service.ts:2123-2128`). Its secrets and webhook
   bindings were already retired, so the resurrected setup runs on a stripped installation.

Impact: an admin action on a card that is uninstalling strands it forever in `disabled`
with its provider cleanup skipped (for a workspace being deleted, the purge then never sees it
as pending and the provider-side cleanup is lost); on an uninstalled one it makes `enable`
possible without re-review. Also from `configuring` it skips the turn-on review path. Severity
is moderate: it needs an admin, but nothing in the API stops it.

Fix: in `Sources.disconnect`, after the locked re-read, select `state` and refuse
`uninstalling`, `uninstalled` and `configuring` with `409 installation_disabled` (as
`updateSettings` does), and 404 when the installation has no `source` in its manifest.

Reproduce: in `test/api/sources.test.ts`, install, `POST .../uninstall` so the row is
`uninstalling` (hosted executable deployed), then `POST .../source/disconnect`; expect 409 and
the state still `uninstalling` (today: 200 and `disabled`). Repeat after the uninstall
finishes (`uninstalled`), then `POST .../enable`; expect 409 both times. A concurrent variant
fires uninstall and source disconnect together with `Promise.all`; whichever order the lock
gives, the final state must be `uninstalling` or `uninstalled`.

### 2. Workspace deletion: a member's disconnect hook can finish the uninstall before the uninstall job exists

TLC trace (`FixDisconnectFinish = FALSE`): install, setup succeeds (`active`), a member
connects, the workspace is deleted, the disconnect job is claimed and succeeds, and the
installation is `uninstalled` with no uninstall job at its generation (violates
`UninstallHookRan`).

Steps in code:

1. `uninstallForWorkspaceDeletion` sets `uninstalling`, generation+1
   (`extension-runtime/workspace-deletion.ts:58-61`), then `disconnectConnection` for each live
   connection, which inserts a `disconnect` job at the new installation generation
   (`extension-runtime/connections.ts:15-16, 34-41`). By design it queues no uninstall job
   (`workspace-deletion.ts:24-27`): maintenance's `startCleanup` does that later
   (`queue.ts:988-994`).
2. Discovery returns the disconnect job even though the workspace is being deleted
   (`0122_extension_tool_lane.sql:13, 29-30`); `claim` accepts it (`runnable()` for
   `disconnect`, `queue.ts:157-161`). The executor loop starts maintenance asynchronously and
   discovers jobs in the same iteration (`worker/extensions.ts:361-371`), so nothing orders
   the two; maintenance can also be failing for this installation (`queue.ts:953-972`) or
   another executor can take the job.
3. The hook succeeds: `finishLifecycle` sees `installation.state === 'uninstalling'` and
   checks only that no `uninstall`/`disconnect` job at this generation is unfinished
   (`queue.ts:1359-1366`). There is none, because the uninstall job was never queued, so it sets
   `uninstalled` and calls `retainer_finish_extension_cleanup` (`queue.ts:1364-1365`).
4. Maintenance now skips the row (`uninstalled`), so `startCleanup` never queues the uninstall
   job. The admin path is not affected: `transition` queues the uninstall job in the same
   transaction as the disconnects (`service.ts:2304-2318`).

Impact: for member-connection extensions with a disconnect hook, deleting the workspace can
skip the release's `uninstall` hook (provider-side cleanup such as webhook or subscription
removal) entirely, while the row reports a clean `uninstalled` with `last_error = null`. The
purge then deletes the workspace without logging a missed cleanup (`workspaces/deletion.ts:96-100`
counts only `cleanup_deadline_expired`/`cleanup_unavailable`). The window is from the deletion
commit until the next maintenance pass reaches the row (about 1 s with a healthy executor,
unbounded while maintenance fails for it).

Fix (checked in the model as `FixDisconnectFinish`): at `queue.ts:1359-1366`, finish the
uninstall only when an uninstall job of this generation exists and all of them succeeded
(`exists(... trigger_kind='uninstall' and generation=...)` plus the current "none unfinished"
check), so a disconnect job finishing first leaves the row `uninstalling` for
`startCleanup`. Alternatively make `uninstallForWorkspaceDeletion` insert the uninstall job
itself when it disconnects connections, but it cannot know whether the executable is
deployed, which is why it defers today.

Reproduce: the existing test "workspace deletion carries previously disconnected cleanup into
its cleanup generation" (`test/api/member-connections.test.ts:1525-1536`) already runs the
exact steps without maintenance; add, after the `complete`, an assertion that the installation
is still `uninstalling` and, after `queue.maintain(discovery)`, that an `uninstall` job exists
at the installation's generation. A concurrency test runs `queue.maintain` and
`claim` + `complete` of the disconnect job with `Promise.all` right after the deletion
and asserts an uninstall job ran (or is queued) in every order.

## Suspected (not confirmed)

None of the requested invariants failed beyond the two bugs above. Items that look odd but are
not bugs, or that the model cannot confirm:

- **Job-driven transitions do not bump `generation`** (`installing -> active/setup_failed`,
  `upgrading -> disabled`, retry `setup_failed -> installing`, `uninstalling -> uninstalled`).
  Checked: every stale result is still refused, because completion re-checks state and
  generation under the exclusive lock (`ActivationIsFresh` holds). Only the schema comment is
  too broad. Confirm nothing outside the queue relies on "state changed implies generation
  changed" (for example caches keyed by generation in the web app).
- **Setup success resets `needs_reconnect`/`setup_failed` connections to `connecting`
  without a connection-generation bump** (`queue.ts:1452-1454`). An open OAuth reconnect
  handshake for that connection stays valid across it, which looks intended (spec 4.7 table).
  It would matter only if a connect job of an older installation generation could complete,
  which withLease's generation check prevents.
- **The expiry sweep calls `failInstallation` without `runnable()`** under a shared
  registration lock (`worker/changes.ts:141-176`). For connect jobs it sets `setup_failed` with
  no state guard in SQL (`lifecycle.ts:173`), relying on the connection generation. The model
  includes this path (`Expire`) and found no way to flip a live or disconnected connection with
  it. Partial-release jobs are excluded here and belong to the jobs audit.
- **OAuth handshakes are not deleted on member disconnect or key connect.** A new-connection
  handshake started before a key connect + disconnect can still complete afterwards and create a
  connection. That is the member finishing a consent they gave, not a superseded handshake (no
  later `authorize` replaced it), so not reported as a bug.

## Case matrix

Step 3 of the audit skill: every state × every event, read from the code as of this PR (bugs 1-11
in `docs/tla/README.md` are fixed and not repeated). Paths are under `packages/server/src/`.
`T` = transition, `R` = deliberate refusal (an error or no-op), `—` = impossible (reason in the
notes), `!` = finding below. `svc` = `extensions/service.ts`, `q` = `extension-runtime/queue.ts`,
`lc` = `extension-runtime/lifecycle.ts`, `conn` = `extensions/connections.ts`.

### Installations: admin and member requests

| state | install / reinstall (no `installationId`) | upgrade, reconnect, turn-on (`installationId`) | access review (`accessOnly`) | configure | enable | disable | settings | uninstall | source disconnect | member connect / OAuth callback |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| none | T insert `installing`/`active`/`disabled` svc:1510 | R 404 svc:688 | T `configuring` svc:1852 | R 404 | R 404 | R 404 | R 404 | R 404 | R 404 sources:205 | R 404 conn:441 |
| configuring | R svc:734 | T turn-on only, else R svc:703-716 | R svc:703 | T same release svc:1877 | R svc:2228 | R svc:2275 | R svc:2123 | T `uninstalled`, jobs deleted svc:2312 | R sources:212 | R conn:449 |
| installing | R svc:734 | T `upgrading`/`installing` (!P3) | R svc:892 | R svc:1877 | R no-op svc:2226 | T `disabled` | T re-setup svc:2186 | T `uninstalling`/`uninstalled` | T `disabled` | R conn:449 |
| active | R svc:734 | T `upgrading`/`installing` | T stays `active` + approval svc:1827 | T svc:1877 | R no-op | T `disabled` | T re-setup (hosted) or in place | T | T `disabled` | T `connecting` conn:624-646 |
| setup_failed | R svc:734 | T | R svc:892 | R | T `installing` svc:2248 | T `disabled` | T same state, gen+1 | T | T `disabled` | R |
| disabled | R svc:734 | T | R svc:892 | R | T `installing`/`active` | T no-op unless `last_error` | T same state, gen+1 | T | T gen+1 | R |
| upgrading | R svc:734 | T | R | R | R no-op | T `disabled` | T re-setup | T | T `disabled` | R |
| uninstalling | R svc:734 | R svc:732 | R svc:734 | R svc:1877 | R svc:2228 | R no-op svc:2271 | R svc:2125 | R no-op svc:2271 | R sources:212 | R conn:449 |
| uninstalled | T reinstall (blocked by `cleanupPending` svc:1305) | R svc:732 | T `configuring` (no `cleanupPending` check: commitAccess runs before it, svc:1298; disconnect jobs are already final on every path to `uninstalled` except !B1) | R | R | R no-op | R svc:2127 | R no-op | R sources:212 | R |

Every request takes schema → registration lock (exclusive) → re-read, so each row is one atomic
step. Member disconnect (`conn` disconnect) is allowed in every installation state
(`installation(..., false)`, conn:438); it only touches the connection (next table).

### Installations: jobs, sweeps and system events

| state | setup (`install`) job ok | setup job failed / expired | `uninstall` job ok | `uninstall` failed / expired | last `disconnect` job ok | maintenance | auto-upgrade | privacy erasure (affected only) | workspace deletion | binding migration (rev 0 only) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| configuring | — (no install job: runnable q:174) | — | — | — | health only | T `uninstalled` after 14 days q:928 | R `none` | T gen+1 only | T `uninstalled` | — (`bindings_revision=1` on every new row) |
| installing | T `active` q:1460 (or `setup_failed` on missing source/webhook q:1418, 1449) | T `setup_failed` lc:186 | — | — | health only | no-op | R | T `setup_failed`, install jobs cancelled | T `uninstalling` | ! B1 |
| active | — (stale gen fenced) | — | — | — | health only q:1383 | schedules; degraded on error q:974 | T `upgrading` / held svc:1739 | T gen+1, connecting conns → `setup_failed` | T | ! B1 |
| setup_failed | — | — | — | — | health only | no-op | R `not_active` | T gen+1 | T | ! B1 |
| disabled | — | — | — | — | health only | no-op | R `not_active` | T gen+1 | T | ! B1 |
| upgrading | T `active` | T `disabled` lc:186 | — | — | health only | no-op | R | T `setup_failed` (!P2) | T | ! B1 |
| uninstalling | — | — | T `uninstalled` unless disconnect cleanup open q:1480-1486 | R health only lc:190; deadline ends it | T `uninstalled` only if an uninstall job exists and none is open q:1366-1377 (bug 2 fix) | `startCleanup` q:1013; deadline → `uninstalled` + `cleanup_deadline_expired` q:951 | R | T gen+1, jobs carried | R skipped workspace-deletion.ts:51 | ! B1 (cancels the uninstall hook) |
| uninstalled | — | — | — | — | — (runnable excludes it q:166) | not due | R | T gen+1 (harmless) | R skipped | R `needsBindings` excludes it |

Admin retry (`q.retry`, q:1829) is legal only for a failed job of the current generation:
`setup_failed`, or `disabled` with `last_error` after a failed upgrade, → `installing`/`upgrading`
(q:1898); every other state needs `runnable()`. A setup job cancelled by privacy erasure is not
`failed`, so it is not retryable (`run_not_failed`); `enable` restarts it (P2).

### Connections

| connection state | key connect / OAuth callback (new) | reconnect / OAuth reconnect callback | `connect` job ok | `connect` job failed / expired | other job fails `provider_unauthorized` etc. (token refresh) | install/upgrade setup ok | member / admin disconnect, member leaves | admin uninstall, workspace deletion | admin disable, source disconnect, settings, upgrade | privacy erasure | binding-migration uninstall |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| (no live row) | T insert `connecting` conn:646 (installation must be `active` conn:449; one per member conn:110) | R 404 conn:561 | — | — | — | — | — | — | — | — | — |
| connecting | R `connection_exists` | T `connecting`, gen+1, jobs cancelled conn:614-632 | T `active` q:1361 (needs installation `active` + gen fences) | T `setup_failed`, gen+1, partial release queued lc:169-174 | — (only connect jobs run) | T `connecting`, new connect job q:1464 | T `disconnected` extension-runtime/connections.ts:32 | T `disconnected` | R stays; connect job cancelled, setup re-runs on enable/success | T `setup_failed`, gen+1 extension-erasure.ts:55 (no partial release, P4) | ! B1 stays live |
| active | R | T | — (one connect job per gen) | — | T `needs_reconnect` + partial release lc:178-181 | T `connecting` | T | T | R stays `active`; jobs stop (`runnable` needs installation `active`) | R stays | ! B1 |
| setup_failed | R | T | — (gen bumped) | — | — (no jobs but partial release, which never changes it) | T `connecting` | T | T | R stays | R stays | ! B1 |
| needs_reconnect | R | T | — | — | — | T `connecting` | T | T | R stays | R stays | ! B1 |
| disconnected | — (filtered) | R 404 conn:561 | — (gen bumped) | — | health only, state kept by `case` lc:178 | R `state<>'disconnected'` q:1466 | R no-op | R skipped | R | R | R |

OAuth handshakes (`extension_authorizations`): authorize deletes the owner's open handshakes
(conn:332), the callback consumes under the lock (conn:515), and a reconnect callback fails on a
changed connection generation (conn:563). Handshakes are not deleted on uninstall/reinstall,
member disconnect or key connect (P5).

### Findings

**B1. CONFIRMED (latent, deploy-time only): the binding migration's uninstall leaves member
connections live and cancels an uninstall hook.** `workspaces/binding-migration.ts:239-250`
(`uninstall`) sets `state='uninstalled'` from any state but `uninstalled` (`needsBindings`, :251,
includes `uninstalling` and `active`) and cancels every queued/running job. It never touches
`extension_connections`, never queues disconnect hooks and never retires installation or member
secrets (compare `Extensions.transition`, svc:2303-2308, and `uninstallForWorkspaceDeletion`).
Trace: a pre-0136 row (`bindings_revision = 0`; member connections exist since 0099) with an
`active` member connection whose destinations can no longer be bound, or a row deferred because
its release was not loaded and migrated in a later deploy (`lambda/ops.ts:398`, `migrate.ts:21`).
After the migration the installation is `uninstalled` while its connection is still `active` with
its credential; the provider-side disconnect hook never runs. If an admin reinstalls, setup success
moves every non-disconnected connection back to `connecting` (q:1464) and the old credential
connects to the new installation without the member acting. From `uninstalling` it cancels the
queued `uninstall` hook and ends `uninstalled` with `binding_unavailable`, which the workspace purge
does not count as a missed cleanup (`workspaces/deletion.ts:97-100`). Only rows with
`bindings_revision = 0` are affected, so production impact depends on whether any remain.
Fix: in `uninstall`, mark live connections `disconnected` (generation+1, `disconnected_at`) and
retire their secrets (workspace scope set for the security-definer functions), retire installation
secrets, and leave `uninstalling` rows alone (skip them in `needsBindings` or keep the state so
maintenance finishes the cleanup). Test: in `test/db/binding-migration.test.ts`, create a
`legacy(...)` member-connection row with an `active` connection, delete its bound object (as the
"Deleted" case does), run `migrateExtensionBindings(db.owner, catalog, false)`; expect the
connection `disconnected` (today: `active`). A second case with the row `uninstalling` and a queued
`uninstall` job expects that job not cancelled.

**NEEDS PRODUCT DECISION**

- P1. Source disconnect does not check that the release has a `source` (`sources/service.ts:200-219`):
  on a non-source extension it is a disable that also retires webhooks. The fix for bug 1 suggested
  a 404; only the state guard landed.
- P2. Privacy erasure moves `upgrading` to `setup_failed`, not `disabled` as a failed upgrade does
  (`extension-erasure.ts:46` vs lc:186), and cancels the setup job, so retry is refused and
  `enable` re-runs setup as `install` with `previousVersion` = the new version (svc:2252-2255);
  the upgrade's real previous version is lost.
- P3. An upgrade while the first setup is still `installing` becomes `upgrading` with
  `setup_kind='upgrade'` (svc:1481-1489): a failure then lands `disabled`, not `setup_failed`, and
  the hook gets a `previousVersion` that never finished installing.
- P4. Erasure moves `connecting` connections to `setup_failed` without the partial release job the
  spec requires on that move for an OAuth connection holding sessions (tamloot-connect 4.7 says only
  `failInstallation` queues it).
- P5. OAuth handshakes survive uninstall + reinstall (and member disconnect): a consent started
  for the old installation can create a connection on the reinstalled one within the handshake TTL.

**FINE (deliberate)**: settings/enable/disable/uninstall/source-disconnect refusals in
`configuring/uninstalling/uninstalled`; disable and uninstall as no-ops when already
uninstalling; member disconnect allowed in every installation state (its hook runs while the
installation is `disabled`, q:157-161); a failed member disconnect hook keeps the installation
`uninstalling` until its deadline (q:1480-1484, recorded as `cleanup_deadline_expired`);
`uninstalled` paths that skip `retainer_finish_extension_cleanup` (admin direct uninstall,
`startCleanup` unavailable) still retire secrets with a 24-hour `delete_after`; a disconnect hook
failing with `provider_unauthorized` changes only the disconnected row's health (lc:178).
