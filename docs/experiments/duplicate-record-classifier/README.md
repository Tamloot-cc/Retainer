# Decisions API: duplicate-record classification experiments

Ten rounds of experiments tested whether a model can filter duplicate-record
suggestions. This page keeps the findings. The raw data, harnesses and round
reports (24 MB) were removed from the tree on December 17, 2026. They stay in
the git history:

```sh
git checkout b81d9923 -- docs/experiments/duplicate-record-classifier
```

The current recommendation is a limited opt-in pilot in the owner's workspace, with human approval for every merge. The pilot has not been implemented or enabled.

## What the final benchmark showed

Of 100 genuine duplicate pairs, retrieval found 96 alongside 303 distinct pairs. The frozen 0.50 **source-link** cutoff narrowed those 399 candidates to 91 reviewable suggestions. It kept 89 genuine pairs and two false alarms, filtering out 301 distinct pairs and seven genuine duplicates. Both false suggestions cited a third entity’s former name. These are templated synthetic cases; real review time and accuracy remain open questions.

Round 10 failed its predefined zero-error gate. On reconsideration, the team recommended testing the tradeoff in a human-reviewed queue. Keep the policy frozen, show both records and the exact cited excerpt, measure review effort and outcomes, and sample withheld pairs. Broader rollout is a separate decision.

## Results at a glance

| Round | What it tested |
| --- | --- |
| 1 | Access, 200 synthetic pairs, context variants, questions, caching and stability |
| 2 | Historical retrieval, 80 fresh stories, a bounded check on one real workspace |
| 3 | Evidence-aware gates, development-only selection and a fresh holdout |
| 4 | Postgres full-text retrieval of fact mentions, and semantic filtering |
| 5 | Regression and stress matrix, HTTP failures and production URL parity |
| 6 | Faults in omitted metadata, and context size budgets |
| 7 | Frozen synthetic workspace and end-to-end retrieval benchmark |
| 8 | Paired wording comparison and frozen threshold selection |
| 9 | Audit of withheld duplicates, and direct questions per source |
| 10 | Final source-link cutoff and the pilot decision |

The main finding: complete-input results were stable, while hiding correcting
evidence caused false positive suggestions. The newest harness defers incomplete
or unknown context by default. Synthetic feasibility is established; accuracy on
independently adjudicated real positive pairs is still unverified.

The linked [feature spec](../../specs/duplicate-record-classifier.md) records
remaining gates and the proposed architecture. API details were checked against
the [official guide](https://developers.openai.com/api/docs/guides/decisions) and
[request/response reference](https://developers.openai.com/api/reference/resources/decisions/methods/create).
