# Short deploy pause

**Proposed 28 November 2026.** Hosted deploys that carry a migration pause the service for about 10 minutes. This spec accepts a pause and lists the upgrades that bring it to about one minute, each with its estimated saving.

## Decision

A deploy with a migration stops the service, migrates and starts again. We keep that model because it lets a migration change anything in one step, with no rule that it must work with the previous build.

- **Goal:** a pause of about one minute or less.
- **Not a goal:** zero interruption for migrations. The online-table and restricted-read paths in [Deployment availability](deployment-availability.md) stay as they are and are not extended.
- **Unchanged:** code-only deploys already roll out with no pause.

## Current state

Six production deploys carried migrations on 27–28 November 2026. Four took 25–28 minutes and followed the same timeline, measured below. Two took the fast drain and paused for 4 min 41 s and 5 min 22 s. Times are UTC.

- **Pause:** 9 min 47 s with the API in maintenance on the four slow deploys.
- **Background work held:** about 19 min 30 s, from stopping the workers to restarting them.
- **Frequency:** 14 migrations (0151–0164) landed in four days. None qualified for the online-table path, which accepts only migrations that create independent tables.

Phases inside the pause, from [run 46149093493](https://github.com/Tamloot-cc/retainer-cloud/actions/runs/46149093493) (28 November, 13:35:34 to 13:45:21):

| Phase                                   | Time      |
| --------------------------------------- | --------: |
| Switch gateway routes to maintenance    | 30 s      |
| Stop the HTTP functions                 | 6 s       |
| Wait out the function timeouts          | 5 min 7 s |
| Close writer admission, check leases    | 6 s       |
| Migrate                                 | 6 s       |
| Checks before upload                    | 24 s      |
| Upload nine functions, one at a time    | 2 min 13 s|
| Verify the upload, open admission       | 20 s      |
| Restart ten functions, one at a time    | 26 s      |
| Switch gateway routes back              | 29 s      |
| **Total**                               | **9 min 47 s** |

Before the pause starts, the deployer also waits 10 minutes with the workers stopped and the API still serving.

## Why the fast drain did not run

Writer admission can end the drain in seconds once nothing is writing. It did so on 24 November (3.47 s) and on two of the six deploys above. On the other four it was skipped, and the deployer waited out the 15-minute timers instead.

**Cause.** The deployer asks once whether the system is idle, immediately after stopping the workers (`writer_admission_fast_ready` in `retainer-cloud/infra/aws/drain-writers.sh`). A "busy" answer is final for that deploy.

**Evidence.** The executor runs every minute at second 19 and holds a writer lease while it runs. An idle pass takes 15 s. On the three 28 November deploys the check landed inside a pass, and the pass ran longer than usual because it picked up the deploy's own canary job, which is submitted at the same moment.

| Idle check | Executor pass in flight       | Idle again after |
| ---------- | ----------------------------- | ---------------: |
| 13:25:36   | 13:25:19 → 13:25:56 (36 s)    | 20 s             |
| 12:45:37   | 12:45:20 → 12:45:58 (38 s)    | 21 s             |
| 04:55:31   | 04:55:19 → 04:55:51 (32 s)    | 20 s             |
| 12:49:19 (27 Nov) | none recorded          | unknown          |

The 27 November check fell on the second the schedules fire, and no executor pass was logged. Its cause is not established.

**A second single attempt.** After the cutover the deployer tries to close admission once (`writer_admission_fast_close`). If one request is still in flight, it falls back to the timers with the API already in maintenance, which could make the pause about 15 minutes.

## Upgrades

Savings are estimates taken from the phase table above. Each "pause after" assumes the upgrades above it are done.

| # | Upgrade                                              | Saves        | Pause after  | Where           | Size   |
| - | ---------------------------------------------------- | -----------: | -----------: | --------------- | ------ |
| — | Today                                                | —            | 9 min 47 s   |                 |        |
| 1 | Poll the idle check and the close                    | 5 min 7 s    | 4 min 40 s   | retainer-cloud  | Small  |
| 2 | Update, stop and start the functions in parallel     | about 2 min 20 s | about 2 min 20 s | retainer-cloud | Small  |
| 3 | Refuse requests in the app instead of rerouting      | about 1 min  | about 1 min 20 s | both repos  | Medium |
| 4 | Move or parallelize checks inside the pause          | about 25 s   | about 55 s   | retainer-cloud  | Small  |

### 1. Poll the idle check and the close

- **Change:** repeat the idle check every few seconds while the API keeps serving, until it passes or the existing timed cutover arrives. After the cutover, retry the close for about 40 seconds (the API timeout plus a margin) before falling back to the timers.
- **Estimate:** removes the 5 min 7 s timeout wait. The result matches [run 46167894189](https://github.com/Tamloot-cc/retainer-cloud/actions/runs/46167894189), which took the fast drain on 28 November and paused for 4 min 41 s.
- **Also:** removes the 10-minute wait before the pause. The whole deploy drops from about 27 minutes to about 12, and background work is held for about 5 minutes instead of 19.
- **Limit:** a routine or agent turn that is running keeps the system busy. The deployer then waits, with the API serving, as it does today.

### 2. Run the function calls in parallel

- **Change:** update the nine functions at once, and do the same for the stop and restart calls. Keep the checksum check per function.
- **Estimate:** upload 2 min 13 s → about 20 s; restart 26 s → about 3 s; stop 6 s → about 2 s.
- **Risk:** a failed update leaves a mix of old and new code. The functions are stopped at that point, and rerunning the deploy already recovers from it.

### 3. Refuse requests in the app instead of rerouting the gateway

- **Change:** leave the gateway routes alone. Closing writer admission makes the HTTP functions answer with the maintenance response themselves; opening it restores service.
- **Estimate:** removes both route switches (30 s and 29 s).
- **Verified:** the API, accounts and extensions handlers already return the maintenance response when admission is denied (`withHttpWriter` in `packages/server/src/lambda/writer-admission.ts`).
- **To design:**
  - The HTTP functions must keep running during the pause, so they are no longer set to zero concurrency.
  - New code must refuse requests until admission opens for it.
  - The agent function has its own URL and does not use this fence; it keeps stopping by concurrency.
  - Recovery and the timed fallback keep the gateway maintenance route.

### 4. Move or parallelize checks inside the pause

- **Change:** run the pinned extension version proofs before the pause, and run the per-function verification calls in parallel.
- **Estimate:** about 25 of the 44 seconds. Which checks need the migrated schema is not yet reviewed.

### Supporting changes

These do not shorten the pause on their own.

- **Start the canary after the workers restart.** Today it is submitted as the workers stop and extends the executor pass by about 20 seconds.
- **A stop signal for long jobs.** Routines and agent turns can run up to 15 minutes. A "finish and stop claiming" signal makes upgrade 1 dependable when one is running.

## Considered and not proposed

- **Staged versions and alias switching.** Production has no aliases; only a hand-run script for memory-only changes exists. Parallel upload gets nearly the same saving for far less work.
- **Widening the online path to more migration types.** It needs every migration to work with the previous build, which is the rule this spec declines.
- **Holding requests during the pause.** The API could wait for the reopen instead of refusing. Revisit once the pause is under a minute.
- **Batching migrations into fewer deploys.** It lowers how often the pause happens but delays shipping.

## Order and acceptance

1. Ship upgrades 1 and 2 together in `retainer-cloud`, with the canary change.
2. Design and ship upgrade 3, with the stop signal for long jobs.
3. Decide on upgrade 4 from the measured pause after step 2.

After each step, read the pause from the phase timestamps in the deploy summary of the next production deploy that carries a migration: `edge-cutover` to `edge-restored`. Step 1 is accepted at under 3 minutes, step 2 at under 90 seconds. Extend the cloud deployer's failure-at-each-boundary tests to cover a busy idle check, a busy close and a failed parallel update.
