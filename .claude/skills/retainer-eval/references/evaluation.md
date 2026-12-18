# Evaluation protocol

## Workspace coverage

Build a table before interacting with the workspace:

| Automation/version | Trigger and chain | Eligible persona and path | Required tools/grants | Expected effects | Coverage |
| --- | --- | --- | --- | --- | --- |

Use the actual published version and effective capabilities at execution time. Inspect the full inventory, including workflows initiated by a message, email, call, record change, time, manual enrollment, and the effects of another automation. For scheduled automations, distinguish enabled but untriggered, pending schedule, and missed due time. For every excluded path record why it cannot be exercised by this identity or within this run.

Use actual channel boundaries: an accepted provider request is insufficient to establish delivery or receipt; a successful job is insufficient to prove that its intended downstream effect occurred.

## Persona and scenario generation

Adapt personas to the workspace domain and realistic customer goals. Example dimensions:

- Cooperative, decisive person with ordinary requests.
- Busy, terse or intermittently reachable person who misses calls or replies late.
- Indecisive person who changes plans or reschedules, then references prior commitments through another channel.
- Detail-oriented, multilingual or confused person where relevant, asking clarification and supplying information in fragments.
- Person explicitly declining a communication or service, with later contacts and pending work checked against that decision.

Choose combinations that cover actual branches rather than a fixed checklist. Each persona has a stable name, preferred language, situation, truth facts, communication style, desired outcome and boundaries. Same controlled contact details across personas. Use synthetic facts. A persona's plan can specify conditional behavior for observed replies. Preserve that person's continuity for the whole journey.

Write expected user-visible outcomes and state invariants before execution. Distinguish an explicit requirement from an exploratory observation. The evaluator should consider semantic meaning as well as mechanically verifiable facts, such as exact send count and booking state. For subjective assertions, quote short transcript excerpts and explain the verdict. An automation may choose legitimate alternative wording or behavior.

## Timing options

- **Live:** actual provider/network and actual runtime scheduling. Observe delivery, identity resolution, trace and downstream state.
- **Accelerated live:** supported test clock or isolated earlier synthetic timestamps cause the actual runtime and model to process events in shortened intervals. Verify causal order, local time and time-window semantics. Do not mutate shared production clocks or shorten published automation intervals merely to obtain a passing eval.
- **Simulation:** isolated fixtures exercise trigger/plan logic or scheduler rules without external effects. State which model, tool, provider and persistence operations were mocked or absent. Simulated outcomes cannot establish live provider delivery or real execution fidelity.

Select the smallest reliable mode for each assertion. Combine real channel smoke/journey runs with fast isolated boundary tests when time is a constraint. If no supported way to accelerate the actual path exists, report the limitation and keep the live case scheduled or use simulation for the timing assertion.

## Evidence and judging

Keep one private manifest and assertion ledger per evaluation. Include stable scenario and assertion IDs so reruns can be compared. Use a structure such as:

```json
{
  "run_id": "unique-run-id",
  "workspace_id": "workspace-id",
  "identity_ref": "private-profile-path",
  "automation_inventory": [],
  "scenarios": [
    {
      "id": "scenario-id",
      "persona": {},
      "person_record_id": null,
      "mode": "live",
      "baseline": {},
      "target_automation_versions": [],
      "assertions": [
        {
          "id": "expected-outcome-id",
          "expected": "specific observable behavior",
          "actual": null,
          "status": "pending",
          "evidence": [],
          "failure_class": null
        }
      ]
    }
  ],
  "cleanup": {}
}
```

Extend the manifest with trigger coverage, starting state, baseline channel cursors, effective grants, and relevant timestamps as they become known.

For each assertion log:

- expected behavior and actual behavior;
- status: pass, fail, pending, inconclusive or excluded;
- action/interaction timestamps in UTC and workspace timezone where significant;
- provider message IDs, call SID/status, thread IDs and transcript or recording references;
- Retainer person, job/run, action, event, record and timeline IDs;
- before/after state, delivery count and duplicate effects;
- reproducibility and failure classification.

Capture evidence from the workspace and independently from the external identity. Record refused, skipped or failed calls to tools with their error and actual permitted capability. Poll downstream state to convergence within an explicit bound; leave long future assertions pending rather than reporting a pass.

For each material failure ask: Can the current supported plan and appropriately authorized tools achieve the desired behavior? Was the intended tool available and correctly used? Does a minimal correct automation reproduce the wrong result? Does the provider or evaluation identity explain the discrepancy? Product gaps need stronger evidence than a plausible design concern; where possible cite the relevant API behavior or source and run a focused discriminating test. Assess the baseline independently of any fix.

Common cross-automation assertions include identity continuity, correct trigger enrollment, deduplication, coordination around outstanding tasks and appointments, updating the same record/thread, accurate use of prior facts, cancellation of obsolete work, tool authority, retry semantics, and consistency between customer-visible promises and stored state.

## Report

Summarize:

1. Workspace, identity readiness, mode and run window.
2. Coverage counts and the map of reachable paths, exercised branches and explicit exclusions.
3. Persona outcomes and assertion counts (pass/fail/pending/inconclusive/excluded).
4. Priority findings classified into product, workspace plan/access, environment or inconclusive. Attach exact evidence and a proposed direction.
5. Cleanup, residual records/history/jobs, channel restoration and rerun instructions.

Use a private directory for run artifacts. Keep only scoped synthetic conversation and record evidence needed to reproduce findings. Preserve results before resetting a persona or changing automation versions.
