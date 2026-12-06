# Recall intake audit

This models the desktop recording and its cleanup obligations. The existing
web parts, speech attempts and event logging continue to use the recording
row, its lease and fence, and their existing transaction boundaries.

| State | Finish or signed delivery | Provider recheck | Copy result | Discard | Existing processing |
| --- | --- | --- | --- | --- | --- |
| Open, reserved (no upload ID) | Wake or no-op | Wait, discard at deadline | — | Discard | — |
| Open, upload allocated | Wake | Pending: release and schedule. Ready: seal. Failed: fail. No audio by deadline: discard | — | Discard and queue provider cleanup | — |
| Sealed | Wake on delivery only | Read authoritative media for copy | Joined and queue provider cleanup, retry, or fail | Discard and queue local/provider cleanup | — |
| Joined | No-op | — | Stale worker queues only its own target | Discard and erase audio and speech | Transcribe and log under the existing fence |
| Failed | No-op | — | Stale worker queues only its own target | Discard and erase | Existing retry, subject to audio availability |
| Done | No-op | — | Stale worker queues only its own target | Refuse (edit the event) | Existing event erasure |
| Discarded | No-op | — | Stale worker queues only its own target | Return existing result | — |

Reservation and budget checks serialize with existing starts. Allocation then
locks the reserved row before calling Recall. A replay reads the same upload
ID from the row. The first token can only be returned after the row commits.
If Recall created an upload but the network or database failed before that
ID was recorded, nobody received its token. The provider's one-day media
retention is a backstop for deletion.

The existing worker claim increments the fence. Provider observations and
copy completion require a matching fence and status under the row lock.
A signal updates the open row's activity and due time. Releasing a claim
preserves a wake-up newer than that claim. At eight hours, an unsignalled
open recording waits until the 24-hour check. At 24 hours the worker still
asks the provider before discarding. Temporary API errors retry instead of
asserting that no audio exists.

Each copy reserves a fresh object key under the row lock before writing.
An old key becomes an erasure obligation in the same transaction. Discard
uses the existing file deletion queue, whose tombstone prevents a late
signed upload from recreating erased bytes. A stale copier queues its own
key after completion. Only a fenced commit can attach bytes and queue the
provider copy for deletion. Provider deletion uses an independent durable
obligation, including when the workspace is purged. DELETE is idempotent
and can retry while the upload is still processing.

The model bounds fences and attempts to two, models one recording, and
separates worker claim, provider observation, storage write and DB commit.
Event insertion and the status change are one transaction. Cleanup liveness
depends on workers and providers recovering. The model checks safety,
including rejected stale writes, no resurrection after discard or erasure,
a single event, and preservation of a signal across a worker release.

## Implementation audit

| Writer and lock order | Guard and updates |
| --- | --- |
| Start reservation: schema shared, workspace audio budget, recorder membership shared | Insert by workspace, owner and client ID. A second statement locks that row to allocate an upload; its ID commits before an upload token can be returned. |
| Finish and detail changes: schema shared, recording row, recorder membership shared | Finish wakes only an open Recall row and is a no-op in every later status. Details and notes take the same row lock as logging, and may change until done or discarded. |
| Signed delivery: recording row, then any independent Recall deletion row | Only the matched upload's open recording is made due. A pending erasure can also be woken. The delivery never writes status, metadata or recording ID. |
| Recheck: worker claims with SKIP LOCKED and increments fence, calls Recall, locks recording row | Matches both open and current fence before moving, discarding or releasing. An allocation obtained after the claim causes a new check. An intervening signal survives release. |
| Copy reserve: workspace audio budget, then recording row | Current fence and sealed status required. Save a new random target and charge its bytes to the quota. Queue an older target for erasure. |
| Copy commit: recording row | Fence, sealed status, and target must still match. Update metadata and join in one transaction with the Recall deletion obligation. Failed or stale copies erase only their own target. |
| Discard: schema shared, recording row, recorder membership shared | Done refuses. Discarded is idempotent. Everything under the existing local and speech erasure paths is queued, and the transition queues Recall cleanup. |
| Log: schema shared and recording row | Checks joined and the current fence, then materializes the existing event identity and its notes and transcript before setting done. The failure path rechecks the fence too. |
| Recall cleanup: independent deletion row | An atomic claim advances its retry time. Pending uploads, unavailable provider and refused deletes retain their obligation. Repeat DELETE and a confirmed missing recording are safe. |
| Workspace purge: deleting the recording | Database triggers preserve the local object and Recall deletion obligations without holding the workspace open. |

TLC reached 12,255 distinct states with depth 20. Removing the fence or
discard guard allowed a stale copy to attach. Removing the tombstone guard
allowed storage to reappear after erasure. Removing wake preservation lost a
delivery that arrived between observation and release. Each mutant is
checked with its own configuration.

The Postgres tests drive the REST API and actual worker. They hold a
provider poll across a delivery and a storage write across discard or lease
reclaim. They also cover two concurrent starts, two workers competing for a
copy, one resulting event, a discarded upload completing later, a transient
provider delete refusal, and invalid or old delivery signatures. The model
does not prove provider behavior, scratch or object-store semantics,
parameter validation, or liveness when a provider remains down. The Recall
API does not document an idempotent create key. If its create response is
lost before Retainer stores the provider ID, the unissued upload can be
orphaned without audio. An ambiguous response after Retainer committed
replays the same recording and pending upload.

