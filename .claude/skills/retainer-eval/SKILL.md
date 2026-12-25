---
name: retainer-eval
description: Stress-test an entire Retainer workspace through realistic synthetic person journeys, using one controlled WhatsApp/voice phone number and email address. Use for automation evals, cross-channel journeys, incoming and outgoing calls, accelerated scheduling tests, testing automation instructions and granted tools, and finding product gaps that workspace automation changes cannot resolve.
---

# Retainer workspace eval

Act as a test controller, a synthetic customer, and an independent evaluator. Keep their knowledge separate. The customer acts on its persona and what the workspace has actually communicated. The controller knows plans and internal state. The evaluator grades against assertions written before the journey.

Read [evaluation protocol](references/evaluation.md) for scenario design, evidence and triage. Read [identity and adapters](references/identity.md) for provisioning, reset and channel operations. When the change under test is a prompt (Retainer's text, an agent's instructions or a plan's), start with the [prompt eval](references/prompt-eval.md): many simulated conversations per version, then a small live run. Use the installed Retainer CLI skill and current CLI help for the target workspace.

## 1. Discover and establish scope

- Resolve the workspace by ID and verify access. Establish whether live test interactions and synthetic CRM writes are authorized. For an explicitly authorized eval, perform routine steps autonomously.
- Start with `retainer automation list --workspace WORKSPACE` and `retainer automation capabilities --workspace WORKSPACE`. Inventory all automations, their published versions, enabled state, enrollment and triggers, schedules, execution jobs, tools/capabilities and grants. Also discover the schema, channels, voice agents/lines, provider connections and other automation entry points available in the workspace. Follow pagination.
- Build a map of which automations this person can influence, directly or through subsequent effects, and what would trigger them. Include disabled, unreachable and conditional paths with explanations. Preserve existing configuration as the initial system under test.
- Inspect relevant jobs, job runs and actions, and schema and person timeline through the CLI or MCP. Confirm channel destinations belong to the workspace. Identify any path likely to contact a third party, book a real appointment or modify real data. Use an authorized test workspace or isolated synthetic route for such paths. Exclude paths that cannot safely be isolated and record the coverage gap.

## 2. Claim one identity and establish a baseline

- Load the evaluator identity profile. Verify the same E.164 number is used for sending and receiving WhatsApp and making and receiving real calls, and the same address for sending and receiving email. Perform channel readiness probes against controlled endpoints when needed. Do not silently substitute another identity or claim live coverage from a simulator.
- Claim the identity using `scripts/eval-session.py` before any live interactions. Hold the exclusive claim across personas, workspace operations, waiting jobs and cleanup.
- Resolve the person by exact normalized phone and email. Check existing records, associations and ownership. Create a synthetic person via the normal Retainer workflow if no matching test person exists. Reuse only a confirmed evaluator-owned record. Resolve conflicts before proceeding.
- Decide whether each scenario requires continuity or a fresh baseline. Snapshot the person, linked records, facts, timeline, jobs, messages, appointments, and relevant provider cursors. Follow the reset protocol in the reference when a fresh baseline is needed. Preserve the previous run's evidence first. Confirm the actual residual history before describing a reset as clean.

## 3. Build the workspace test matrix

Plan a compact suite of distinct personas and journeys based on the reachable automation map. Aim for broad trigger, branch, tool, channel, and cross-automation coverage with relatively few journeys. Include realistic normal behavior, hesitation, changes of mind, nonresponse, follow-up and channel switching where relevant. Vary language and communication style when the workspace supports them.

For each scenario write:

- Persona, motivation, behavior, initial knowledge and starting CRM state.
- Trigger conditions, actions and expected timing, with checkpoints that can branch on actual replies.
- Expected user-visible behavior, allowed actions, expected CRM state, and prohibited duplicate or premature effects.
- Relevant automation IDs/versions, channel, required grants, and evidence needed for each assertion.

Run personas sequentially with this identity. Do not artificially reveal automation instructions to the customer.

## 4. Execute and observe

- Use the verified WhatsApp, voice and email adapters to send, receive and inspect real interactions. The bundled Twilio voice adapter uses OpenAI GPT-Live 1.2 for adaptive phone personas with full-duplex speech in either direction. Use a scripted call with macOS speech synthesis for exact regression probes. Provide the Live persona only its customer facts, preferences, goals and realistic behavior; retain its observed transcript and independently transcribed audio for judging.
- Trigger normal customer actions first. Use supported synthetic records and timestamps or a virtual clock for time-dependent scenarios when appropriate. Read current time and workspace timezone. Preserve ordering and relative intervals. Record whether a run is live, accelerated through actual execution, or simulated.
- Observe all affected jobs and automations through their actual outcomes, including scheduled or cascading work. Wait or advance supported test time. Capture exact execution and provider IDs, transcripts, state transitions and actual effects. Check every assertion against evidence, including duplicate effects and missed obligations.
- Settle all evaluator-owned work before transitioning personas. Stop or cancel evaluator-owned future work if the scenario is over and the user authorized that cleanup. Record anything still pending.
- Prefer a minimal reproducible follow-up when an outcome is ambiguous. Keep live effects within the authorized test identity and workspace. Use existing review gates and workspace elevation when needed.

## 5. Diagnose and report

Grade the workspace as a whole and per scenario. Report coverage, observed assertions, failures, pending work and evidence. Distinguish these failure classes:

- **Retainer product gap** — a necessary behavior cannot be implemented using supported automation configuration, tools and grants, or correct configuration still fails because the platform does not honor it. Establish the reason against actual capabilities, execution evidence and, when available, code or a minimal reproducer.
- **Automation plan or access gap** — the workspace plan, instructions, enrollment, schedule, channel setup or tool grant can be corrected with supported workspace mechanisms. Identify the applicable plan and concrete correction.
- **Environment or evaluator limitation** — provider, test identity, clock, harness or missing evidence prevents a valid outcome assessment. Identify the missing proof.
- **Inconclusive** — more evidence is needed to classify the failure. Explain the smallest discriminating test.

Report meaningful failures with severity, observed behavior, expected behavior, reproduction, evidence and likely owner. Do not silently patch the workspace during the baseline evaluation. If fixes are authorized, record the revision, rerun the affected scenario and neighboring assertions, and report changes separately.

Save the report and artifact references in private run storage. Verify cleanup, restore evaluator-side temporary routing, and release the identity only when its use has settled.
