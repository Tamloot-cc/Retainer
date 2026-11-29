# Files and their erasure (TLA+ audit)

Machine: one `files` row (`state`), its `file_deletions` job (`status`, `fence`,
`lease_until`, `available_at`), its `file_references` rows, and the object in
storage (bytes, the zero-byte erasure barrier and, for the local adapter, the
`<key>.metadata` sidecar).

Run from the worktree root:

```
scripts/tlc.sh docs/tla/files/Files.tla              # code as written (S3 adapter): fails, bug 1
scripts/tlc.sh docs/tla/files/FilesLocalSidecar.tla  # local adapter, bug 1 fixed: fails, bug 2
scripts/tlc.sh docs/tla/files/FilesFixed.tla         # both suggested fixes: passes
```

`FilesLocalSidecar.tla` and `FilesFixed.tla` only extend `Files.tla`; their
`.cfg` files choose the constants (`CollectorFix`, `LocalSidecar`,
`SidecarFix`). The model has one file, one attaching record write, the orphan
collector, `forget`, two deletion workers, lease expiry, worker crashes and
the passing of `expires_at`. `FilesFixed` explores 35,480 distinct states with
no violation.

## Transitions (from the code)

All paths are under `packages/server/`. Transactions are READ COMMITTED
(enforced in `drizzle/0146_writer_admission.sql:65`).

### `files.state`

| From (guard) | To | Actor | Where | Locking / transaction |
|---|---|---|---|---|
| (no row) | `pending` | API `intent` | `src/files/service.ts:113-116` | `withWrite` (privacy lock shared), budget advisory lock `:89`; an idempotent replay returns the existing row only if it is `pending` (`:90-105`) |
| `pending` or `ready`, and not (`pending` and `expires_at<=now`) | `ready` | API `finalize` | `src/files/service.ts:162-169` | storage `head` runs outside any transaction (`:143`); then `select … for update` and the guard in the same transaction |
| `pending`/`ready`, `expires_at<=now`, no `file_references` row | `erasing`, metadata wiped | orphan collector | `src/worker/files.ts:34-43` → `src/files/erasure.ts:30-33` | privacy lock shared (`files.ts:33`); `select … for update skip locked` (`files.ts:36-38`); then insert job and update in the same transaction |
| any except `erased` | `erasing`, metadata wiped | `forget` | `src/privacy/forget.ts:134,184` → `src/files/erasure.ts:42,30-33` | privacy lock exclusive (`src/records/service.ts:822`) |
| `erasing` | `erased` | deletion worker ack | `src/worker/files.ts:78-79` | same transaction as the fenced job ack (`:75-77`) |
| (row deleted by workspace cascade) | — | Postgres trigger | `drizzle/0062_file_storage_capabilities.sql` (`files_preserve_erasure`) | inserts a `file_deletions` job before the row is gone |

There is no transition out of `erased` (`erasure.ts:33` excludes it, finalize
requires `pending`/`ready`, attach requires `ready`).

### `file_deletions.status`

| From (guard) | To | Actor | Where | Notes |
|---|---|---|---|---|
| (no row for `object_key`) | `queued` | `queueFileErasure` / delete trigger | `src/files/erasure.ts:30-31`, migration 0062 | `on conflict(object_key) do nothing` |
| `queued` and `available_at<=now`, or `running` and `lease_until<=now` | `running`, `fence+1`, `attempt+1`, lease 5 min | worker claim | `src/worker/files.ts:48-57` | one transaction, `for update skip locked` |
| — | (storage) barrier written, content removed | worker | `src/worker/files.ts:62`; `src/file-storage/s3.ts:95-150`, `src/file-storage/local.ts:209-219` | no DB transaction held |
| `running`, same `fence`, `lease_until>now` | `succeeded` (and file `erased`) or `queued` with backoff | worker ack | `src/worker/files.ts:75-79` | a replaced or late worker's ack matches no row |

### `file_references` and storage

