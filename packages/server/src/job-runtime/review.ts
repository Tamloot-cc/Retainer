import { requestHash } from '../idempotency.js';

type ReviewVersion = {
  id: string;
  plan_id: string;
  goal: string;
  completion_criteria: string;
  source_digest: string;
  sdk_version: string;
  input_schema: unknown;
  intent_steps: unknown;
  grant_ceiling: unknown;
  limits: unknown;
};

export function jobReviewDigest(version: ReviewVersion) {
  return requestHash({
    id: version.id,
    planId: version.plan_id,
    goal: version.goal,
    completionCriteria: version.completion_criteria,
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    inputSchema: version.input_schema,
    steps: version.intent_steps,
    grant: version.grant_ceiling,
    limits: version.limits,
  });
}
