# Jobs implementation contract

Status: **built** (#346 onward). The database, HTTP and sandbox interfaces of
[Jobs](jobs.md). PR 1 shipped the fixed-step
path, including a typed model call and a Gmail send for “email me a summary
when a task moves to Done.” PR 2 added the blocking agent call and the Start
card on the same admission and effect contracts.

[Authoring Jobs in Chat, MCP, and CLI](jobs-authoring.md) describes the
shared preparation and browser review flow for new plans and revisions.

Updated on 2026-12-10 for the [Jobs upgrade](jobs-upgrade.md): §1, §2 and
§6 describe the sweep, filters on triggers, the event start, the context
reads, the plan rules, live jobs that follow the active version, the
failing-plan pause and the plan controls as built.

## 1. Storage

Use Drizzle and generated migrations in
[`packages/server`](../../packages/server/src/db/schema.ts). Each table below
has `workspace_id`, RLS, and tenant-qualified foreign keys. UUIDs are
server-generated, counters use `bigint` where they are fences or feed
positions, timestamps use `timestamptz`, and validated structured values use
`jsonb`. IDs and counters returned over JSON are strings where necessary to
preserve precision. The six logical stores in `jobs.md` split versions,
captured transitions, receipts and thread claims into dedicated relations so
Postgres can enforce their identities independently.

| Relation | Columns and invariants |
| --- | --- |
| `job_plans` | `id`, `kind` (`shared`, `one_off`), `status` (`draft`, `active`, `paused`, `archived`), `paused_reason` (`admin`, `failures`), `failed_streak`, `owner_user_id` for one-offs, `active_version_id`, `feed_position`, `feed_error`, `created_by`, `created_at`, `updated_at`. The active version FK includes the plan ID. At most one job ever references a one-off plan. Only a shared plan can be paused. `failed_streak` counts failed runs in a row across the plan's jobs: each failed run of a shared plan (not each attempt) adds one, a settled run resets it, and at five an active plan becomes `paused` with `paused_reason='failures'`. An admin's pause sets `admin`. Resuming clears both. |
| `job_plan_versions` | `id`, `plan_id`, `number`, `name` (1 to 60 characters), `description` (optional), `goal`, `completion_criteria`, `source`, `source_digest`, `sdk_version`, `input_schema`, `intent_steps`, `grant_ceiling`, `limits`, `record_action`, `rules` (`{ stopWhen?, sendGapHours? }`, nullable), `validation` (source and SDK digest, status and result), `consented_by`, `consent_digest`, `consented_at`, `consent_withdrawn_at`, `created_by`, `created_at`, `approved_by`, `approved_at`, `withdrawn_by`, `withdrawn_at`. Unique `(workspace_id, plan_id, number)`. Content is append-only. Approval and withdrawal metadata are written once. |
| `job_triggers` | `id`, `plan_id`, `status` (`enabled`, `disabled`, `blocked`), `mode` (`start`, `wake`), `source_kind` (`record_change`, `record_event`, `schedule`), `source_spec`, `key_mode` (`record`, `occurrence`, null for wake), `after_position` for feed triggers, `next_tick_at`, `due_at` for schedules, `blocked_code` (`cursor_expired`, `invalid_filter`), `created_by`, `created_at`, `updated_at`. `source_spec` holds the parsed source, including a record change's `filter`, an event start's `focus` and a sweep's `records` (§2). The `job_trigger_mode` check allows a `wake` only on `record_event` with no key mode, and a `start` as: a `schedule` in `occurrence` mode, or in `record` mode exactly when its spec has `records`; a `record_change` in either mode; a `record_event` in `record` mode when its spec has `focus`. Source and routing fields are immutable after creation. Replacing a trigger disables it and creates a new ID. |
| `jobs` | `id`, `plan_id`, `plan_kind` (FK includes plan kind), `version_id` (FK includes plan ID), `key_mode`, nullable `focus_record_id`, `input`, `state`, `authority`, `started_by`, `started_at`, `expires_at`, `limits`, `runs_started`, `send_count`, `failure_streak`, `final_due_at`, `final_run_id`, `notes`, `timer_generation`, `timer_at`, `timer_reason`, `next_run_at`, `retry_after`, `urgent_at`, `next_inbox_seq`, `ended_at`, `outcome`, `state_reason`, `failing_since`. A live job has an error exactly when `failing_since` is set, and `state_reason` is then its code. `urgent_at` is set when a prompting delivery joins the inbox (§2) and cleared at claim. A shared plan's job changes `version_id`, `authority`, `limits` and `expires_at` when it moves to the active version (§4). A partial unique index on `(workspace_id, plan_id, focus_record_id)` covers record-mode jobs in `running`, `waiting`, `needs_you`. A second partial unique index on `(workspace_id, plan_id)` covers all one-off jobs. Record mode requires a focus. `timer_at` and `timer_reason` are paired. |
| `job_trigger_occurrences` | `id`, `plan_id`, `version_id` (FK includes plan ID), `trigger_id` (FK includes plan ID), `focus_record_id`, `key_mode`, nullable `event_id`, `cause`, `cause_depth`, `captured_at`, `routed_at`. Immutable qualified transition captured under the approved version, or one linked record of an event that a start trigger captured, with the event in `event_id`. Index unrouted rows by `(workspace_id, captured_at, id)`. |
| `job_delivery_receipts` | `id`, `plan_id`, `source_kind`, `source_scope`, `source_id`, `request_hash`, `approval_credential_ref`, `disposition`, nullable `result_job_id`, nullable `result_action_id`, `accepted_at`. Unique `(workspace_id, plan_id, source_kind, source_scope, source_id)`. `disposition` is `started`, `delivered`, `ignored` or `active_job_conflict`. A receipt exists independently of its inbox recipients. |
| `job_inbox` | `id`, `plan_id`, `job_id`, `receipt_id`, per-job `seq`, `kind`, `payload`, `cause`, `cause_depth`, `received_at`, nullable `run_id`, nullable `handled_at`. Unique `(workspace_id, job_id, seq)` and `(workspace_id, job_id, receipt_id)`. Tenant FKs from `(workspace_id, plan_id, job_id)` and `(workspace_id, plan_id, receipt_id)` prove the plan match. `(workspace_id, job_id, run_id)` links a batch. `handled_at` requires a run. |
| `job_runs` | `id` (also the batch ID), `job_id`, `number`, `version_id` (the plan version the run used), `state` (`leased`, `retry_due`, `settled`, `failed`, `fenced`), `attempt`, `fence`, `lease_until`, `effects_until`, `retry_until`, `available_at`, `claimed_at`, `finished_at`, `final_reason` (`time_limit`, `run_limit`, null), `timer_at_claim`, `timer_reason_at_claim`, `notes_at_claim`, `focus_at_claim`, `cause`, `cause_depth`, `reported_ending`, `report_hash`, `settlement_result`, `log_line`, `changed`, `failure_code`. Unique `(workspace_id, job_id, number)` and one partial unique open run (`leased`, `retry_due`) per job. `running` on the job means work is due or leased. The run row distinguishes the two. |
| `job_actions` | `id`, `job_id`, `first_run_id`, `intent_key`, `kind` (`record_write`, `model`, `tool`, `agent_call`), `operation`, `request_hash`, `request`, `resolved_input`, `account_binding`, `status` (`pending`, `done`, `failed`, `unknown`), `effect_class`, `dispatch_nonce`, `dispatch_state` (`reserved`, `submitted`), `dispatch_at`, `extension_job_id`, `provider_idempotency_key`, `provider_draft_id`, `provider_message_id`, `provider_thread_id`, `result`, `error_code`, `retry_of`, `created_by`, `created_at`, `finished_at`. Unique `(workspace_id, job_id, intent_key)` and unique non-null `extension_job_id`. One authorized replacement per original action row. `agent_call` is written starting in PR 2. A send a plan rule refused is `failed` with `error_code` `stop_rule` or `send_gap` and `dispatch_state` `reserved`. It charges no send, and a later admission of the same intent key reuses the row. `records.remember` is a `record_write`. |
| `job_threads` | `provider`, `account_id`, `provider_thread_id`, `job_id`, `first_action_id`, `created_at`. Unique `(workspace_id, provider, account_id, provider_thread_id)`. `account_id` is the member's connection, or the installation of a workspace-connected extension. A live job's claim cannot be taken. Once its job has ended, the claim passes to the next job that sends in the thread, and until then a message in the thread is routed as a new message (§2). Key by connected account, never by the CRM thread group. |
| `job_sweeps` | `id`, `plan_id`, `trigger_id` (FK includes plan ID, cascades), `tick_at`, `cursor` (the last record ID read), `matched`, `started`, `skipped_live`, `skipped_stop`, `skipped_reentry`, `capped`, `started_at`, nullable `finished_at`. Unique `(workspace_id, plan_id, trigger_id, tick_at)`. One row per sweep tick. Counts are non-negative and add up across pages. Index open rows by `(workspace_id, started_at)`. |

Use `job_questions` with `id`, `job_id`, nullable `record_id`,
`recipient_user_id`, `question`, `options`, `answer`, `answered_by`,
`created_at`, and `closed_at`. A partial unique index permits one open
question per job. Extend the
[Review read](../../packages/server/src/reads/review.ts) with a paginated
`jobQuestions` slice filtered to its recipient. Store one current timer on
`jobs` and one log line on each completed `job_runs` row. Index due jobs,
leases, schedules, focus lookups, unclaimed inbox rows and history pages.
Expose due workspace IDs only to the executor discovery role, following
[Retainer's tenant and executor rules](../../ARCHITECTURE.md#7-tenancy-and-auth).
`retainer_jobs_due` also returns a workspace with an open sweep of an active
plan.

Version limits require `{ maxRuns, maxDays, maxSends }` as integers. Runs
and days are positive and sends may be zero. `expires_at` is Start time
plus `maxDays` elapsed days. Optional `runSeconds` defaults to 120 and is
bounded by 600 seconds. A grant ceiling lists operation/object pairs, model
permission, an optional `calendar: true` (the calendar read, below), an
optional `calls: { agentId, numberId }` (phone calls, below), and allowed
tool contracts. Its optional `triggerMember` lists
the user ID and exact account bindings for automatic starts. The author
gives only the user ID: preparing the version fills in that member's
connected accounts, replacing any the payload carried. Consent compares the
accounts by installation, connection, owner and generation, not by release
or provider name, so an extension upgrade does not block it; a changed
account refuses consent with `409 job_account_changed`. Account bindings
no longer record the release, so the approval proofs of a one-off Start and
a record action survive an upgrade too. `intent_steps`
is a map from step name to the allowed operation and scope. The grant's
record operations are `records.get`, `records.query`, `records.upsert`,
`records.patch` and `records.remember`. Optional `rules` holds `stopWhen`, a
`{ objectTypeId, filter }` whose filter is the `records.query` filter keyed
by field key, and `sendGapHours`, an integer from 1 to 720. A version with
a `stopWhen` that does not compile against the schema is refused with
`422 invalid_filter`. These fields and the normalized input schema are
covered by the version review digest.

Keep identity rows for the lifetime of the job or plan, including terminal
jobs. Pruning verbose traces must preserve receipt IDs, thread claims, action
keys, hashes and outcomes. Account erasure and workspace purge must handle the
new relations through the existing lifecycle. Store record/event references
instead of copied evidence in deliveries. No credentials, provider secrets or
raw bearer tokens are stored in these tables.

A scheduled one-off stores the paired `start_at` and `start_zone` on its
draft and job. Immediate work leaves both null. `started_at` records when
Start was accepted. Scheduled `expires_at` is `start_at + maxDays × 24h`.
`missed_start_acknowledged_at` records the owner's decision to clear the
attention item and leaves the job in history.

## 2. Admission and routing

### Source identities

Receipt identity, live record-job identity and thread ownership solve three
separate problems. A receipt collision returns its saved disposition. A
client-supplied key with a different canonical request hash fails with
`409 idempotency_conflict`. Use
[`requestHash`](../../packages/server/src/idempotency.ts) after schema parsing
and before any dynamic lookup. Canonical request envelopes include the
route's target ID, version precondition and parsed body. Recheck the caller's
current right to see the saved result before returning it. Insert a receipt
after validating credential and input. Commit a manual active-job conflict as
a receipt, then return the HTTP conflict outside the transaction.

| Source | `source_scope` | `source_id` |
| --- | --- | --- |
| Manual start | authenticated user ID | `Idempotency-Key` |
| Captured record change or event start | `job_trigger_occurrences` | occurrence ID |
| Record event | `record_changes` | feed position |
| Gmail message | `gmail/<connectionId>` | provider message ID |
| Schedule | trigger ID | scheduled UTC instant, before jitter |
| Sweep start | trigger ID | `<scheduled UTC instant>/<focus record ID>` |
| Timer | job ID | timer generation, incremented when replaced or cleared |
| Question answer | job ID | question ID |
| Person's note | job ID and authenticated user ID | `Idempotency-Key` |
| Authorized resend | job ID and authenticated user ID | `Idempotency-Key` |
| Time limit | job ID | `expiry` |

One admitted source per plan produces a receipt and all its inbox rows in one
transaction, including the start or selection of the job. The dispatcher
marks a captured occurrence routed in that transaction. A scheduled
admission advances the trigger in the same transaction. A sweep's tick
inserts its `job_sweeps` row in that transaction instead of a receipt, and
each sweep page commits its starts' receipts, jobs and inbox rows with the
row's cursor and counts. Generic record-event
feed advancement commits with routing and receipts. Direct answers, notes,
timers and starts write their inbox rows in their originating transaction.

### Inbound call occurrences

An `inbound_call` trigger uses its own `record_changes` receipts by feed
position. Capture commits the receipt, occurrence and cursor together.
The occurrence dispatcher writes a second receipt under
`job_trigger_occurrences` and admits one Start or event delivery to the
contact's record-keyed job. The original customer link survives merges by
identity. Dispatch fails closed if the link is replaced, the call is
settled for its originating job, or the reviewed rule is no longer
eligible. See [Automations §7](automations.md#7-incoming-calls-with-follow-up).

### Trigger inputs and precedence

- `record_change` matches a resolved object ID and `create` or `update`.
  It may require one field key and one `enteredValue` for a scalar field.
  Match `before != enteredValue && after == enteredValue` against the committed
  change, with the field's normalized value and an explicit absent value.
  [`ChangeCollector`](../../packages/server/src/changes/collect.ts) to compare
  its existing before and after snapshots and insert `job_trigger_occurrences`
  in the CRM write transaction before acquiring the change counter. Match
  visible objects and keys only. Capture one occurrence per plan and net
  record change, taking the smallest matching trigger ID for provenance when
  several overlap. Hold the workspace's jobs configuration lock shared
  before acquiring record locks and through capture. Approval, withdrawal
  and trigger edits take that same lock exclusively. This orders capture
  against configuration changes without taking plan row locks from the
  collector after job locks. Persist the
  occurrence ID, canonical focus, cause, key mode and version ID. Keep raw
  before/after values in the collector. `Done → Open → Done` in separate
  commits yields two qualifying occurrences even if both are drained later.
  Multiple edits in one transaction produce its net change. Ignore merge
  side effects for start triggers. An optional `filter` on the record is
  checked when the dispatcher routes the occurrence, against the record as
  it is then. A record that does not match gets an ignored receipt.
- `record_event` matches a new event of a configured visible event type and
  its canonical focus links: its participants and the records it is about.
  A `wake` trigger only delivers. A `start` trigger needs
  `focus: { objectTypeId, filter? }` and key mode `record`. Gmail ingress
  below handles Gmail events so the generic feed routes each message once.
  Snapshot recipients from the source and sort job IDs before locking them.
- `schedule` without `records` is occurrence-only and has no focus. Use
  five-field cron and
  the workspace IANA time zone via
  [the Job cron helpers](../../packages/server/src/job-runtime/cron.ts).
  Store the unjittered tick and its due time separately. Choose a stable
  0–59 second offset from trigger ID and tick. Select only the latest elapsed
  tick after an outage, and wait for that tick's due time if necessary. A
  zone change recomputes the next tick from the change time.
- `schedule` with `records: { objectTypeId, filter?, focusField?, reenter,
  maxStarts? }` is a sweep, always in `record` mode. The tick opens a
  `job_sweeps` row, unique per trigger and tick. Each worker pass reads up
  to five pages of 200 matching records, ordered by ID after the row's
  cursor, one page per transaction. A page takes the schema lock, the sweep
  row (`skip locked`), the trigger member's authority locks and the shared
  Jobs configuration lock, then the focus record locks in ID order, then
  the plan routing lock. `focusField` must name a `many_to_one` relation to
  a visible type, and a record with it empty starts nothing. Each distinct
  focus with an existing sweep receipt is passed over. Otherwise it is
  counted as `skipped_live` (a live record job of the plan, which is not
  woken), `skipped_stop` (the stop rule matches), `skipped_reentry`
  (`reenter` is `never`, or `{ afterDays }` and a job of the plan on it
  ended within that many days) or `capped` (`maxStarts`, 100 by default and
  1,000 at most, or 1,000 live jobs of the plan), or else started. A start
  is a record-mode job with the trigger member's authority and a `start`
  delivery. A short page closes the row. A paused plan holds its open sweep.
  A disabled trigger, an inactive plan, or a member or account that cannot
  act closes it with nothing started. `retainer_jobs_due` returns a
  workspace with an open sweep of an active plan.
- **Filters.** A trigger's `filter`, an event start's `focus.filter` and a
  sweep's `records.filter` are the `records.query` filter keyed by field
  key. The object must be a visible record type, not an event type. The
  filter is compiled and planned when the trigger is saved, and a filter
  that does not fit returns `422 invalid_filter`. A filter that stops
  fitting the schema later sets the trigger `blocked` with `blocked_code`
  `invalid_filter` the next time it is evaluated.

For generic record-event wake triggers, initialize the plan cursor and each
activation boundary at the committed feed head. Scan bounded pages per plan
and evaluate all its eligible
triggers against a source together. A cursor behind the retained floor blocks
feed triggers with `cursor_expired`. An admin can replace them to begin at the
current head. This preserves the distinction between a missed occurrence and
one observed on the feed.

Resolve an existing thread owner first. If the job is live, route only to
that job as a `reply`. Every other inbound message, including one in a
thread whose owner has ended (linked to that owner's focus record) and one
in a thread a colleague started, goes to each plan with an enabled event
trigger on its type, in plan-ID order, through `routeJobEvent`
(`job-runtime/events.ts`). Under the plan routing lock it resolves the
linked records to their merge survivors. If any has a live job of the plan,
every such job gets an `event` delivery under one receipt. Otherwise, if the
plan has an enabled start trigger on the event type under an approved,
unwithdrawn active version (the lowest trigger ID when several match), it
inserts one `job_trigger_occurrences` row with `event_id` for each linked
record of the trigger's focus object and saves a `started` receipt for the
event. The dispatcher then routes each occurrence like a captured record
change, and its `start` payload carries `eventId`. With neither, the event
gets an ignored receipt. A plan's own cause, or a cause chain at eight hops,
starts nothing. For a
captured transition, the dispatcher uses the saved version even if a newer
version is now active. Disabling capture preserves occurrences already
committed. A withdrawn version or deleted focus produces an ignored receipt.
An archived plan can route a captured occurrence to an existing record job.
If admission would create a new job, record an ignored receipt.
Resolve a merged focus to its survivor under record locks. All enabled
record-change start triggers of a plan must use the same key mode. In record
mode an automatic start joins an existing job and keeps
its authority. A sweep skips it instead. Before an automatic start creates a
job, it records an ignored receipt if the trigger's filter does not match,
if the plan's `stopWhen` matches the focus, or if the plan already has
1,000 live jobs. A job whose trigger member or account cannot act is created
waiting, with the error `job_authority_lost`. A manual start on the same plan and
canonical focus returns `409 job_already_live` with the visible job ID and starter. A manual or bulk
start on a focus that matches `stopWhen` returns `409 job_stop_rule` with
the record ID. Neither is capped by the live-job limit. Occurrence jobs
may overlap. Two independently authored one-off plans are distinct. Retry a
one-off Start against the same plan and version. A start trigger cannot choose
an account from the event payload.

Validate external event and human control inputs through separate admission
paths. An email can only create a reply or event delivery. Start, note,
answer, retry and Stop require an authenticated person with the relevant
authority even when a message asks the job to take one of those actions.

Gmail ingress uses the connected mailbox, provider message ID and provider
thread ID in [`gmail_deliveries`](../../packages/server/src/sources/gmail.ts).
The import path must check an owned thread at its header qualification step,
using the provider thread ID and the already admitted connection. A reply
from an unmatched sender can then be admitted on that thread even when the
current participant matcher would skip it. The final import must recheck the
claim and write the receipt and inbox with the evidence reference. Store the
message under that owned thread and link to its live focus if the ordinary
participant match is empty. Keep the existing mailbox eligibility and consent
checks. The first insertion of the mailbox delivery row and any Jobs
receipt and inbox rows commit together. The delivery key `(workspace_id,
connection_id, provider_message_id)` records the observation even when it
wakes no job. An existing row marks the observation as already processed,
including for messages imported before Jobs.
For Gmail event triggers, enabled state at import determines
eligibility. Every inbound message counts, not only the first of a thread.
Use the provider's inbound/sent metadata and the ledger's outbound
message IDs to suppress self-generated wakes. The owned-thread check and
unowned-thread fan-out must share the mailbox/thread lock with thread claiming.
The Gmail send adapter must reserve the provider thread before releasing a
send for dispatch (§5).

Carry the inbox sources' cause IDs and maximum depth into the batch. CRM
writes and queued tools inherit that cause, append the plan ID and increment
depth. Filter a plan's own cause before starting or waking it and stop at
the existing eight-hop ceiling. Keep the plan ID distinct from installation
IDs. Use the [change collector's cause path](../../packages/server/src/changes/collect.ts)
as the reference for adding the job caller.

A reply, event, answer, note or `action_retry` delivery, and a `start` that
a person made (no `triggerId`) or an event made (`eventId`), is prompting.
Appending one sets the job's `urgent_at` if unset. Claims order by
`urgent_at` first (nulls last), then by due time. A run whose batch holds a
prompting delivery is exempt from the send gap (§5).

## 3. Claim, settle and close

A **run** is one stable claimed batch and counts once against `maxRuns`.
An **attempt** is a fresh sandbox execution of that batch under a new fence.
Assign every inbox row waiting at first claim to `job_runs.id` in inbox
sequence order, snapshot notes, timer and focus, increment `runs_started`,
and store its lease in the same transaction. A competing claim returns no
work. A run has at most three attempts, including recovery after a failure,
expired lease, authority loss or record merge. Recovery keeps the same run
and batch under a new fence until its cutoff. New
inbox rows remain unclaimed. Exhausting attempts closes this run as failed
and increments the consecutive failed-run count once. Clear its inbox
assignments for a subsequent run, keeping the original inbox IDs. Mark a
successful run's rows handled, including a successful `finish` that leaves
newer rows waiting.

| Transition | Commit under the job lock |
| --- | --- |
| Delivery | Insert receipt and inbox rows. Move `next_run_at` up to now subject to `retry_after`, so a burst after a failed run is one try. |
| Scheduled first claim | For a zero-run job with a reviewed start, the lease insertion samples the database clock after validation under the job lock. The instant must be in `[start_at, start_at + 60 minutes)` and sets `claimed_at` and the ordinary lease deadlines. Delivery keeps its regular inbox and queue rules. |
| Missed start | At closing or later, expire a live scheduled job with zero runs, including one with an error. Record `missed_start`. The inbox remains as history and no expiry delivery or final run is created. |
| Due timer | If the generation still matches, insert a timer delivery containing the scheduled time and reason and clear the timer. If a lease is active the timer delivery waits. |
| `wait` | Save notes, log, change indication and any new timer. Leaving `next` absent preserves an existing timer. If work is due make the next run due now. Otherwise set `needs_you` if an earlier question is still open or `waiting` if there is none. |
| `ask` | Replace the open question addressed to the pinned member, then save the same fields as `wait`. With no next timer specified, preserve a valid timer or use the fault-fallback delay, clamped to the job's expiry. New work can wake a `needs_you` job before the answer. |
| `finish` | Save notes, log and outcome. Set `done` and close the question and timer only if no unclaimed delivery exists. Otherwise leave the job live and due now. |
| Answer | Verify the open question and its recipient, close it, save the answer and deliver it atomically. A duplicate answer with the same value returns its receipt. A different answer gets `409 question_closed`. |
| Version move | At a claim that would create a new run (no open run), if the plan is shared and its active version is approved, unwithdrawn and differs from the job's, set `version_id`, the re-derived `authority` and `limits`, and `expires_at` from `started_at` and the new `maxDays` unless a final run is due (§4). Lock both the old and the new accounts' authority before the configuration lock. If the active version or the principal changed since that read, return no work. A recovered attempt keeps its run's `version_id`. |
| Stop by rule | After any version move, if the run's version has `stopWhen` and the focus matches it, close the job `stopped` with `stop_rule` and lease nothing. At settlement, a run that does not end the job `done` or `expired` ends it `stopped` with `stop_rule` when the focus matches. |
| Failed run | Preserve committed effects and discard uncommitted notes, question and ending. Return the run's unhandled inbox rows. Keep the job `waiting`, or `needs_you` with an open question, and keep its timer. Set `state_reason`, `failing_since` if unset, and increment `failure_streak` (n). Set `next_run_at` to 5 × 2ⁿ⁻¹ minutes from now, at most 6 hours and clamped to expiry, and `retry_after` to 2ⁿ⁻¹ minutes, at most 15. If a delivery or a newer active version arrived during the run, `next_run_at` is `retry_after`. The run does not count toward `maxRuns`. If n is 1 on a shared plan, increment `job_plans.failed_streak`, pausing an active plan at five. A settled run clears the error, the streak and both times, and resets the plan's streak. |
| Live authority lost | Fence the active attempt and return its inbox rows. Keep the job `waiting` or `needs_you` with `state_reason` `job_authority_lost`, leave `failure_streak` alone and set `next_run_at` to 15 minutes from now. A claim checks again and starts nothing until access is back. If nothing is waiting then, the claim clears the error. In the final window the job expires instead. |
| Version activated or voice repinned | For the plan's idle jobs with an error, set `next_run_at` to now and clear `retry_after`. |
| Retry | Require an error, no active run, time left, a start that was not missed and live pinned authority. Set `next_run_at` to now and clear `retry_after`. Keep the error and the streak. |
| Stop or record deletion | Set `stopped`, fence the open attempt, close the question, clear the timer and keep unprocessed inbox rows as history. A later delivery cannot reopen it. |
| Merge | Move jobs onto the canonical survivor under the record locks. If both records have a live record-mode job for one plan, stop the incoming one with `focus_merged_into_active_job`. Occurrence jobs move independently. Fence a moved job's active batch and refresh its focus snapshot. If an attempt remains, re-lease it under its same run ID. |
| Expiry | At `expires_at`, fence pre-expiry attempts and close their run rows. If the job has a run left, make one final batch due with an expiry delivery. Release any abandoned batch's unhandled rows for it. A run is also final when its first claim spends the last run slot. A final run gets one bounded execution window, including any recovery, and may send within the same grant and budget. Only the time-limit final run may execute past `expires_at`. Deliveries may still arrive while it runs. `finish` with a clear inbox becomes `done`. Any other outcome, failure, or newer unhandled work becomes `expired`. A job with no slot left expires directly at the time limit. If the final run for the run limit fails, it gives its slot back and the job tries again. |

A `wait` or `ask` may carry an absolute RFC 3339 `at` or a relative
`delayMs`, plus a reason. Validate at the call, normalize against server
clock, and persist that absolute instant on settlement. It must be at least
60 seconds from validation and at most `expires_at`. The validation route
returns a proof covering the normalized ending, fence and validation time.
Settlement checks the same bounds against that time for a matching proof.
Without a proof, it validates against the settlement clock. A timer that
becomes due between validation and settlement is admitted on the next due pass.
A fallback timer and any existing timer at `expires_at` converge with the
single expiry decision. Final runs cannot schedule a later timer or question.
Jobs use a 120-second default and a 600-second maximum. The runner reserves
one fifth of the remaining time to report, capped at two seconds. Each
attempt gets a lease and an execution
window at claim. `retry_until` is the job expiry for an ordinary run. For the
time-limit final run it is the first claim time plus `runSeconds` and
reporting grace. Recovery cannot extend that final window. The scheduler
closes unclaimed final work after the same window measured from when it
became due. Clip each attempt's `effects_until` to the applicable cutoff and
lease minus reporting grace. The executor can settle through the lease while
its fence is current. Stop and expiry supersede a report in that grace
period. See [Job runtime limits](../../packages/shared/src/job-runtime.ts)
and [lease admission](../../packages/server/src/job-runtime/engine.ts).

### Locking and workers

Use short `inWorkspace` transactions. Where applicable acquire the workspace
schema lock, member grant and extension locks, and the workspace's jobs
configuration lock before canonical record locks. Then take
plan/version/trigger, thread and job locks, followed by run, review and
action locks. Lock sets in sorted ID/key order
within each class. Read candidates optimistically and re-read all mutable
conditions under locks. If candidates change and require an earlier lock,
restart the transaction with the updated set. In particular CRM effects must
acquire their record locks before locking the job and checking the fence.
Merge/delete must invoke the jobs lifecycle in the same record transaction.
Schema and extension admission must precede the job lock. The change counter
remains the last lock in a record write. Feed consumers read it without
taking its lock. Gmail import holds the exclusive schema lock while it takes
the mailbox thread lock and writes evidence, as described in §8. Invoke lifecycle hooks at both
[merge](../../packages/server/src/records/merge.ts) and
[delete](../../packages/server/src/records/write.ts) sites.

Use bounded `SKIP LOCKED` claims, a per-workspace claim lock for the
concurrency cap (`RETAINER_JOBS_CONCURRENCY` live leases, 1 to 32, four by
default), and rotate across due workspaces. Candidates order by `urgent_at`
first, then by when their work became due. The jobs executor needs adapters
in Compose and Lambda, with a minute-scale due pass for timers and
schedules. Code, model calls, agent calls and provider I/O all execute
outside database transactions. Claim/recovery, Stop, retry, timer, expiry,
delivery and settlement must agree on the same job lock and fence. The worker
only publishes a trace or ending for its own current attempt. An exact
settlement retry returns the already committed result. Compare the report
hash stored with the settled fence and reject a different or stale report.

## 4. Live authority

The job's `authority` stores `basis` (`member` or `shared_plan`),
`principalUserId`, `questionRecipientUserId`, `scopes`, allowed record/object
operations, model allowance, approved tool contracts, and their account
bindings. A binding identifies provider, installation, connection, owner and
connection generation. A tool contract includes registration and function ID,
effect class and input/output schema digests. Snapshot the approved limits
onto the job at Start, and again when it moves to a new version. Start
accepts input and a version precondition. The
server determines the actor, member, account, scopes and budget.

- **One-off Start.** An authenticated person starts a version of their own
  one-off plan. That request approves the exact validated version and the
  authority review the person saw. Prepare returns a proof signed over the
  authenticated credential reference, plan version and review digest,
  canonical focus, input hash, accounts and limits. Bind the approval and
  durable request key to that credential reference at Start. The reference
  is a non-secret session/login ID or credential fingerprint. A repeat by
  the same authorized caller and credential returns the durable receipt,
  including after the job ends. The effective grant is bounded by what
  that person can do in chat, including approved member sends. An API key
  with no authenticated member identity cannot grant a member mailbox.
- **Shared approval.** A human admin approves a validated version. A
  version naming a trigger account records that member's consent to the
  exact version, tool and account binding. The member must grant their
  consent using their own credential. An admin may grant their own consent
  the same way. Manual starts use the starter for questions and their own
  eligible connection for sends, intersected with the version ceiling.
  Automatic starts use the named consenting member for both. Workspace tool
  grants still need a live installation. Approval survives later changes to
  the approver's role. A triggered start with lost authority records
  the job and its delivery with the error `job_authority_lost`, so it can be
  inspected and resumes once access is back.
- **Live cap.** At claim and on every read, model call, tool call or write,
  intersect the frozen ceiling with current membership/role, version and
  consent, installation and tool contract, and exact connected-account
  authorization. Never switch to a different connection or grow the
  ceiling between version moves. A move to a newly approved version (below)
  is the one place the ceiling changes, and only to what an admin approved.
  Check the applicable schema/record visibility. The run uses an
  `agent` actor derived from the job credential and records the human
  principal as separate provenance. Existing record APIs still enforce
  assertions and write rules. The job runs in workspace scope with no
  personal-memory access.
- **Revocation.** Withdrawal prevents new effects on that version. Archive
  closes admission to new jobs and disables triggers. Use a shared admission lock
  against both member role changes and deletion. Follow the lock
  taken by [`lockMembershipChanges`](../../packages/server/src/workspaces/leaving.ts)
  and the current role lookup in
  [`agentCaller`](../../packages/server/src/agent-runtime/access.ts).
  Use live installation and connection generation admission as in
  [`admitRun`](../../packages/server/src/extension-runtime/admission.ts),
  including the provider's Gmail compose permission. Hold the locks through
  the operation's admission commit. Lost access bars new effects immediately
  and puts the error on the job at the first observation. Commit that fence before
  returning an admission error, even if the attempted CRM write needs to
  roll back. An admitted provider
  attempt can still report its own outcome. A reconnect with a new
  generation leaves the old grant revoked.

A shared plan's live jobs follow its active version. At a claim that
starts a new run, a job whose version is not the active one moves to it
(§3). The new `authority` keeps the basis, principal and question recipient
and takes the version's record grants, model allowance and tools. A job a
trigger started takes the version's `triggerMember` accounts when that
member is the job's principal. Any other job keeps its bound accounts whose
registration the version still grants. If a granted tool then has no
account, the job gets the error `job_authority_lost`. If the job's member
has not approved a version that needs their approval, it gets
`job_version_refused`, handled the same way. Spent runs and
sends stay spent. The approval review returns `liveJobs`, the number of live
jobs that will continue on the version. One-off plans never move. A
withdrawn version with no successor bars new effects as before.

A signed job token binds workspace, job, run, fence, audience and expiry.
It grants the jobs runtime routes only. Authentication is an early check and
`admitJob` rechecks the token and its live grant in the operation's own
transaction. Privileged settlement uses the executor credential and the
same fence. An extension queue item carries the parent action and fence.
It must check the same gate immediately before external dispatch, even if
its own extension lease remains valid. PR 2 binds the nested agent turn to
the parent job, batch, action and fence, with the same checks on every tool
call. See [Job task admission](../../packages/server/src/agent-runtime/job-tasks.ts),
[tool queue admission](../../packages/server/src/extension-runtime/queue.ts)
and [agent turn admission](../../packages/server/src/agent-runtime/turns.ts).

## 5. Stable intent and effect settlement

Every write, external tool, model call and agent call has an intent supplied
through the sandbox SDK. Reads use fresh data. An intent consists of a
validated `step` (a named step in the version), an `item` (a stable delivery,
entity or reminder ID), and a scope. Keys are canonical encodings of
`["batch", runId, step, item]` or `["job", step, item]`, unique within the job.
They cannot contain a lease fence, an invocation position, a timestamp read
from the clock, or fresh randomness. `step` is 1–64 ASCII letters, digits,
underscores or hyphens. `item` is a nonempty string of at most 160 bytes.
The host derives the batch ID and validates the declared scope and step.

Use batch scope for work that can repeat in later batches. Use job scope
for a business effect that must survive a new batch, including an external
send keyed to the triggering delivery or a stable reminder slot. External
send steps in PR 1 require job scope. A job's second reminder can use the
next explicit slot, while a retry of the first uses its original slot. Code
iterating over deliveries uses the delivery ID as `item`. Reordering or
inserting iterations cannot change another item's identity. In PR 2 the
agent call itself uses batch scope. Nested external tools use the same job
intent namespace, through slots supplied by code or the host from stable
job inputs. An agent may select a slot, and cannot mint a new slot to
bypass an unresolved send. Recovery exposes outcomes from all attempts and
prior batches, including actions whose enclosing run failed.

An insert binds the key to `kind`, stable operation ID, normalized typed
input hash, and pinned account identity. For Gmail, resolve person IDs to
addresses and reply references to provider IDs on first admission. Persist
the validated request and resolved envelope under the action's original
hash. A retry compares the original request and binding, and reuses the
saved envelope. A contact edit cannot redirect an admitted send. Reusing a
key with different input or binding returns `409 intent_conflict` even if
the first action failed. A matching lookup returns the current status and
saved result with no additional charge. A replayed model request can return
its typed result without another provider call. A completed PR 2 agent
answer is reusable only for the same batch, intent and input hash.

1. **Admit.** While holding live authority and the job lock, insert the
   pending action and reserve its budget. For a send of a job with a focus
   and version rules, first check `stopWhen` against the focus, then take
   the plan-and-focus advisory lock (21439) and, unless the run's batch
   holds a prompting delivery (§2), compare the plan's last Pending, Done or
   Unknown send to that focus, in any job, with `sendGapHours`. A refusal
   inserts (or reuses) the row as `failed` with `error_code` `stop_rule` or
   `send_gap`, charges nothing and never dispatches. Otherwise, for a send,
   increment `send_count` in this commit. Reject before insertion if the
   ceiling is reached.
   Model calls also use the existing model proxy's quota. Distinct keys
   racing for the last slot can admit at most one action. A send reservation
   counts even when its outcome is Failed or Unknown, so the limit bounds
   attempts. A rule refusal is the exception: it is not an attempt.
2. **Dispatch.** CRM writes commit with their action outcome inside the
   ordinary record write transaction. A queued tool commits its extension
   job ID with the action reservation. Reuse the extension queue with dedupe
   key `job-action:<id>`, a job-specific parent check and an adapter
   for each permitted external effect. Before a provider handoff, take the
   job and action locks, recheck authority, and compare-and-set `reserved`
   to `submitted` with a unique nonce and time. Commit before the network
   call. Polling, retries and background workers see the same action. A
   current attempt can pick up a previously reserved row. A submitted row
   requires provider reconciliation or the idempotency guarantee in rule 4.
   Recovery can rebind an unsubmitted queued tool to the current parent
   fence in the same transaction that checks its reservation. The old child
   token then fails admission. A committed submission keeps its original
   nonce for trusted outcome reports.
3. **Record.** A trusted adapter may settle only its submitted action and
   dispatch nonce, including after the parent is fenced. Done means the
   provider accepted, Failed means definitive rejection or proven no
   handoff, and Unknown means the effect could have happened. Store result
   and provider identity with the transition. Duplicate acknowledgments are
   harmless. Late evidence can resolve Unknown on the original row. It cannot
   settle the job, modify its notes or admit new effects.
4. **Recover.** A lost submitted attempt becomes Unknown unless provider
   evidence resolves it. An adapter can dispatch again automatically only
   when its provider guarantees idempotency on the exact saved key and
   payload, and the new dispatch passes live admission. An ambiguous
   non-idempotent send stays blocked. A human can authorize one replacement
   linked to the original Unknown action via the route in §6. That route
   atomically records a new reserved action, charges a send slot and delivers
   `action_retry` with the replacement action ID. The replacement uses the
   same input, account and an internal key `['retry', originalActionId]`.
   The next live run may dispatch it by ID through the live authority gate.
   It requires a live job on the original grant. The route requires the
   person's explicit acknowledgment that the first send may have happened.
   Evidence received before replacement dispatch cancels it if it establishes
   that the original send happened. Dispatch and that evidence serialize on
   the same job and action locks.

### Gmail in PR 1

Use `gmail_send_email` and the existing
[compose preparation and outbox](../../packages/server/src/api/routes/gmail.ts).
The current outbox keys by extension job and returns message and thread IDs.
Use the parent job's ledger for authority and intent identity.
Persist the draft ID before the send boundary, record the draft's exact
provider thread as the job's claim, and validate the binding and reserved
owner again before marking `submitted`. For a reply, refuse a thread owned by
another live job before creating the draft. A thread whose owner has ended
passes to this job when it claims it. For a new thread, validate that the
provider's draft identifies the thread on which it will send. The adapter
must fail closed before sending if it cannot establish that identity. Commit
thread claim and send admission before network handoff so a concurrent import
can find the owner. Draft creation itself needs live admission under the
same action. A lost draft-creation acknowledgment can leave an unsent draft.
Only the persisted draft ID can reach the send handoff. A missing draft after
handoff is Unknown until Gmail
provides affirmative evidence. Keep provider retries on the saved draft and
subject to rule 4. An ambiguous send requires explicit member approval for a
replacement draft. If confirmed result IDs violate the reserved thread binding,
record the incident and confirmed send, and block further sends pending
reconciliation. Generic tool completion and a transport timeout cannot be
used as proof that Gmail refused the message. Other external send and booking
adapters need this same contract before they can be granted to jobs.

## 6. REST and client SDK

Use the existing Hono `/v1` auth/scope middleware, strict body parsing,
`AppError` envelope and cursor pagination. Normal routes use the caller's
session or API credential. A human-only mutation requires a member
credential with the indicated scope. Reads show shared metadata to workspace
readers. Job details, evidence, actions and notes are visible to the job
principal or a human admin. One-off plans are visible to their owner and
human admins. Apply the same checks to receipt replays and related IDs.
Expose no tokens, raw evidence, provider credentials or internal effect
payloads in collection views.

| Method and path | Input and result | Admission |
| --- | --- | --- |
| `GET /v1/job-plans` · `GET /v1/job-plans/:planId` | List with `cursor`, `limit`, or fetch one with active and pending version metadata. A plan carries `pausedReason` (`admin`, `failures`, or null when not paused), and a version its `rules`. | Read scope and visibility |
| `POST /v1/job-plans` | `{ kind }` → `201` with draft plan. | Human write scope, admin for shared |
| `POST /v1/job-plans/:planId/versions` | `{ name, description?, goal, completionCriteria, source, inputSchema, grantCeiling, limits, intentSteps, recordAction?, rules? }` → `202` with immutable candidate and validation status. Type checking is completed by the runner and shown in plan detail. | Owner of one-off, human admin for shared |
| `POST /v1/job-plans/:planId/versions/:versionId/consent` | `{ bindingDigest }` → `200` with consent tied to that version. `DELETE` on the same path withdraws it. | Named member, live write and account grant |
| `POST /v1/job-plans/:planId/versions/:versionId/approve` | `{ expectedActiveVersionId }` → `200` with active version. Refuse incomplete validation or required consent and return `409 stale_version` on compare-and-set failure. | Human admin, shared only |
| `POST /v1/job-plans/:planId/archive` | `{}` → `200` with archived plan. | Owner of one-off, human admin for shared |
| `POST /v1/job-plans/:planId/versions/:versionId/withdraw` | `{}` → `200` with withdrawn version. Clear the active pointer if it still selects this version and stop its feed/schedule admissions. | Owner of one-off, human admin for shared |
| `POST /v1/job-plans/:planId/triggers` | `{ expectedVersionId, mode, source, keyMode? }` → `201` with enabled trigger. `source` is `{ kind: 'record_change', objectTypeId, operation, fieldKey?, enteredValue?, filter? }`, `{ kind: 'record_event', objectTypeId, focus? }` with `focus: { objectTypeId, filter? }`, or `{ kind: 'schedule', cron, records? }` with `records: { objectTypeId, filter?, focusField?, reenter, maxStarts? }`. `reenter` is `'always'`, `'never'` or `{ afterDays }` (1 to 3,650). `maxStarts` is 1 to 1,000. An event start and a sweep are record mode. A filter that does not fit returns `422 invalid_filter`. | Human admin, active shared plan |
| `POST /v1/job-plans/:planId/triggers/preview` | `{ source }` → `200 { matched, sample, wouldStart }`. Read only. `matched` counts the records the filter matches now, `sample` is up to five `{ id, label }`, and `wouldStart` counts the distinct focus records with no live job of the plan that `reenter` and the active version's `stopWhen` let in, capped by `maxStarts` and the room under 1,000 live jobs. Only a source that names records can be previewed. | Editor or admin, read scope |
| `GET /v1/job-plans/:planId/stats` | `{ live: { running, waiting, needs_you }, failing, ended: [{ state, outcome, count }], sendsLast30Days, lastSendAt }`. Sends count Done and Unknown sends; `lastSendAt` is the newest one, or null. `failing` counts the live jobs that have an error. | A person who is an admin, or the one-off plan's owner, read scope |
| `GET /v1/job-plans/:planId/sweeps` | Cursor-paged `JobSweep` items, newest first: `{ id, triggerId, tickAt, matched, started, skippedLive, skippedStop, skippedReentry, capped, startedAt, finishedAt }`. | A person who is an admin, or the one-off plan's owner, read scope |
| `POST /v1/job-plans/:planId/jobs/stop` · `POST /v1/job-plans/:planId/jobs/retry` | `{ expectedVersionId }` → `200 { planId, affectedJobs }`. Stop ends every live job of the plan as Stopped. Retry tries every job that has an error now, skipping one that is running, expired, or still has no live authority. | Human admin (browser session or CLI elevation), admin scope |
| `DELETE /v1/job-plans/:planId/triggers/:triggerId` | `204`, disable the trigger and keep its identity/history. | Human admin |
| `POST /v1/job-plans/:planId/jobs/prepare` | `{ expectedVersionId, focusRecordId?, input, startAt? }` → `200` with version, exact source, normalized input and focus, member and account summary, limits and `approvalProof`. Evaluates proposed authority without starting work. | Same as Start |
| `POST /v1/job-plans/:planId/jobs` | `Idempotency-Key`, `{ expectedVersionId, focusRecordId?, input, startAt?, approvalProof? }` → `202 { jobId, receiptId }`. One-off Start requires the signed proof for the review the member saw. The optional `startAt: { at, timeZone }` is for a stored one-off draft only. Timing must still be future on a new acceptance, after receipt replays. A past start returns `409 job_start_time_passed`. Shared Start with a focus uses record mode. A focus that matches the version's `stopWhen` returns `409 job_stop_rule`. | Human write scope, permitted plan and account |
| `GET /v1/job-plans/:planId/jobs/starts/:requestId` | Return the accepted Start's `{ jobId, receiptId }` or `null`. One-off receipts require the credential that approved the Start. | Same as Start |
| `GET /v1/automations` | Keyset-paged list of visible Jobs and calling automations, with `filter`, `q`, `limit` and `cursor`. Shared jobs group under their plan. The Completed filter pages finished jobs individually. | Read scope and visibility |
| `GET /v1/jobs/capabilities` | List the workspace time zone, object and field IDs, eligible tools and bindings, and enabled runtime features. | Read scope |
| `GET /v1/jobs` · `GET /v1/jobs/:jobId` | List by `planId`, `planKind`, `focusRecordId`, `state`, `ended` (`true` for ended jobs, `false` for live ones), `failing` (`true` for live jobs that have an error, `false` for live jobs without one) or `planHidden` (jobs whose plan the caller can no longer see, such as an archived plan's), or fetch detail with grant summary and open question. Each live job carries its `error` (`{ code, since, failedRuns, nextTryAt }`, or null). `nextTryAt` is null while it runs and while its plan is paused. An ended job carries its state reason. Each job carries its next look (`timer`), end time and outcome. A scheduled job also carries `startAt` and any current `startStatus` (`scheduled`, `queued` or `missed_start`) and `missedStartAcknowledgedAt`. | Read scope and visibility |
| `GET /v1/jobs/:jobId/runs` · `GET /v1/jobs/:jobId/actions` | Cursor-paged logs and safe action outcomes. Each run carries the `versionId` it used, what woke it (`woke`: each delivery kind it handled, with a start's source), its reported `ending` with the next look as a time, and `finalReason`. Each action carries the `runId` that first asked for it and its `effectClass`. | Read scope and visibility |
| `POST /v1/jobs/:jobId/deliveries` | `Idempotency-Key`, `{ text }` → `202 { receiptId }`. Free-text note to a live job. | Principal or human admin with write scope |
| `POST /v1/review/requests/:id/answer` | Existing `{ text }` or `{ option }` answer shape → `200 { id, status: 'answered' }`. Dispatch by request owner kind. | Named recipient, write scope |
| `POST /v1/jobs/:jobId/stop` · `POST /v1/jobs/:jobId/retry` | `{}` → `200` with job detail. Stop is idempotent for its own terminal result. Retry runs a job that has an error now, and requires live pinned authority and time left. A job without an error, or one that is running, returns `409 job_not_failing`. | Principal or human admin with write scope |
| `POST /v1/jobs/:jobId/acknowledge-missed-start` | `{}` → `200` with job detail. Atomically expire a missed start if needed and clear its attention item. Repeat requests keep the original acknowledgment timestamp. | One-off owner in their browser session with write scope |
| `POST /v1/jobs/:jobId/actions/:actionId/retry` | `Idempotency-Key`, `{ expectedRequestHash, acknowledgeUnknown: true }` → `202 { actionId }`. Authorize the exact Unknown action's one replacement. | Principal with live send authority, write scope |

Lists use `{ items, nextCursor }` in deterministic timestamp/ID order and
reuse `PageOptions`. Return `404` for invisible resources, `403` for a
visible resource with a forbidden operation, `422` for invalid plan source
or trigger/ending semantics, and `409` for stale versions, closed jobs,
stale leases, missing live authority or exhausted limits. A bad body gets
`400`. Use the SDK's `RetainerApiError.code` and `details` for conflict
handling. The TypeScript `RetainerClient` adds `jobPlans`, `jobPlan`,
`createJobPlan`, `createJobPlanVersion`, `consentJobPlanVersion`,
`withdrawJobPlanConsent`, `approveJobPlanVersion`, `archiveJobPlan`,
`withdrawJobPlanVersion`, `createJobTrigger`, `disableJobTrigger`,
`previewJobTrigger`, `jobPlanStats`, `jobPlanSweeps`, `stopJobPlanJobs`,
`retryJobPlanJobs`, `prepareJob`, `startJob`,
`jobs`, `job`, `jobRuns`, `jobActions`, `deliverToJob`, `stopJob`, `retryJob`, `acknowledgeMissedJobStart`
and `retryJobAction`. The draft review (`JobDraftReview`) of a shared plan
carries `liveJobs`, the live jobs that will continue on the version once it
is approved. Keep `answerAgentQuestion` as the client entry point
for answers. Use explicit mandatory idempotency keys on submission methods,
following the existing
[Jobs routes](../../packages/server/src/api/routes/jobs.ts) and
[`RetainerClient`](../../packages/sdk/src/index.ts) patterns.

First-party Retainer CLI decisions use the existing workspace elevation.
An elevated admin can run or discard held Jobs, run an
enabled schedule once with its approved member's live authority, and stop
or retry all of a plan's jobs (`retainer job-plan stop-all|retry-all <plan>
--expected-version <version>`). The CLI also reads a plan's stats and
sweeps (`job-plan stats`, `job-plan sweeps`) and previews a trigger from a
file (`job-plan trigger-preview <plan> --file`). An editor or admin can
pause or resume an approved shared plan, stop, retry, or add a note to their
own Jobs and queue a sandbox preview for an owned one-off or the active approved shared version.
A first-party CLI login can read its own preview result within that scope.
Control writes recheck membership and login inside the transaction after
taking the domain locks. Person-attributed decisions also recheck elevation. CLI and MCP can stage bulk Starts through the
workspace-pinned review link. The browser session handles plan approval,
account consent, Start confirmation, one-off Start receipts, Review answers,
and authorization to repeat an Unknown send.

MCP sandbox previews use a connected member's live workspace grant. A member
with an editor or admin role can queue a preview for their own one-off plan,
an active approved shared version, or an unapproved shared version that the
same OAuth app authored for them. A preview report is private to its requester
and polling rechecks the connection and version access.

### Automation authoring

The [automation endpoints](automation-authoring.md#3-one-contract-for-every-client)
reuse these Jobs services. A reviewed shared edit binds the current plan
version and routing state. Omission continues the same rules, including the
original inbound cutoff and feed position. Inbound occurrences use the
current approved version and its authority at dispatch. A separate activation
switches explicitly replaced rules and the version in one transaction, after
checking the disposition of pending work. The historical approval and
activation receipts remain readable after later controls.

The Automations service also prepares scoped controls with
`POST /v1/automations/changes`. A signed-in browser member decides at
`POST /v1/automations/requests/:id/decision` using the exact review revision,
impact digest and applicable choices. A removal holds the Jobs configuration
and routing locks while retiring the dedicated plan and discarding queued
starts. The same transaction stores its receipt. With **Let them finish**,
previously started jobs keep their approved execution. With **Stop them too**,
the plan stops claiming or admitting work immediately and the Jobs worker
drains the bounded stop batches. Already admitted provider outcomes can settle.


### Runtime transport and sandbox SDK

| Runtime route | Contract |
| --- | --- |
| `GET /v1/jobs/runtime/run` | Current lease context with no grant secrets. Use the bound job and run IDs. |
| `POST /v1/jobs/runtime/read` | `{ operation, args }` → `{ result }`, resolved against the live read grant. |
| `POST /v1/jobs/runtime/effects` | `{ intent, kind, operation, input }` → `{ actionId, status, result?, errorCode? }`. Validate typed input and lease before admission. |
| `GET /v1/jobs/runtime/effects/:actionId` | Poll an action of the same job through the lease gate. |
| `POST /v1/jobs/runtime/effects/:actionId/dispatch-retry` | Dispatch a previously authorized replacement of this job. The action ID must be present in the claimed batch. Returns the same effect result shape. |
| `POST /v1/jobs/runtime/validate-ending` | `{ ending }` → `{ ending, proof }`. Normalize the timer server-side. The sandbox helper exposes validation while code can still choose another ending. |

The launcher receives compiled code and a leased invocation. It returns the
report to the executor over its private invocation channel, which owns
settlement. Reuse the isolated subprocess, IPC, typed model proxy and
compiler in [`packages/runner`](../../packages/runner/src/job.ts).
Add a jobs prelude and runner entry point with explicit intents and a fresh
sandbox each attempt.
Generate sandbox SDK types from shared contracts and the allowed workspace
schema/tools. Compile `main` against those types and validate its report at
runtime. Reject validation results for any other source digest or SDK
version. `JOB_SDK_VERSION` is 2. New versions are saved and checked against
it. A run of a version whose artifact was compiled for SDK 1 fails with
`invalid_job_artifact`, so such a plan must be saved as a new version. Keep
MIT package types independent of server code.

```ts
type Intent = { scope: 'batch' | 'job'; step: string; item: string };
type NextLook = { reason: string } & ({ at: string } | { delayMs: number });
type Delivery = { id: string; receivedAt: string } & (
  | { kind: 'start'; payload: { receiptId: string; triggerId?: string; focusRecordId?: string; eventId?: string } }
  | { kind: 'reply'; payload: { eventId: string; connectionId: string | null; threadId: string } }
  | { kind: 'event'; payload: { recordId: string; triggerId?: string } }
  | { kind: 'timer'; payload: { at: string; reason: string } }
  | { kind: 'answer'; payload: { questionId: string; text?: string; option?: string } }
  | { kind: 'note'; payload: { author: Actor; text: string } }
  | { kind: 'action_retry'; payload: { actionId: string } }
  | { kind: 'expiry'; payload: { at: string } }
);
type Ending =
  | { kind: 'wait'; next?: NextLook }
  | { kind: 'ask'; question: string; options?: string[]; next?: NextLook }
  | { kind: 'finish'; outcome: string };
type JobReport = {
  ending: Ending;
  endingProof?: string;
  notes: JsonObject;
  log: string;
  changed: boolean;
};
type Main = (context: JobContext) => Promise<JobReport>;
```

`JobContext` has `job` (`id`, `goal`, `completionCriteria`, typed `input`,
`focusRecordId`, `notes`, `timer`, `previous`, `sendAllowedAt`), `run` (`id`, `now`, `timeZone`,
`finalReason`), ordered `deliveries: Delivery[]`, safe paged `history` and
`retainer`. The trusted runner reads deliveries in bounded pages under the
same lease and supplies the complete ordered batch to the plan. Admitted
trigger sources that join a record-mode job use the
same `start` payload. Runtime reads resolve evidence IDs through the live
grant. `retainer.events.content(object, id)` uses the `records.get` grant for
an event type and returns up to 16,000 characters of an event admitted to
the job's inbox (a reply, an event, or the event in a `start`), or of any
event directly linked to the job's focus record. The runtime returns fresh
record data from `retainer.records.get/query`. A read of a calendar entry
also carries its `participants` and `about` record IDs.
`retainer.records.context(object, id, { tokenBudget? })` returns the pack
`get_context` returns (2,000 tokens by default, 16,000 at most), and
`retainer.records.timeline(object, id, { types?, eventTypes?, from?, to?,
limit?, cursor? })` a page of what `get_timeline` returns. Both are runtime
reads (`records.context`, `records.timeline`) admitted by `records.get` on
the object, and return null for a record of another object.
`retainer.calendar.get({ from, to, members?, calendars?, busyOnly? })` is the
runtime read `calendar.get`: the answer of `get_calendar` (`availability` with
its `coverage` and `busy`, and per calendar `busyBlocks` and `entries`), for
the member the job acts for by default. It is admitted only by
`calendar: true` in `grantCeiling`, which is optional and absent from versions
and jobs that never had it. `details` is not accepted. The agent's tool is
`get_calendar` with the same inputs.
`retainer.members(ids?)` is the runtime read `members`: `{ id, name, email,
status }` for up to 100 member IDs, or for everyone with access when `ids` is
left out. `email` is null for someone who left. It is admitted when the grant
names an object with a member field. The agent's tool is `list_members`. `me`
is refused in every filter and write (`no_person`).
`retainer.calls.place(intent, { object, id, goal, number? })` has the
workspace's voice agent phone the record. It is admitted only by `calls` in
`grantCeiling` plus `records.get` on the object, needs job scope, and is an
action of kind `call`, operation `calls.place` and effect `send`. Done returns
`{ conversationId }` and means the call was placed. Its result is a delivery
of kind `call` with `{ conversationId, actionId, direction, outcome, summary,
eventId }`, and `retainer.events.content` reads that event. The agent's tool is
`place_call`, through a slot. See
[voice-agents-outbound.md](voice-agents-outbound.md).
`retainer.pages.link(intent, { page, record? })` returns the link to a published
[page](pages-agent-first.md), or to the page for a record. The same page and
record give the same address every time, and it shows the record as it is when
opened. It is admitted only for a page named in `pages` in `grantCeiling`, plus
`records.get` on the record's object. A fenced job may pass only its family's
records. It is an action of kind `page_link`, operation
`pages.link` and effect `write`, in either scope, and doesn't count toward
`maxSends`. Done returns `{ id, url, data }`. The ledger stores only the
link's ID. Replaying the intent reads the address again, and is refused with
`page_link_closed` once the link was stopped. A replay
checks the grant, `records.get` and the family again, so a link stops being
handed out once its record has left them. The agent's tool
is `create_page_link`, through a slot. `job.previous` holds up to five ended jobs of the plan on the focus record
(`{ id, state, outcome, endedAt }`) and up to twenty of the plan's sends to
it in any job (`{ at, operation, status, jobId }`), newest first, leaving
out sends a rule refused. It is null with no focus. `job.sendAllowedAt` is
when the next unprompted send may go, or null. `records.upsert/patch`,
`retainer.records.remember(intent, object, id, text, source?)`,
`retainer.model` and `retainer.tools.call` require an explicit `Intent` and
return a typed effect result. `remember` writes a fact on a record of a
non-event object, granted by `records.remember` on it, with the job's agent
as the actor, and returns `{ factId }`. `retainer.tools.dispatchRetry(actionId)` uses
the preauthorized replacement intent already in the ledger.
`retainer.validateEnding(ending)` surfaces a
timer validation error to code. `ask` options are trimmed, nonempty strings
up to 500 characters, matching the Review answer endpoint. Read or runtime
limits use the current sandbox bounds for source bytes, result bytes and call
counts. History pages carry action IDs, operations, intent keys, statuses and
optional error codes so a resumed run can branch on an Unknown result. Saved
effect payloads are available through the original effect intent's replay.
Missing or invalid `JobReport` counts as a failed attempt.
The PR 2 `retainer.agent` takes a batch intent and typed instructions/input,
returns a validated `JobReport` plus optional declared output, and remains
bounded by the parent's lease. A visit receives the full run context and
the plan's input by default, plus the focus record's context pack as
`focus` when the job has a focus and its grant reads that object. The agent
gets the read tools `records_get`, `records_query`, `records_context`,
`records_timeline`, `events_content` and `job_history`, `get_calendar` when
the grant has `calendar`, and `place_call` (when the grant has `calls`),
`create_page_link` (when it has `pages`) and
`records_remember` among its intent slots. The plan can set
`includeRunContext: false` and pass selected approved inputs and claimed
deliveries explicitly through `input`. Then the visit gets no context pack
either. This keeps a large run from exceeding the assistant task's input
limit without changing the lease, grant or intent slots.
On attempts with at most ten seconds left at startup, the assistant worker
scales its start and reporting reserves to the remaining time. The runner
polls pending actions more frequently within that short window. Neither
extends the parent deadline.

The PR 1 demo uses a record-change trigger with `enteredValue` equal to
Done. The code loops over its claimed start deliveries, reads the live task,
gets a typed summary with a batch-scoped intent keyed to the delivery ID,
and calls `gmail_send_email` with a job-scoped intent keyed to the same ID.
A Done send permits `finish`. An Unknown send is surfaced as a question or
an outcome that records the uncertainty. Only the send action's outcome
establishes whether Gmail accepted the message.

## 7. PR 1 acceptance

- In real Postgres, race duplicate sources and manual Starts, receiver
  fan-out and rollback, two claims, delivery during `finish`, timer
  replacement versus due scan, Stop versus effect admission and settlement,
  and merge/delete versus start or claim. Assert terminal inbox history and
  occurrences that overlap on a focus record.
- Race membership/role and connection revocation against tool enqueue and
  the final provider admission. Check stale sandbox and extension tokens,
  cross-workspace FKs/RLS, even with UUIDs supplied by an authenticated caller,
  and late provider results that update only their action.
- Kill a worker before and after the external boundary. Check recoverable
  reservations, ambiguous submissions, stable iteration keys, input hash
  conflicts and shared send budgets. Run the Gmail emulator path across a
  duplicate tool execution and lost acknowledgment. Exercise owned-thread
  reply routing, including an unmatched sender, a terminal owner and a new
  thread about the same record.
- Run the task-to-Done scenario against real transition capture, a real runner
  sandbox and a controlled model/Gmail adapter. Assert a reopen and second
  move to Done each have their own receipt. Change the active version before
  draining and assert each occurrence keeps its captured version. Verify durable due work in
  Compose and Lambda executor paths.
- Before PR 1, model admission, stable batches, fence loss, Stop, expiry
  and the clear-inbox rule in the jobs TLA+ model called for by
  [Jobs §16](jobs.md#16-delivery). Test competing transitions with
  concurrent Postgres operations during implementation.

## 8. Phase 1 server seams

Server paths below are relative to `packages/server/src`. `Tx` is the
caller's already workspace-scoped transaction. Transaction-bound helpers
use that same commit boundary. `JobSources`, `JobEngine` and `Jobs` methods
open their own workspace transactions. Runtime uses verified leases.
Product routes pass the authenticated `Caller`.

| Owner | Files and responsibilities |
| --- | --- |
| `jobs/contract` | `job-runtime/{types,delivery,state,engine,authority,actions}.ts`, `jobs/service.ts`, and the Jobs tables, migrations and database invariants. Owns captured-occurrence dispatch, receipt and inbox admission and schedule advancement in `jobs/sources.ts`. |
| `jobs/model` | `changes/collect.ts`, record merge/delete call sites, `sources/gmail.ts` and `sources/job-gmail.ts`, Gmail observations and `job-runtime/schedule.ts` with the time-zone hook. Owns source qualification, schedule calendar math and ingress fixtures. The calendar helpers are called by `jobs/sources.ts`. |
| Runtime lane | Runner, worker driver and execution loop, lease transport and the provider/action broker. The broker reserves thread ownership through `claimJobThread`. |
| Product lane | `packages/shared/src/jobs-api.ts`, the public REST/MCP/chat/UI adapters and `packages/sdk`. Shared sandbox and transport contracts live separately in `packages/shared/src/job-runtime.ts`. |

Keep `agent_tasks` for the extension and Jobs agent callers and
`job_model_days` for the workspace model quota used by Jobs.

### Capture, routing and record lifecycle

The exports below are from `job-runtime/delivery.ts`. The request and
receipt types are from `job-runtime/types.ts`.

```ts
lockJobConfiguration(tx: Tx, workspaceId: string, exclusive?: boolean): Promise<void>
captureJobTransitions(tx: Tx, workspaceId: string, changes: readonly RecordTransition[]): Promise<void>
lockJobThread(tx: Tx, workspaceId: string, identity: JobThreadIdentity): Promise<void>
findJobThreadOwner(tx: Tx, workspaceId: string, provider: string, account: string, thread: string):
  Promise<{ jobId: string; planId: string; live: boolean; focusRecordId: string | null } | undefined>
lockPlanRouting(tx: Tx, workspaceId: string, planId: string): Promise<void>
routeJobDelivery(tx: Tx, workspaceId: string, source: JobDeliverySource): Promise<DeliveryReceipt>
moveJobsForRecord(tx: Tx, workspaceId: string, from: string, to: string): Promise<void>
stopJobsForRecords(tx: Tx, workspaceId: string, ids: readonly string[]): Promise<void>
```

- **Record capture.** Take the schema lock and any applicable grant or extension
  locks, then `lockJobConfiguration(tx, workspaceId)` shared, then the CRM
  record locks. At publication, call `captureJobTransitions` before the change
  counter lock. `RecordTransition` is `{ recordId, objectTypeId, operation,
  before, after, cause, causeDepth }`. Use `create` or `update`, snapshots by
  field key and an empty `before` for creation. The engine matches the net
  changes and persists the occurrence and exact approved, unwithdrawn
  version. Approval, withdrawal and trigger configuration take the same
  Jobs lock exclusively. The record, occurrence and feed commit together.
- **Captured dispatch.** Invoke `jobs.sources.process(workspaceId, limit?)`
  or `new JobSources(sql).process(workspaceId, limit?)`, defined in
  `jobs/sources.ts`. It returns the count processed. Its captured path takes
  schema, applicable grant and extension locks, shared Jobs configuration,
  canonical CRM focus, then the plan routing lock and occurrence row. It
  deduplicates by occurrence ID and commits the receipt, job creation or
  selection, inbox and routed marker together. It loads the saved version.
  An occurrence-mode trigger creates one job per occurrence. A record-mode
  trigger can join its plan's live record job under that job's grant and
  version. All captured starts, including event starts, go through this
  worker path. The same pass works open sweeps (§2).
- **Direct delivery and fan-out.** `JobDeliverySource` contains `{ planId,
  sourceKind, sourceScope, sourceId, kind, payload, jobIds, cause?,
  causeDepth? }`. It takes recipient candidates for a single plan. Use
  `routeJobDelivery` for a reply and `routeJobEvent(tx, workspaceId, route)`
  from `job-runtime/events.ts` for a new event, which delivers to live jobs
  or captures event-start occurrences (§2). Triggered starts take the
  captured path. The routing helper locks the plan, rechecks targets under job locks
  in ID order, and writes one receipt and all accepted inbox rows. A caller
  can take `lockPlanRouting` before choosing that plan's recipients when
  selection must serialize with starts. `DeliveryReceipt` is `{ id, planId,
  disposition, jobId, actionId }`. IDs other than `id` and `planId` can be
  null. A fan-out receipt's `jobId` is one recipient reference.
- **Gmail.** Header qualification may use `findJobThreadOwner` as a read.
  In the admitted evidence-write transaction, Gmail holds the exclusive
  schema lock and shared Jobs configuration lock before taking
  `lockJobThread(tx, workspaceId, { provider: 'gmail', accountId, providerThreadId })`.
  Recheck ownership there and keep the thread lock through evidence and
  routing. Use the connection ID as `accountId`. An owned inbound message routes only to the owner with payload
  `{ eventId, connectionId, threadId }`. Any other inbound message, including
  one under a terminal owner (linked to its focus record), selects the plans
  with an enabled event trigger on its type and calls `routeJobEvent` once
  per plan in plan-ID order, which delivers `kind: 'event'` with
  `{ recordId: eventId }` or starts a job. Both paths use `sourceKind: 'gmail'`,
  `sourceScope: 'gmail/' + connectionId` and the provider message ID as
  `sourceId`. The adapter owns inbound/sent classification and mailbox import
  dedupe. The provider broker uses the same thread lock when claiming ownership.
- **Threaded sources.** A managed source with `source.threads`
  ([extensions-tools.md](extensions-tools.md) §2) routes in
  `sources/job-messages.ts`, inside the import transaction and under the same
  thread lock. A reply tool's call claims its thread in `job_threads` before the
  send is queued, or fails with `409 job_thread_owned`. A new email's thread is
  not known then. Its action keeps the provider's message ID, and
  `findJobThreadOwner` also matches the messages the source has listed in the
  thread, so the owner is found whichever message is imported first. While a new
  email is sent but its ID is not recorded, an inbound message in a thread with
  other messages and no owner fails with `503 job_send_in_flight`, and the import
  retries. A reply goes to the owner with `sourceKind: 'source_message'`, the
  source account as `sourceScope`, the event ID as `sourceId` and payload
  `{ eventId, connectionId, threadId }`, where `connectionId` is null for a
  workspace mailbox. Replies and outbound messages set
  `source_revisions.settled_for_jobs`, which `JobSources.process` skips. Other
  inbound messages reach `routeJobEvent` through the change feed. A message whose
  participants match nobody links to the owner's focus record, live or ended.
- **Schedules.** `JobSources.process` reads due `job_triggers` rows and
  rechecks the enabled trigger and its active version under locks. It takes
  the latest elapsed UTC tick, uses the trigger ID for `sourceScope` and its
  unjittered ISO timestamp for `sourceId`, then commits the receipt, inbox
  and next tick together. A sweep's tick inserts its `job_sweeps` row
  instead. `job-runtime/schedule.ts` in the model lane exports
  `jobScheduleDueAt(triggerId: string, tick: Date): Date`,
  `latestJobScheduleTick(cron: string, zone: string, first: Date, now: Date): Date`
  and `rescheduleJobsInZone(tx: Tx, workspaceId: string, zone: string): Promise<void>`.
  The time-zone writer takes the exclusive Jobs configuration lock before
  updating the zone and recalculating due times in the same transaction.
  `JobEngine.tick` handles job timers and expiry. Cron trigger dispatch goes
  through `JobSources.process`.
- **Merge/delete.** Keep the normal CRM record locks and use the same
  transaction for `moveJobsForRecord(tx, workspaceId, mergedAwayId, survivorId)`
  or `stopJobsForRecords(tx, workspaceId, deletedIds)`. The engine takes job
  locks in ID order. Moving a live job fences its attempt and preserves its
  batch for recovery on the survivor. A record-mode collision stops the
  incoming job. Delete stops affected live jobs and fences their attempts.

### Worker and broker

```ts
// job-runtime/engine.ts
discoverJobWorkspaces(executor: Sql, limit: number, afterId?: string | null): Promise<string[]>
JobEngine.claim(workspaceId: string, jobId?: string): Promise<ClaimedJobRun | null>
JobEngine.context(lease: JobLease): Promise<ClaimedJobRun>
JobEngine.tick(workspaceId: string, limit?: number): Promise<number>
JobEngine.settle(lease: JobLease, report: JobReport): Promise<JobSettlement>
JobEngine.fail(lease: JobLease, code: string): Promise<JobSettlement>

// job-runtime/authority.ts and actions.ts
lockJobAdmission(tx: Tx, lease: JobLease): Promise<void>
admitJob(tx: Tx, lease: JobLease, operation?: JobOperation): Promise<JobAdmission>
reserveJobAction(tx: Tx, lease: JobLease, request: JobActionRequest): Promise<JobAction>
submitJobAction(tx: Tx, lease: JobLease, actionId: string, dispatch?: JobDispatch): Promise<JobAction>
resolveJobAction(tx: Tx, workspaceId: string, actionId: string, nonce: string, outcome: JobActionOutcome): Promise<JobAction>
claimJobThread(tx: Tx, lease: JobLease, actionId: string, identity: JobThreadIdentity): Promise<void>
```

`JobLease` carries `{ workspaceId, jobId, runId, fence }`. For CRM effects,
`lockJobAdmission` precedes CRM locks. Use `admitJob` under those locks to
check the live fence and grant. The broker hands off to the provider only
when `submitJobAction` returns `dispatchGranted: true` and its transaction
has committed. Use a separate transaction for thread claiming if action
reservation already took the job lock.

### Product service

`Jobs` is exported by `jobs/service.ts`. Instantiate it with
`new Jobs(sql, { catalog, approvalSecret })`. Use a stable server secret
across web/API processes for the approval proof. `catalog` resolves
approved tool contracts. `recordValidation` is a worker entry point that
persists the compiler result and, for a valid version, the artifact for that
exact source digest and SDK version.

```ts
Jobs.createPlan(caller: Caller, kind: PlanKind): Promise<PlanRow | undefined>
Jobs.createVersion(caller: Caller, planId: string, input: unknown): Promise<JobVersion | undefined>
Jobs.consentVersion(caller: Caller, planId: string, versionId: string, digest: string, withdraw?: boolean): Promise<JobVersion>
Jobs.approveVersion(caller: Caller, planId: string, versionId: string, expectedActiveVersionId: string | null): Promise<JobVersion>
Jobs.archive(caller: Caller, planId: string): Promise<PlanRow>
Jobs.withdrawVersion(caller: Caller, planId: string, versionId: string): Promise<PlanRow>
Jobs.createTrigger(caller: Caller, planId: string, input: {
  expectedVersionId: string; mode: 'start' | 'wake'; source: JobTriggerSpec; keyMode?: KeyMode;
}): Promise<TriggerRow | undefined>
Jobs.disableTrigger(caller: Caller, planId: string, triggerId: string): Promise<void>
Jobs.previewTrigger(caller: Caller, planId: string, source: JobTriggerSource): Promise<JobTriggerPreview>
Jobs.planStats(caller: Caller, planId: string): Promise<JobPlanStats>
Jobs.planSweeps(caller: Caller, planId: string, page?: JobPage): Promise<Page<JobSweep>>
Jobs.controlPlanJobs(caller: Caller, planId: string, expectedVersionId: string, control: 'stop' | 'retry'): Promise<JobPlanJobsResult>
Jobs.prepareStart(caller: Caller, planId: string, input: PrepareJobStart): Promise<PreparedJobStart>
Jobs.start(caller: Caller, planId: string, input: StartJob, key: string): Promise<DeliveryReceipt>
Jobs.note(caller: Caller, jobId: string, text: string, key: string): Promise<DeliveryReceipt>
Jobs.answer(caller: Caller, questionId: string, answer: JobAnswer): Promise<DeliveryReceipt>
Jobs.stop(caller: Caller, jobId: string): Promise<JobView>
Jobs.retry(caller: Caller, jobId: string): Promise<JobView>
Jobs.authorizeActionRetry(caller: Caller, jobId: string, actionId: string, input: ActionRetry, key: string): Promise<JobAction>
Jobs.claimValidation(workspaceId: string): Promise<JobVersion | undefined>
Jobs.recordValidation(workspaceId: string, planId: string, versionId: string, validation: Exclude<JobValidation, { status: 'pending' }>, attempt?: number): Promise<JobVersion>
```

`PlanRow` and `TriggerRow` above name the internal database results for this
handoff. Product list/detail adapters can
use `plans(caller, page?)`, `getPlan(caller, planId)`, `list(caller, filters?)`,
`get(caller, jobId)`, and `runs/actions(caller, jobId, page?)`. Pagination is
`{ limit?, cursor? }` in and `{ items, nextCursor }` out. `list` also accepts
`planId`, `focusRecordId` and `state`. On `jobs/integration`, the product
lane owns `reads/jobs.ts`, `api/routes/jobs-service.ts`, and the additional
`Jobs.proposeDraft(caller, surface, draft, input)` and
`Jobs.startReceipt(caller, planId, key)` adapters. `startReceipt` returns
`Promise<DeliveryReceipt | null>`.

Keep `jobPlanVersionInput`, `jobTriggerInput`, `jobStartInput` and the public
DTOs in `packages/shared/src/jobs-api.ts`. `createVersion` parses the draft
server-side. Pass `sdkVersion: String(JOB_SDK_VERSION)` from shared runtime
when supplying it. The REST trigger source names the resolved `objectTypeId`
and includes `fieldKey` and `enteredValue` for a scalar transition, and the
optional `filter`, `focus` and `records` parts of §6.
`PrepareJobStart` takes `{ expectedVersionId, focusRecordId?, input }`.
`PreparedJobStart` includes the opaque `approvalProof`, `versionId`, focus ID
and label, name, description, goal and completion criteria, principal ID and
name, permissions, access (the permissions with the mailbox each send uses),
accounts, limits and normalized input. Plan versions and job detail carry the
same `access` list. The approval digest leaves out the name and description:
a version never changes, so its ID already pins them. `StartJob` adds the proof to the prepare
input. Pass `Idempotency-Key` separately to Start, note and action retry.
Map successful Start to `{ jobId, receiptId: receipt.id }`, notes to
`{ receiptId: receipt.id }` and action retry to `{ actionId: action.id }`.
`JobAnswer` is `{ text } | { option }`. Review reads `job_questions` for the
recipient and uses `Jobs.answer` for Jobs requests.