| Change | Actor | Where | Guard |
|---|---|---|---|
| insert reference | record write | `src/records/write.ts:354,390` → `src/files/references.ts:34-37,84` | `files` row `for share`, `state='ready'`; `expires_at` is not checked |
| delete references | `forget` | `src/files/erasure.ts:43-48` | under exclusive privacy lock |
| delete references | record/assertion hard delete | FK cascade (`drizzle/0061_files.sql`) | — |
| object none → content | client PUT to a signed URL | `src/file-storage/local.ts:253` (exclusive `link`), `src/file-storage/s3.ts:39` (`If-None-Match: *`) | fails if any object, including the barrier, exists |
| `.metadata` sidecar written | local byte service | `src/file-storage/local.ts:254` | `wx`, but after the link and not ordered against erase |

## Invariants checked

`NoReferenceToErased`, `ReadyReferencedHasBlob`, `ErasedHasNoContent`,
`ErasedHasNoSidecar`, `NoResurrection`, `JobNotLost`, `SucceededMeansErased`
(definitions at the end of `Files.tla`).

Held in every configuration: an erased file never gets its content back (the
barrier and the exclusive PUT stop late uploads), finalize cannot bring an
`erasing` file back, a reclaimed or crashed worker cannot lose the job or
acknowledge it falsely (fence + lease), and `succeeded` always goes with
`erased`.

## Confirmed bugs

### 1. The orphan collector can erase a file that was just attached

Trace (TLC, `Files.cfg`, 9 states):

1. The upload is PUT and finalized: `ready` (`src/files/service.ts:169`). It
   has no reference yet, and 24 hours pass, so `expires_at<=now`.
2. The collector's select starts (`src/worker/files.ts:36-38`). Its snapshot
   has no `file_references` row for the file, so `not exists(...)` is true.
3. A record write attaching the file takes `for share` on the file row and
   sees `ready` (`src/files/references.ts:34-37`). It inserts the reference
   (`references.ts:84`) and commits. It holds only the shared privacy lock,
   like the collector (`files.ts:33`), so nothing orders the two.
4. The collector's LockRows step reaches the row. The share lock is gone
   (its holder committed), so SKIP LOCKED does not skip it. The row was only
   locked, not updated, so Postgres does no EvalPlanQual recheck, and the
   `not exists` result from the old snapshot is kept. The collector runs
   `queueFileErasure` (`src/files/erasure.ts:30-33`): the file becomes
   `erasing`, its metadata is wiped and a deletion job is queued.
5. A worker erases the bytes and marks the file `erased`
   (`src/worker/files.ts:62,75-79`).

Every step is possible in the code: the attaching write never updates the
`files` row (the only `update files` statements are `service.ts:169`,
`erasure.ts:33` and `worker/files.ts:79`), and nothing serializes record
writes against the collector.

