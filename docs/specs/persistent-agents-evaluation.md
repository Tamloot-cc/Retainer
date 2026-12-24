# Choosing a runtime for persistent agents

**Status** · Evaluation plan, 2026-12-24. No candidate has been selected or
tested under this plan. The [v1 product design](persistent-agents.md) defines
the behavior we need.

**Decision to make** — Which runtime lets Retainer reliably pursue a goal
across short runs with the least code and operational work for us to own?

Prefer a deployment that adds no subprocessor. Evaluate **self-hosted Restate**
alongside **Mastra, Absurd and DBOS**. A new service we operate has a cost
even when it adds no vendor access. Measure those two things separately.

## 1. Does Restate fit?

Yes, provisionally. [Restate's hosting comparison](https://docs.restate.dev/hosting/overview)
distinguishes three arrangements.

| Deployment | Who operates it | Evaluation |
| --- | --- | --- |
| Restate Cloud | Restate, in its environment | Leave out of the first round |
| Restate BYOC | Restate, in our cloud account | Leave out too. Owning the account alone does not settle vendor access |
| Self-hosted Restate | Us on hosted Retainer, the installer on Compose | Include and verify the actual data flows |

For hosted Retainer, run the Restate server and its storage under our control
in AWS. The server stays available between runs and [invokes our versioned
Lambda functions](https://docs.restate.dev/services/deploy/lambda) with our
own AWS identity. Lambda hosts the handlers. We still operate the coordinator,
its persistent storage, upgrades, backups and recovery. Exercise the same
handlers in Compose with a local Restate server and a persistent volume.

The question for each vendor is whether it processes personal data on our
behalf. Installing software alone doesn't establish that relationship.
Review the actual deployment, support access and contracts against the
applicable obligations, including [GDPR Articles 4(8) and 28](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng/).
Treat an unresolved data flow as an open question. Require a separate
decision before recommending a variant that needs a new subprocessor.

Check licensing separately. The [Restate server license](https://github.com/restatedev/restate/blob/main/LICENSE)
is BSL 1.1 with an additional use grant. Review the pinned release for hosted
use and Compose distribution. Keep Restate's deployment and invocation APIs
private. Customers define agents and assign work through Retainer's API.

### How to verify the boundary

Apply the same test to every candidate, including embedded SDKs.

1. List every process, destination, operator and credential. Trace where
   prompts, identifiers, tool arguments, results, logs, checkpoints and
   backups live, who can read them, and how to expire or delete them.
2. Use synthetic records with unique markers. Preload dependencies, turn off
   optional reporting and block outbound traffic except for the test
   services and necessary existing infrastructure. Capture DNS and connection
   attempts during startup, execution, errors, recovery and upgrades.
3. Check for required hosted coordination, diagnostics, crash reports,
   licensing calls and vendor support access. Record what each transmits.
   Distinguish a blocked optional version check from a required transfer of
   customer data. Network tests alone cannot establish contractual access.
4. Report **no new processor identified**, **needs investigation** or
   **requires a new processor**, with evidence and remaining uncertainty.

## 2. Compare four implementations of the same assignment

Keep the product contract fixed. Retainer owns agent definitions, assignment
goals, workspace access, channel ownership, business outcomes and external
action reconciliation. Each candidate may own as much scheduling, execution
state and recovery as it can reliably provide. Identify one authoritative
owner for every pending event, timer and execution checkpoint.

| Candidate | Smallest useful experiment | Question that could rule it out |
| --- | --- | --- |
| [Mastra durable agents](https://mastra.ai/docs/harness/durable-agents) | Use the installed SDK with workflow persistence. Recover an interrupted run from a fresh process by ID. | Can independent Lambda invocations recover safely without a permanent worker or additional messaging infrastructure? |
| [Absurd](https://earendil-works.github.io/absurd/sdks/typescript/) | Use the TypeScript SDK to save model and tool steps, enqueue work in the CRM transaction and process one batch per invocation. | Can we wake due work promptly and keep the agent loop simple without building a second scheduler? |
| [DBOS](https://docs.dbos.dev/architecture) | Checkpoint the same loop in Postgres and recover an interrupted workflow on another executor, without a hosted control plane. | How much coordination do we own when Lambda workers disappear or deployments overlap? |
| [Restate](https://docs.restate.dev/harness/agents) | Use one Virtual Object per assignment, with exclusive handlers for short runs. Test the native harness and a delayed reminder. | Can a reply or stop reach a waiting assignment promptly? Does eliminating execution code justify a second persistent store? |

**Baseline.** Start from the pinned [agent dependencies](../../packages/agent/package.json).
The [current agent](../../packages/agent/src/agent.ts) sets `durable: false`,
the [store](../../packages/agent/src/store.ts) enables only memory, and the
[turn loop](../../packages/agent/src/turn.ts) saves history per step. Trace
which crashes that already covers. Test Mastra's workflow recovery separately
from stream reconnection. Leave the live workspace Assistant unchanged.

Use one checkpoint mechanism per prototype. For example, if Absurd owns the
step log, call the model and tools as separate steps. Wrapping an entire
opaque agent turn in one retried step leaves sends inside it vulnerable to
repetition.

Keep Pi Durable in reserve if the model loop itself proves expensive to
maintain. Revisit self-hosted Inngest or Temporal if the finalists fail on
execution guarantees. Avoid expanding the first round without a specific gap.

## 3. Run the experiment in stages

1. **Screen the deployment.** Pin versions and record the source commit,
   license, required processes, data flows and any managed dependencies.
   Sketch both Compose and hosted AWS topologies. Distinguish a verified
   limitation from an untested deployment path.
2. **Build a common local test.** Use real Postgres, isolated test databases,
   a controllable clock where supported and a scripted model that issues
   ordinary tool calls. Run synthetic channel and calendar services outside
   the worker process so their receipts survive a crash. Keep the script in
   the test fixture. The agent definition contains no journey-specific code.
3. **Run the same failure cases on each viable prototype.** Restart actual
   processes and race concurrent requests. Inspect the provider receipts,
   CRM state and runtime history independently. Save instructions for
   reproducing failures.
4. **Verify the finalists.** Repeat the critical cases on isolated AWS Lambda
   and a clean Compose installation. Use the existing model proxy for a
   separate unscripted run with synthetic data. Report a local simulation as
   such until the hosted path has been exercised.

### The clinic scenario

Create the clinic coordinator from a definition supplied at runtime. Start
Dana's assignment on qualification. Send an introduction, watch for an X-ray
and schedule a reminder. Receive a reply and a member instruction to wait.
Call Dana, book during the call, record the outcome, send a confirmation and
finish. Run David's assignment at the same time.

Exercise two kinds of waiting. A reminder should end the run and let a new
run reconsider the latest facts. A pending call has a specific result to
correlate. Try suspending the tool if supported, or deliver its result as a
targeted event. Either design must accept a pause or new instruction while
waiting. No compute should remain allocated to the individual assignment
between events.

| Inject this failure or race | Evidence required |
| --- | --- |
| Deliver the same qualification twice concurrently | One live assignment and one introduction |
| Kill the worker after a model decision is saved, before dispatch | Resume the saved decision. No extra model call for that completed step |
| Accept a send, drop the response and kill the worker | Recover the receipt or reuse a provider key. Without either, show an unresolved action and prevent a second send |
| Commit a booking, then crash before saving the tool result | Recover the existing appointment without creating another |
| Deliver the X-ray, reminder and a reply together | One writer, all inputs accounted for and no obsolete follow-up |
| Deliver a call result twice while pausing | One recorded outcome, no new dispatch while paused and no lost input on resume |
| Expire a lease and let the old worker return | The old worker cannot commit or dispatch after ownership moves |
| Deploy a new build and edit instructions during a wait | Preserve pending work, record the version used and apply the new instructions on the next run |
| Race a reply with completion, then restart | The reply remains visible and completed work sends no further reminder |
| Stop Dana while David continues, including a second workspace with matching local keys | No cross-assignment or cross-workspace delivery, blocking or data exposure |

For systems with a second store, also interrupt delivery between the CRM
commit and runtime acceptance in both directions. Restore from backup and
show how to find and reconcile missing or duplicated work.

## 4. Decide from evidence

A candidate must preserve the [v1 guarantees](persistent-agents.md#8-reliability-and-recovery)
in both deployment modes. A duplicate external effect, lost reply or tenant
mix-up is a correctness failure. An untested case stays open. Document any
repair and include its cost in the comparison.

For each finalist, record the following under the same workload.

| Measure | What to report |
| --- | --- |
| Code we own | Handwritten runtime and adapter lines, responsibility by responsibility. Include leases, retries, recovery, scheduling and reconciliation left to Retainer |
| Operations | Extra services, idle capacity, persistent volumes, availability, migrations, restore procedure and upgrade behavior |
| Cost and performance | Idle cost, database writes and bytes per run, Lambda duration, repeated model calls, median and p95 wake latency and crash recovery time |
| Workload | Identical runs with one active assignment, a burst of 100 and 1,000 waiting. Record sample counts and test conditions |
| Data handling | Destinations, operator access, retention, deletion and processor assessment |
| Portability | Changes needed to export a waiting assignment and continue it on another runtime |

Return a short decision record with the tested versions, deployment diagrams,
failure matrix, measurements, reproducible commands and remaining unknowns.
Name the winner and the strongest reason to reject it.

**Tie-breaker.** Prefer the simplest Postgres-based option that passes.
Choose self-hosted Restate if it demonstrably removes enough scheduling,
concurrency and recovery work to justify operating it. If no candidate meets
the requirements, identify the smallest missing capability before proposing
a custom engine.
