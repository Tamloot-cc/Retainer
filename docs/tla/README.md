# TLA+ models of Retainer's state machines

Each folder models one lifecycle at the level of database statements, so TLC
can try every interleaving of the actors that move it (API, workers,
sweepers, `forget`). The method is in
`.claude/skills/state-machine-audit/SKILL.md`; run a model with
`scripts/tlc.sh docs/tla/<folder>/<Spec>.tla` (needs Java).

| Folder | Machines | Result |
| --- | --- | --- |
| `files/` | `files.state`, `file_deletions`, references, local blob store | 2 bugs, fixed; case matrix found none |
| `review-and-approvals/` | `field_assertions` and derived `records.data`, `cli_approvals` | 1 bug, fixed; CLI approvals hold |
| `extension-installs/` | `extension_installations.state` and `generation`, connections, OAuth handshakes | 2 bugs, fixed |
| [`jobs/`](jobs/README.md) | Job admission, delivery, claim and settlement | See the Jobs model for results |
| `extension-jobs/` | `extension_jobs`, attempts, leases, generation fencing, agent tasks | 4 bugs, fixed; 3 suspected |
| `sources/` | `source_items`, `source_tasks`, `webhook_bindings` | TLC: none (each guard checked by a mutant, `Mut*`); case matrix: 1 bug, fixed |
| [`agents/`](agents/README.md) | Routines, standing assignments, function calls and their steps | 8 bugs, fixed; each guard checked by a mutant |
| `calendar-copies/` | Provider copies, redaction, scan fencing and late guest links | TLC: no invariant failures with guards; case matrix found source redaction and fencing gaps, fixed |

## Bugs found and fixed

| # | Bug | Fix | Test |
| --- | --- | --- | --- |
| 1 | The orphan-file collector can erase a file a record write attached after its snapshot | `worker/files.ts`: recheck references under the row lock | model only: the window is inside one statement |
| 2 | The local store can leave a media-type sidecar after erasure | `file-storage/local.ts`: the link and the sidecar, and the erase, run under a per-key lock | model only: the window is inside one request |
| 3 | Merging B into A while an event B cites is deleted leaves A showing the retracted value | `memory/events.ts`: re-read citing records under the locks until stable | `test/db/merge.test.ts` |
| 4 | `source/disconnect` turns an uninstalling (or uninstalled) extension back into `disabled`, cancelling its cleanup | `sources/service.ts`: 409 outside installed states | `test/api/sources.test.ts` |
| 5 | Workspace deletion can finish an uninstall before its uninstall hook is queued | `extension-runtime/queue.ts`: the last disconnect finishes only after the uninstall job | `test/api/member-connections.test.ts` |
| 6 | Pausing a routine deadlocks with its agent task completing | `agent-runtime/tasks.ts` `lockTaskCaller`: every path that ends a task (close, claim, delivery, expiry) locks the run before the session, turn or task; expiry ends one task per transaction and rechecks it under the locks | `test/api/agent-tasks.test.ts` |
| 7 | `forget` can leave a model/tool result or run output written during the erase | none needed: `main` removed `forget` (#247) | — |
| 8 | A change coalesces into the job carrying an agent's answer, losing it | `extension-runtime/queue.ts`: never merge into an agent-result job | `test/api/change-triggers.test.ts` |
| 9 | Reconnect leaves invocations waiting on an agent task alive | `extensions/connections.ts`: cancel waiting jobs and their tasks | `test/api/member-connections.test.ts` |
| 10 | An extension's agent answer deadlocks with (or slips past) a control transition | `lockTaskCaller`: take the extension lock shared, first | `test/api/agent-tasks.test.ts` |
| 11 | The `caller_stopped` cancel leaves the dead attempt open | `extension-runtime/queue.ts`: close open attempts | `test/api/routine-tools.test.ts` |

## Second pass: every case specified

Each folder's README ends with a states × events matrix ("Case matrix"):
every cell is a transition, a deliberate refusal, or impossible, with
file:line. The empty cells gave five more bugs, all fixed:

| # | Bug | Fix | Test |
| --- | --- | --- | --- |
| 12 | An upgrade that drops a webhook route leaves its binding active forever, holding its account hint | `extensions/service.ts`: retire bindings of routes the adopted release doesn't declare | `test/api/webhooks.test.ts` |
| 13 | A delete committing during the consolidator's insert leaves a pending suggestion naming the deleted record | `worker/consolidate.ts`: drop new rows whose record died, in a fresh statement (the foreign key's lock covers later deletes) | `test/db/consolidator.test.ts` |
| 14 | A run that dies on its last attempt fails in the claim without counting toward the "keeps failing" pause | `worker/routines.ts`: shared `countFailure` | `test/api/routines.test.ts` |
| 15 | Configure and cleanup runs can wait on an agent task: the answer can't be delivered, and a waiting cleanup escapes every cancel rule | `extension-runtime/queue.ts`: `stageAgentTask` refuses them | `test/api/agent-tasks.test.ts` |
| 16 | The deploy-time binding migration's uninstall leaves member connections active and secrets live | `workspaces/binding-migration.ts`: disconnect and retire as an admin uninstall does; cancel the disconnect hooks an uninstalled installation can't run | `test/db/binding-migration.test.ts` |

## Review by Codex

A Codex (GPT-6.2-Astra) review of the branch found:

- **Agent maintenance timed out turns and then expired tasks in one
  transaction**, holding a turn while waiting for its run, which a pause
  holds while it waits for that turn. Maintenance now commits the turn
  timeouts first. Test: `test/api/agent-tasks.test.ts`, "pauses a routine
  while agent maintenance times out its task's turn".
- **Expiry locked several tasks' callers in one transaction**, an order a
  member removal doesn't share; and it **never rechecked** a task whose
  last delivery renewed its lease while expiry waited. Each task now
  expires in its own transaction, rechecked under its locks. Test: "leaves
  a task alone whose last delivery renewed its lease while expiry waited".
- The binding migration queued **disconnect hooks that can't run** on an
  uninstalled installation (now cancelled, with the reason); the sidecar
  fix (bug 2) left a **crash window** (now a per-key lock); the
  consolidator's `for share` was **stronger than needed** (removed).
- Not changed: retraction can take a newly found record out of order on its
  second read and deadlock with a second merge. Every caller runs in
  `withWrite`, which retries a deadlock victim, so the cost is one retry in
  a rare double race.

The matrices also list the cases that need a product decision (marked
"NEEDS PRODUCT DECISION" in each README); none of those were changed.

Every test except 1 and 2 forces the interleaving deterministically and
fails without its fix. The per-folder READMEs have the traces with
file:line (as of the commit that added them), and the suspected issues that
need a product decision.
