# Recording notes lifecycle

[The notes spec](../../specs/recording-notes.md) defines the state matrix. A recording takes on notes work once its event and transcript are both ready. Its fence changes on each successful claim. The started fence makes duplicate invocations for one claim a no-op.

| State | Operation | Guard and atomic change |
| --- | --- | --- |
| Off | Log or store late text | Ready transcript and live event with an eligible mapped field, queue notes |
| Pending | Claim | Due and no live lease, advance fence and set lease |
| Pending | Invoke | Same fence, live lease and invocation for this fence absent, mark started |
| Pending, no answer | Reserve | Attempt and workspace quota available, increment and call outside the transaction |
| Pending, no answer | Quota exhausted | Set the next UTC reset as due and release lease |
| Pending, no answer | Call failure | Release and schedule backoff, or fail at the limit or on refusal |
| Pending, no answer | Valid answer | Check fence and lease before persisting the answer and key map |
| Pending, answer saved | Publish | Lock event and recording, recheck access and settings, publish writes and mark ready together |
| Pending | Expiry or worker crash | Another claim advances the fence and can reuse any saved answer |
| Pending | Event deleted or notes disabled | Clear answer and release lease in the deleting or disabling transaction |
| Pending | Recorder's membership lost | Discard any answer prepared with their memory and queue another attempt |
| Any | Audio erased | Preserve notes state and transcript |
| Ready or failed | Any notes invocation | No-op |

The model checks guarded commits, duplicate delivery, cancellation, and recovery using two workers. A provider call interrupted before the answer is saved can be billed even if the next claim calls again. The model tracks committed writes separately from calls to capture that distinction. The database tests exercise the actual publication, the per-workspace quota, and the worker dispatch and API paths.

TLC explored 1,792 distinct states for the checked configuration. Turning
off either the fence check or saved-answer reuse independently produces a
counterexample to the queued-answer invariant.