A second model, `CleanupWake.tla`, checks the cleanup worker's old pending
case. A discarded placeholder that is still `pending` after two days
parks at `due_at = infinity`. Parking compares the claim's due time, so
a signed completion that arrives between the status read and the UPDATE
wins. Webhooks can also wake an already parked row. TLC checked all 12
states and found the lost wake when that guard was removed. Postgres tests
cover both interleavings and the provider allocating a placeholder before
an upstream 502. Each allocation sends the same opaque recording ID in
`retainer_recording_id` metadata. Retainer logs failures to confirm the
allocation with that ID and the region, without logging the token. A
placeholder whose provider ID was lost has no automatic reconciliation and
receives no audio. If a parked upload receives audio and its completion
delivery is missed, Recall's timed media retention is the fallback.

## Companion release audit after Retainer #318

Source baseline: `6da30fd7`. The hosted deploy logged this revision as
shipped in retainer-cloud run 47625308832, and the read-only health endpoint
reported an available database. Local tests use isolated Postgres clones,
fixture Recall and speech services, and fixture storage.

The table above describes the shared row. These additional states and
transitions matter at the API and hosted boundaries:

| State or obligation | Entry and owner | Exit and races |
| --- | --- | --- |
| No recording ID | Companion client ID belongs to the authenticated workspace and recorder | Start reserves the row under the workspace budget lock. Concurrent replays look up that row under the same lock, then serialize on the recording row for provider allocation. |
| Reserved, provider create in flight | Start holds the recording row across the bounded provider call; Lambda #317 invokes a private allocation function in the hosted environment | The token is returned only after storing the provider reference. A rollback can lose the reference to an unused placeholder. A discard or worker claim waits or skips the locked row. |
| Recorder consent | #318 opens a distinct auth pool for Better Auth inside consent work; the recorder grant pins login, person, audience and workspace | Recorder resource bearer validation, transaction membership recheck, revocation, and refresh are separate from provider upload credentials. Existing upload credentials remain independent of account expiry. |
| Open and unleased, leased, or reclaimable | Pending/complete/failed are external observations; only a matching row fence moves the row | A delivery wakes open work and increments `recall_wake`. A normal release and the worker error release both preserve a newer wake. A claimed reservation that acquired an upload ID before apply is checked again. |
| Sealed with no target, a reserved target, or a target owned by an expired lease | The attempt writes its unique object key under the budget and row locks before issuing a signed PUT | Successful copy is fenced by row status, fence and key. A replacement or discard queues the old key. A stale copy cannot attach. The storage tombstone rejects late writes. |
| Joined and still editable | Notes/details writers and the event logger both lock the recording | Edit first and the logger sees it. Log first and PATCH refuses instead of mutating the event. Discard first and the logger cannot create one. Log first and Discard returns the event-deletion path. |
| Discarded replay row | Discard or the expiry worker clears content within the same transaction that transitions the row and queues erasure | No further edit, copy attach, event creation, or new provider allocation. The original ID, ownership, timestamps and provider cleanup reference permit safe replay and erasure. |
| Provider deletion due, claimed, retry-delayed or parked | SQL trigger writes an obligation on join, discard, terminal provider failure or recording deletion during purge | Confirmed missing or terminal upload with a successful/missing media DELETE clears the queue row. Transport failure/refusal retains it. A signed upload delivery wakes parked work and outvotes an in-flight decision to park. |

The discard-versus-copy integration test forces a provider copy to pause
after reserving its target. The baseline retained title, meeting URL,
participants and byte count in the discarded row. Direct GET, repeat DELETE
and create replay exposed the discarded meeting even after audio erasure.
The fix clears Recall meeting content on transition and redacts historical
discarded rows on the API read path. Resume of an old client ID never issues
another upload. Historical rows still need a separate data cleanup if there
is a requirement to erase residual fields already held in Postgres.

Rechecked the server models with the repository TLC runner. The `MutWake`
lost-signal trace is reported by `NoStaleCommit`.

| Model | Result |
| --- | --- |
| RecallIntake | Passed, 12,255 distinct states, depth 20 |
| CleanupWake | Passed, 12 distinct states, depth 5 |
| RecallContent | Passed, 7 distinct states, depth 4 |
| MutDiscardContent | `DiscardRedacts`, depth 3 |
| MutDiscard | `NoStaleCommit`, depth 11 |
| MutFence | `NoStaleCommit`, depth 12 |
| MutTombstone | `NoResurrection`, depth 11 |
| MutWake | `NoStaleCommit`, depth 6 |
| MutCleanupWake | `DeliveryPreserved`, depth 5 |

The separate recording-notes model also passed with 1,792 distinct states,
depth 17. Disabling answer reuse or the fence guard independently violated
`QueuedAnswer` at depth 11. Its guards matter after event and transcript
publication, when Companion #2 can read notes. Discard before logging never
enters that worker's pending state.

The bounded models do not establish vendor durability, deployed S3
conditional-write behavior, or delivery liveness. Normal sound capture,
mixed-channel integrity and the limits of Recall's graceful shutdown belong
to signed-device acceptance. The desktop models and their source traces live
in the Companion repository. Updater install/relaunch belongs to that audit.


`RecallContent` specifies the atomic redaction and event snapshot transitions.
`RecallIntake` checks copy-commit fences and storage races. The Postgres
tests cover the combined behavior through the API, including lookup of
historical rows and expiry through the worker. The older parts intake has
separate discard semantics and still retains some meeting fields on its
replay row.
