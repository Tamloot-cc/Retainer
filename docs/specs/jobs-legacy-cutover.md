# Legacy routine cutover

Jobs and their agent bridge can run without a registered routine runner. The
runner registration applies to the deployment. Removing it stops legacy
dispatch and execution controls. Authenticated REST and external MCP history
remain readable. Keep the registration until workspaces using legacy execution
have passed the cutover checks.

## Callers to retain

| Caller | Current binding | Cutover seam |
| --- | --- | --- |
| Web, CLI, SDK, and MCP | `routineHistoryRoutes` and `routineActionHistoryRoutes` serve authenticated REST reads of routine details and versions, run and agent-task history, enrollment history, and start and review receipts. Browser history uses the existing REST reads. External MCP also serves routine, run, enrollment, and sandbox history. Executable tools, chat actions, and record controls require the legacy runtime. External REST clients can still start legacy work where manual admission remains open. | Preserve the existing history shapes and check each client that opens saved IDs and receipts. Verify real execution callers before disabling their commands, record buttons, chat actions or review confirmation. |
| Review, schedule, and enrollment controls | Start, confirm, pause, resume, answer, and Stop act on the legacy version or enrollment and its pending wake or question. `worker/routines.ts` admits record and schedule matches and runs pending enrollment wakes. | Separate admission of new legacy work from controls for already-admitted work. Keep the scheduler and executor for schedules and enrollments still owned by legacy plans. |
| Pinned Calendar and installed tools | `routines/runtime.ts` compares the installed tool to the version's `tool_contracts`. Calendar resolves the named member and source account in `account_owner`. Other member tools resolve the authorized initiator for a manual run or enrollment. `extension_jobs.caller_run_id` binds outstanding calls to their routine run. | Verify replacements against the same installed tool, schema, account, and permissions. Let callbacks for existing children settle through the legacy runtime. Preserve the old source, manifest, version, and account binding in history. |
| Agent calls | Routine-assigned waits still complete under the routine-run fence and write the legacy effect result. Extension tasks retain `extension_job_id` and resume their installation’s invocation. Jobs tasks have their own mapped parent and discovery path. | Retire routine task settlement only after legacy waits drain. Keep extension completion, its returned answer, and its resume path under change maintenance. |
| Retention | `RoutineMaintenance` expires old results and payloads and cancels abandoned routine-owned extension children. Its dispatch toggle already leaves retention running. Jobs and generic agent maintenance have their own registration. | Keep the retention-only path and history reads after execution retires. Preserve stored rows under the existing retention windows. |
| CRM lifecycle and shared services | Record merge and deletion can move or close legacy enrollment work. Legacy run and agent attribution is stored in history and usage. Jobs still use `routine_model_days` for the existing model budget. | Keep lifecycle handling while any enrollment lives and keep shared storage and model budget accounting after the runner retires. |

## Cutover checks

1. Run `retainer-ops routine retirement-readiness --workspace <slug|id>` for
   every workspace in the deployment. Like other `retainer-ops` commands, it uses
   the operator's owner database connection. It reads a single snapshot and
   reports enabled or parked routines, extension-linked versions, proposals and
   reviews, held and active runs, live enrollments, open questions, routine agent
   tasks, and routine-owned extension children. Historical receipts and extension-owned
   agent work can remain after the runner is removed. Add `--json` for `workspace`, `ready`,
   and `blockers`. Exit status `0` means the workspace has zero database blockers.
   Status `1` means blockers remain or the command could not complete.
   Registration stays under deployment control.
2. Run each needed replacement through approval and a real tool invocation.
   Verify an interrupted call against its original action ledger before switching
   the caller. A Calendar fixture can verify member selection and a late
   acknowledgement, while provider acceptance verifies the actual account and
   event behavior.
3. Switch new starts to Jobs only for callers with verified replacements. A
   standing schedule or enrollment with a future wake stays on legacy execution
   while any work it owns still needs that runtime. An unanswered question must
   still accept the authorized answer. Keep the active legacy version intact
   while its answer wake drains, since wake admission reads the active version.
   Keep held runs available for the existing explicit run or discard decision.
4. After closing legacy admission, recheck readiness before removing the runner
   from the deployment. A clean database snapshot complements verification of
   external callers. On the local fixture, check previously created history and
   receipts, extension agent completion and resume, and ongoing Jobs execution.
   Keep data changes and execution cutover independently reversible.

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
