import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import {
  type JobVersion,
  type KeyMode,
  type TriggerSource,
  triggerSourceSchema,
} from '../job-runtime/types.js';
import type { JobDraftRow } from './drafts.js';
import { currentRouting } from './edit-routing.js';
import { addsJobPower } from './power.js';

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

export async function jobPublicationRules(
  tx: Tx,
  workspace: string,
  plan: string,
  draft?: JobDraftRow,
) {
  const retained =
    draft?.routing_review?.kind === 'replace'
      ? []
      : (await currentRouting(tx, workspace, plan)).triggers.filter(
          ({ status }) => status === 'enabled',
        );
  return {
    rules: [...retained, ...(draft?.proposed_triggers ?? [])],
    preserveSchedule: retained.some(({ source }) => source.kind === 'schedule'),
  };
}

/** The owner consents to executable access, limits and start rules. */
export async function jobConsentScope(
  tx: Tx,
  workspace: string,
  version: JobVersion,
  { rules, preserveSchedule }: { rules: Rule[]; preserveSchedule: boolean },
) {
  // Preserved schedules keep their pending ticks and the zone that produced them.
  const [settings] = rules.some(({ source }) => source.kind === 'schedule')
    ? await tx<{ zone: string }[]>`select
        coalesce(v.consent_scope->>'zone',w.settings->>'timeZone','UTC') as zone
        from workspaces w left join job_plans p on p.workspace_id=w.id and p.id=${
          preserveSchedule ? version.plan_id : null
        }
        left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
        where w.id=${workspace}`
    : [];
  return {
    use: requestHash({
      input: version.input_schema,
      intent: Object.values(version.intent_steps).map(requestHash).sort(),
      authority: version.grant_ceiling,
      action: version.record_action?.objectTypeId ?? null,
      rules: version.rules,
    }),
    zone: settings?.zone ?? null,
    limits: version.limits,
    rules: [...new Set(rules.map(ruleScope))].sort(),
  };
}

export function withinJobConsent(grant: Scope, candidate: Scope) {
  return grant.use === candidate.use && withinConsentLimits(grant, candidate);
}

function withinConsentLimits(grant: Scope, candidate: Scope) {
  return (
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
  const covers = (granted: JobVersion) =>
    !!granted.consent_scope &&
    !granted.consent_withdrawn_at &&
    withinConsentLimits(granted.consent_scope, scope) &&
    !addsJobPower(granted, version);
  const [live] = await tx<JobVersion[]>`select v.* from job_plans p
    join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where p.workspace_id=${workspace} and p.id=${version.plan_id}`;
  if (!live || live.consented_by !== member || !covers(live)) return;
  // Reuse the root of the live grant so withdrawing that approval also
  // withdraws every version that relied on it, including after Undo.
  if (!live.consent_source_id) return live.approved_at && !live.withdrawn_at ? live.id : undefined;
  const [root] = await tx<JobVersion[]>`
    select * from job_plan_versions
    where workspace_id=${workspace} and plan_id=${version.plan_id}
      and id=${live.consent_source_id}
      and consented_by=${member} and consent_source_id is null
      and approved_at is not null and withdrawn_at is null`;
  if (root && covers(root)) return root.id;
}

export function scopedJobDigest(versionDigest: string, scope: Scope) {
  return requestHash({ versionDigest, scope });
}