Impact: the write returned 201 with the attachment, but the file's bytes and
metadata are erased. The record keeps a `file_references` row and the file ID
in its assertion, pointing at an erased file; `GET /v1/files/:id` returns 404
(`service.ts:179` requires `ready`). This is silent data loss, and it breaks
the promise in `docs/files.md:95-97` ("it cannot race a successful attachment
into deleting its bytes"). The window is the collector statement's run time
(the scan and sort of all expired candidates, before rows are locked), and
it only opens for a file attached after it expired but before the collector
ran.

Suggested fix: after the locked select in `src/worker/files.ts:34-38`, run a
second statement before `queueFileErasure`, for example
`select id from files f where id=any(${ids}) and not exists(select 1 from file_references r where r.file_id=f.id)`,
and queue only those IDs. In READ COMMITTED the new statement sees every
committed reference. Holding `for update` blocks new `for share` attachers,
so no attachment can commit between the recheck and the commit. Another way:
have the first attachment update the row (for example set `expires_at` to
`'infinity'`), so EvalPlanQual rechecks `expires_at<=clock_timestamp()` on
the new row version. `FilesFixed.cfg` models the first fix and passes.

Reproduce: the existing test `test/api/files.test.ts:407` races the two with
`Promise.all` but almost never hits the window, so it passes. A test that
does hit it: insert about 5,000 expired, unreferenced `files` rows in the
workspace (through `db.owner`) so that the collector's scan and sort take
time, and give the target file the earliest `expires_at` so it is locked
first. Then loop about 50 times: start `maintenance.tick()`, then after a
random 0–20 ms delay attach the target in a record write. Assert that
whenever the write returned 201, the file's state is still `ready` and
`GET /v1/files/:id` returns 200. A deterministic version needs a test-only
pause between the collector's statement snapshot and its row locking, which
Postgres does not offer without changing the query.

### 2. Local adapter: an erased object can keep its media-type sidecar (low severity)

Trace (TLC, `FilesLocalSidecar.cfg`):

1. An upload links its verified temp file to `<key>`
   (`src/file-storage/local.ts:253`).
2. The file is `erasing` (forget or the collector). A worker's erase replaces
   `<key>` with the zero-byte barrier and unlinks `<key>.metadata`
   (`local.ts:211-219`).
3. The upload resumes after `await link(...)` and creates `<key>.metadata`
   with `wx` (`local.ts:254-256`). That succeeds because erase already
   removed the sidecar.
4. The worker acks, and the file is `erased` (`src/worker/files.ts:75-79`).

Each `await` in the byte server is a point where the other request can run,
so this interleaving is possible. Impact: no content survives (`<key>` is the
barrier, and HEAD/GET return 404 for size 0). But a `{mediaType}` file stays on
the volume forever after erasure, while `erasure.ts:32` treats metadata as
something to remove right away.

**Fix.** The byte server runs an upload's `link` and sidecar write, and the
whole erase, under a per-key lock (`underKey` in `local.ts`), so an erase sees
both or neither. One process serves the volume, and a crash ends both
requests, so no crash window is left. `SidecarFix` models this: the link and
the sidecar are one action. An earlier version wrote the sidecar and then
checked for the tombstone; the Codex review showed a crash between the two
left the sidecar behind. The window is inside one request, so no test can
force it (the local storage test covers an erase before the upload only).

## Suspected (not confirmed)

- **Leftover `.pending` content after a byte-service crash.** An upload that
  creates its temp file after an erase's `.pending` sweep (`local.ts:216-218`)
  writes the full content, fails to `link` (EEXIST, because of the barrier)
  and deletes the temp only in `finally` (`local.ts:317`). If the process dies
  before that, the bytes stay in `<key>.<uuid>.pending`. Nothing sweeps
  `.pending` files at startup. To confirm: kill the byte server between
  `handle.sync()` and the `finally`, and check the directory after the job
  succeeded. This needs a crash, so it was not modelled.
- **Every record-write path holds the shared privacy lock.** The model assumes
  that all `file_references` inserts happen in transactions that took
  `lockForWrite` (`src/db/tx.ts:147`), so `forget` (exclusive) is serialized
  against them. If some import or consolidation path writes `files` fields
  without it, `forget` could miss a reference that commits during its
  collection. To confirm: audit every caller of `writeFields`/`attachFileReferences`
  for `lockForWrite` or `lockPrivacyShared`.
- **S3 lifecycle and unversioned buckets** are outside the model. The barrier
  argument holds only if lifecycle rules keep the zero-byte current version
  (`docs/files.md:117-119`).

## Case matrix

Step 3 of the skill: every file state × every event that can touch it. Line
numbers are from the commit that added this section; all paths are under
`packages/server/`. **T** = transition, **R** = deliberate refusal or no-op,
**I** = impossible (why), **—** = event doesn't touch this row.

### `files.state` × events

| Event | (no row) | `pending` | `ready` | `erasing` | `erased` |
|---|---|---|---|---|---|
| Upload intent `POST /v1/files/intents` | T→`pending` `src/files/service.ts:113-116` after quota `:106-112` and the budget lock `:89` | replay with the same key returns the row and a new URL `:104`; 410 if the URL window passed `:123` | R 409 `upload_not_pending` `:98-103` | R 409 `idempotency_conflict` (`request_hash` was wiped, `src/files/erasure.ts:33`) | R 409 `idempotency_conflict` (same reason) |
| Byte PUT to the signed URL | — | stores content once: local exclusive `link` `src/file-storage/local.ts:253`, S3 `If-None-Match:*` `src/file-storage/s3.ts:39` | R 409/412: the object already exists | before the worker's barrier: stored, then removed by the erase. After it: R (barrier) | R (barrier) |
| Finalize `POST /v1/files/:id/finalize` | R 404 | T→`ready` `service.ts:169`; 410 if `expires_at` passed `:165-168`; 422 if HEAD doesn't match `:147-157` | R no-op (stays `ready`) `:169` | R 404 `:164` (checked under `for update`) | R 404 `:164` |
| Attach through a record write | R 422 `src/files/references.ts:37` | R 422 `:37` | refs inserted `src/records/write.ts:390` → `references.ts:84`, row held `for share` `:34`. Another credential's unattached upload gets 403 `:60-72` | R 422; if the collector holds the row, `for share` waits and reads the new version | R 422 |
| Detach or overwrite a value (new assertion) | — | I (no refs) | old assertion and its ref are kept as history; the file stays referenced | I (no refs) | I (no refs) |
| Review accept or reject (`src/records/review.ts:102,139`) | — | I | accept rewrites the same IDs through `writeFields` (validated again); reject keeps the ref | I | I |
| Record soft delete, event retraction | — | I | refs kept; GET/download 404 (`service.ts:181`); not collected | I | I |
| Record merge (`src/records/merge.ts:246`) | — | I | refs follow `assertion_id`; visible through the survivor | I | I |
| Event-type move with `drop` (`src/memory/move.ts:333-337`) | — | I | assertions deleted, refs cascade; the orphan collector then erases the file if nothing else refers to it | I | I |
| Event-type move with a mapped field | — | I | refs follow `assertion_id`; mapping needs the same type `move.ts:193-201` | I | I |
| `forget` (`src/privacy/forget.ts:134,184`) | — | T→`erasing` (only source-bound uploads, `src/sources/erasure.ts:116-118`) | T→`erasing`, every ref deleted and every value trimmed in the same transaction `erasure.ts:42-48` | R no-op update; the job insert is `on conflict do nothing` `erasure.ts:30-33` | R excluded `erasure.ts:33` |
| Source item erasure | — | inside `forget` only (same as above) | same | same | same |
| Installation uninstall | — | the run is revoked, so no finalize; the file expires | refs kept; the file is still visible through its records | — | — |
| Orphan collector (`src/worker/files.ts:34-53`) | — | T→`erasing` if expired and has no refs (recheck `:43-48`); finalize's lock makes it skip the row | T→`erasing` if expired and has no refs; an attachment holding `for share` makes it skip the row | — (filtered out by `:36`) | — |
| Worker claim, erase, ack (`worker/files.ts:57-91`) | job only (workspace gone) | I: a job exists only after `erasing` | I | T→`erased` `:89`, in the same transaction as the fenced ack `:84-87` | — (`:89` guard) |
| Worker failure | — | I | I | stays `erasing`; job back to `queued` with backoff `:85-86` | — |
| Lease expiry, crash | — | I | I | job taken back `:61`; the old worker's ack matches nothing (fence) | — |
| GET or download (`service.ts:176-226`) | 404 | 404 (`state='ready'` `:179`) | 200 if a live, visible record refers to it. Download holds the shared privacy lock `:224` | 404 | 404 |
| Erasure status (`service.ts:192-206`) | 404 for an unknown job ID; 403 without `admin` | — | — | `pending` | `succeeded` |
| Quota (`service.ts:106-108`) | — | counted | counted | counted until the worker acks | released |
| Workspace purge (`drizzle/0062` trigger) | — | row deleted, job queued | row deleted, job queued | row deleted, job already there (conflict) | row deleted, succeeded job there |

### `file_deletions.status` × events

| Event | (none) | `queued` | `running` (lease valid) | `running` (lease expired) | `succeeded` |
|---|---|---|---|---|---|
| `queueFileErasure` or the delete trigger | T→`queued` | R conflict, no-op | R conflict, no-op | R conflict, no-op | R conflict, no-op |
| Claim `worker/files.ts:58-66` | — | T→`running` once `available_at<=now` | R skipped | T→`running`, fence+1 | R |
| Ack, success or failure `:84-89` | — | I (needs `running`) | T→`succeeded`, or →`queued` with backoff | R no row matches (lease guard) | R |
| Erasure status | 404 | pending | pending | pending | succeeded |

### Invalid combinations (step 2)

| Combination | Verdict | Why |
|---|---|---|
| A ref to an `erasing` or `erased` file | unreachable | attach needs `ready` under `for share` (`references.ts:34-37`). `forget` deletes every ref in the same transaction and holds the exclusive privacy lock (`erasure.ts:48`). The collector picks only files with no refs, checks again with a fresh statement, and holds the row lock (`worker/files.ts:43-48`). |
| A ref to a `pending` file | unreachable | `references.ts:37` |
| A `pending` or `ready` file with a deletion job | unreachable | a job is inserted only by `queueFileErasure` in the same transaction as →`erasing`, or by the delete trigger when the row is gone. Object keys are unique and random. |
| `erasing` with no job | unreachable | the insert comes before the update (`erasure.ts:30-33`). A conflicting job is one from an earlier erasure, and that file is already `erased` (excluded) or `erasing` (no-op). |
| `succeeded` job but the file not `erased` | unreachable while the row exists | the same transaction `worker/files.ts:84-89`. Once the workspace is purged the row is gone, which is intended. |
| `erased` and still holding quota | unreachable | quota counts `state<>'erased'` |
| `erasing` holding quota | intended | the comment at `erasure.ts:32` and `docs/files.md` |
| A writer that skips the shared privacy lock (the second suspected item above) | resolved: not found | every `writeFields` path that can carry a `files` value goes through `withWrite` → `lockForWrite` (`src/records/service.ts:125`): the records service, memory service, `extensions/mapped-write.ts:91`, `routines/runtime.ts:551`, sources `sync` (`sources/service.ts:853`), review and merge. `bindParticipants` (`sources/service.ts:763`) and Gmail write no files. |

### Findings

No confirmed bugs beyond the two above, which are fixed. Every cell is a
transition, a deliberate refusal, or impossible for the reason given.

**Fine (deliberate):**

- A replayed intent for an erased file returns 409 `idempotency_conflict`
  even though the metadata is the same. Erasure wipes `request_hash`, so the
  replay can no longer confirm what the file was. The error text ("used for
  different file metadata") is misleading, but there is no lifecycle effect.
- Finalizing a `ready` file again is a no-op. A `ready` file can still be
  attached after `expires_at`, because the collector checks again under the
  row lock.
- A local download already streaming keeps reading the old inode after the
  erase. This is covered by the documented 60-second download window, and
  capped by `requestTimeout` 30 s (`local.ts:327`).
- A move with `drop` erases a dropped file only through the orphan
  collector, because `expires_at` is never moved. That matches "list it in
  drop to delete its values".

**Needs a product decision:**

1. **Quota is never reclaimed short of `forget`.** A file stays referenced
   forever by superseded, rejected or retracted assertions, by soft-deleted
   records and events, and by older source revisions. It holds quota, and
   counts toward the 10,000 objects, permanently. `docs/files.md` says history
   is retained, but doesn't say this history counts against quota with no
   way to free it.
2. **Abandoned intents hold quota for 24 hours.** The upload window is
   5 minutes (`upload_expires_at`), but a `pending` row counts until
   `expires_at`, which is 24 hours. About 40 abandoned 25 MiB intents fill the
   1 GiB quota for a day. Collecting `pending` rows after `upload_expires_at`
   plus a grace period would release it sooner.
3. **Files in a deleted `files` field.** `visible()` (`service.ts:176-185`)
   doesn't check the field's status, so such a file stays readable and
   downloadable through history for as long as its record is visible.
4. **Old storage backends.** Files and jobs whose `storage_id` has no worker
   keep quota and stay `erasing` or `pending` forever. The collector filters
   by the current backend (`worker/files.ts:36`). This is documented as
   operator duty, but nothing reports it.
