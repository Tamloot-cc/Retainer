# Calendar copies and late guest links

The inputs are observations, provider copies, source choices, connection
lifecycle and shared CRM email claims. The only contributor states are
`live` and `frozen`. An entry with a second contributing copy can keep that
copy's public data after the first copy stops contributing.

| Stored state | Meeting key | Provider payload | Member occupancy |
| --- | --- | --- | --- |
| Absent | — | — | None |
| `live` | Required | Required | Entry, unless suppressed or cancelled |
| `frozen` | Required | Required | None |
| `busy`, `private` | Cleared | None | Interval for a blocking item |
| `unmatched` | Retained | None | Legacy busy interval or none |
| `withdrawn` | Optional fence | None | None |
| `cancelled` | Required, authoritative fence | None | None across the shared meeting. A redacted restoration can block time locally |

The database check limits state names. Ingestion supplies the row shapes;
`unmatched` represents a detached source or a legacy release that lost its
CRM match. A downgraded source drops that fence except for an authoritative
cancellation. Rows written by old releases can retain the old
`unmatched` shape until replayed. A suppressed meeting identity never
revives from provider writes. A redacted meeting can revive on a later
public copy without replacing its record ID.

| Before | Qualifying entry | Busy/private payload | Decline, withdrawal, missing from scan | Authoritative cancel | Source off | Source to busy only | Disconnect |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Absent | Live | Busy/private | Withdrawn, or absent if scan found none | Withdrawn | Absent | Absent | Absent |
| Live | Live | Busy/private, redact | Withdrawn | Cancelled if authoritative, else withdrawn | Detached | Busy, redact | Frozen |
| Frozen | Live on reconnect | Busy/private, redact | Withdrawn on reconnect | Cancelled if authoritative | Frozen until observed | Busy, redact | Frozen |
| Busy/private | Live | Busy/private | Withdrawn | Withdrawn | Withdrawn | Busy | Remove busy interval |
| Detached | Live | Busy/private, redact | Withdrawn | Withdrawn | Detached | Busy, redact | Remove busy interval |
| Withdrawn | Live | Busy/private, redact if previously imported | Withdrawn | Withdrawn | Withdrawn | Keep withdrawn, redact history | Withdrawn |
| Cancelled | Live only with same key and authority | Keep cancellation fence, redact and store any restored busy interval | Keep cancellation fence, clear any restored interval | Keep cancellation fence | Cancelled | Keep fence, redact history | Cancelled |

`calendars/provider.ts` locks the calendar row before checking the run
generation, observation and provider update clock. Copy writers and source
changes then take sorted advisory locks for affected meeting keys. Copy,
occupancy and entry projection commit together. `calendars/sources.ts`
closes observations on a choice change in the transaction that changes the
revision. Provider list changes do the same in `reportSources`.
`extension-runtime/connections.ts` fences the connection, freezes live
copies and removes occupancy before reprojecting under the meeting locks.

`replaceParticipants` and `records/write.ts` share the participant
advisory lock. Projection acquires it before replacing links or reading
email claims. A writer adding a unique email acquires it before publishing
the identifier and reads matching unresolved links before commit.
Postgres holds the lock until the transaction commits. Matching uses
canonical live shared entities, and an initial late link never guesses
through ambiguity or deleted-record markers. Redaction and claiming a
participant cannot revive a link deleted by the calendar transaction.
Calendar recordings read the entry defaults from one statement snapshot
at logging time. An already logged recording retains its own event.

The source matrix exposed two transition gaps in the existing code. A
busy-only downgrade discarded busy intervals until the next sync and
retained the hidden copy's historical assertions. The new transaction
retains the intervals and redacts the payload and assertions. Also, an
off-only choice change could leave an open observation that later reported
the old choices as current. Source revisions now close those observations
and the runner restarts a pass when its completion is fenced.

`CalendarCopies.tla` abstracts two simultaneously delivered copies of one
meeting, one unresolved address, and a CRM claim. It splits the copy
transaction into locked reads and atomic publication, and the CRM claim
into a link snapshot and publication. The model bounds each calendar to
three observation tokens and abstracts source revisions and provider clocks
to an ordering fence. It checks monotonic observations, valid copy
shapes, redaction, and both orders of linking. PostgreSQL tests exercise
the real statements, including cancellation, claims queued in both
orders, source modes, two-calendar projection and token fencing.

`MutOrder` allows an earlier token to
overwrite a later observation and violates `OrderSound`. `MutLinkLock`
allows the provider to read before the claim commits and the CRM writer
to miss the unpublished link. Both can commit and leave the guest
unmatched, violating `NoLostLink`.

TLC checked 19,780 distinct states after adding the redacted-restoration transition.
