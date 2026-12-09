# Legacy routine cutover

Jobs and their agent bridge can run without a registered routine runner. Removing
the registration from a workspace that still uses routines would also stop
legacy dispatch and hide its authenticated history. Keep the registration until
the workspace's callers and outstanding work have passed the cutover checks.

## Callers to retain

| Caller | Current binding | Cutover seam |
| --- | --- | --- |
| Web, CLI, and MCP readers | `api/app.ts` mounts `routineRoutes` and exposes routine MCP tools only when the routine runner is available. The routes serve routine details and versions, run and agent-task history, and enrollment and start receipts. | Keep those reads under their existing authorization when the runtime flag is off. Keep the legacy response shapes for clients that still open existing IDs and receipts. |
| Review, schedule, and enrollment controls | Start, confirm, pause, resume, answer, and Stop act on the legacy version or enrollment and its pending wake or question. `worker/routines.ts` admits record and schedule matches and runs pending enrollment wakes. | Separate admission of new legacy work from controls for already-admitted work. Keep the scheduler and executor for schedules and enrollments still owned by legacy plans. |
| Pinned Calendar and installed tools | `routines/runtime.ts` compares the installed tool to the version's `tool_contracts`. Calendar resolves the named member and source account in `account_owner`. Other member tools resolve the authorized initiator for a manual run or enrollment. `extension_jobs.caller_run_id` binds outstanding calls to their routine run. | Verify replacements against the same installed tool, schema, account, and permissions. Let callbacks for existing children settle through the legacy runtime. Preserve the old source, manifest, version, and account binding in history. |
| Agent calls | Routine-assigned waits still complete under the routine-run fence and write the legacy effect result. Extension tasks retain `extension_job_id` and resume their installation’s invocation. Jobs tasks have their own mapped parent and discovery path. | Retire routine task settlement only after legacy waits drain. Keep extension completion, its returned answer, and its resume path under change maintenance. |
| Retention | `RoutineMaintenance` expires old results and payloads and cancels abandoned routine-owned extension children. Its dispatch toggle already leaves retention running. Jobs and generic agent maintenance have their own registration. | Keep the retention-only path and history reads after execution retires. Preserve stored rows under the existing retention windows. |

## Cutover checks

1. Inventory each workspace's active legacy versions and tool contracts, standing
   schedules, enrollments in `active`, `asking`, or `stuck`, queued and running
   routine runs, waiting routine tasks, and extension children still bound to
   those runs.
2. Run each needed replacement through approval and a real tool invocation.
   Verify an interrupted call against its original action ledger before switching
   the caller. A Calendar fixture can verify member selection and a late
   acknowledgement, while provider acceptance verifies the actual account and
   event behavior.
3. Switch new starts to Jobs only for callers with verified replacements. A
   standing schedule or enrollment with a future wake stays on legacy execution
   while any work it owns still needs that runtime. An unanswered question must
   still accept the authorized answer.
4. Once the remaining legacy work settles, test a deployment without the routine
   runner. Check previously created history and receipts, extension agent
   completion and resume, and ongoing Jobs execution. Keep data changes and
   execution cutover independently reversible.

## Switching manual starts

Set `RETAINER_ROUTINE_MANUAL_CUTOVER_WORKSPACES` to a comma-separated list of
verified workspace IDs on an API serving both Jobs and routines. The default
list is empty. In those workspaces, use Jobs for new manual runs, enrollments,
Run Now requests and tests that make real writes. Legacy validation and
dry runs remain available. Existing idempotent responses and confirmed
browser receipts still open. Leave a workspace off the list until its manual
callers have approved replacements.

The routine runner still executes standing schedules and record triggers. It
also processes previously admitted runs, enrollments and their Review
answers, and settles their extension and agent callbacks. Remove a workspace's
ID from the list to reopen manual admission.
