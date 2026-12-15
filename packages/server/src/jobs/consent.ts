import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import {
  type JobVersion,
  type KeyMode,
  type TriggerSource,
  triggerSourceSchema,
} from '../job-runtime/types.js';

export type JobTriggerSpec =
  | TriggerSource
  | { kind: 'record_event'; objectId: string }
  | {
      kind: 'record_change';
      objectId: string;
      operation: 'create' | 'update';
      transition?: { fieldKey: string; enteredValue: string | number | boolean | null };
    };

type Rule = {
  mode: 'start' | 'wake';
  source: JobTriggerSpec;
  keyMode?: KeyMode | null | undefined;
};
type Scope = NonNullable<JobVersion['consent_scope']>;

export function normalizeTrigger({ source }: Rule) {
  return triggerSourceSchema.parse(
    'objectId' in source
      ? source.kind === 'record_event'
        ? { kind: 'record_event', objectTypeId: source.objectId }
        : {
            kind: 'record_change',
            objectTypeId: source.objectId,
            operation: source.operation,
            ...source.transition,
          }
      : source,
  );
}

export function ruleScope(rule: Rule) {
  const source = normalizeTrigger(rule);
  const keyMode =
    source.kind === 'schedule'
      ? source.records
        ? 'record'
        : 'occurrence'
      : source.kind === 'record_event' && rule.mode === 'start'
        ? 'record'
        : (rule.keyMode ?? null);
  return requestHash({ mode: rule.mode, source, keyMode });
}

/** Free-form intent or program changes cannot establish a narrower private use. */
export async function jobConsentScope(
  tx: Tx,
  workspace: string,
  version: JobVersion,
  rules: Rule[],
) {
  const [settings] = rules.some(({ source }) => source.kind === 'schedule')
    ? await tx<{ zone: string }[]>`select coalesce(settings->>'timeZone','UTC') as zone
        from workspaces where id=${workspace}`
    : [];
  return {
    use: requestHash({
      goal: version.goal,
      completion: version.completion_criteria,
      program: version.source_digest,
      sdk: version.sdk_version,
      input: version.input_schema,
      intent: version.intent_steps,
      authority: version.grant_ceiling,
      action: version.record_action,
      rules: version.rules,
    }),
    zone: settings?.zone ?? null,
    limits: version.limits,
    rules: [...new Set(rules.map(ruleScope))].sort(),
  };
}

export function withinJobConsent(grant: Scope, candidate: Scope) {
  return (
    grant.use === candidate.use &&
    (grant.zone ?? null) === (candidate.zone ?? null) &&
    candidate.rules.every((rule) => grant.rules.includes(rule)) &&
    candidate.limits.maxRuns <= grant.limits.maxRuns &&
    candidate.limits.maxDays <= grant.limits.maxDays &&
    candidate.limits.maxSends <= grant.limits.maxSends &&
    candidate.limits.runSeconds <= grant.limits.runSeconds
  );
}

export async function reusableJobConsent(
  tx: Tx,
  workspace: string,
  version: JobVersion,
  scope: Scope,
) {
  const member = version.grant_ceiling.triggerMember?.userId;
  if (!member) return undefined;
  const [latest] = await tx<Pick<JobVersion, 'id' | 'consent_scope' | 'consent_withdrawn_at'>[]>`
    select id,consent_scope,consent_withdrawn_at from job_plan_versions
    where workspace_id=${workspace} and plan_id=${version.plan_id}
      and consented_by=${member} and consent_scope is not null and consent_source_id is null
      and approved_at is not null and withdrawn_at is null
    order by consented_at desc,id desc limit 1`;
  if (
    latest?.consent_scope &&
    !latest.consent_withdrawn_at &&
    withinJobConsent(latest.consent_scope, scope)
  )
    return latest.id;
}

export function scopedJobDigest(versionDigest: string, scope: Scope) {
  return requestHash({ versionDigest, scope });
}
