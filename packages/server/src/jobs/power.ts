import {
  type InputSchema,
  inputSchema,
  JOB_SWEEP_DEFAULT_STARTS,
  type JobPowerChange,
  type JobRecordFilter,
  type JobTriggerSource,
} from '@retainer/shared';
import { sameValue } from '../idempotency.js';
import { addsOutsideContacts } from '../job-runtime/plan-rules.js';
import type { JobVersion } from '../job-runtime/types.js';

const subset = (after: readonly unknown[], before: readonly unknown[]) =>
  after.every((item) => before.some((previous) => sameValue(item, previous)));

/** New plans may use the member's existing CRM access without a decision. */
export function recordOnlyJob(version: JobVersion): boolean {
  const grant = version.grant_ceiling;
  return (
    !grant.model &&
    !grant.calendar &&
    !grant.calls &&
    !grant.messages &&
    !grant.tools.length &&
    grant.records.every(({ operation }) =>
      ['records.get', 'records.query', 'records.patch'].includes(operation),
    ) &&
    Object.values(version.intent_steps).every(({ operation }) => operation === 'records.patch')
  );
}

/** One-off work can use the author's connected accounts, without contacting anyone. */
export function directOneOff(version: JobVersion): boolean {
  const grant = version.grant_ceiling;
  return (
    !grant.calls &&
    !grant.messages &&
    grant.tools.every(
      ({ connection, effectClass }) => connection === 'member' && effectClass !== 'send',
    )
  );
}

/** Compare executable authority, not the text or implementation of a plan. Unknown
 * filter or account changes require a decision. Compare against the live version. */
export function jobPowerChanges(live: JobVersion, candidate: JobVersion): JobPowerChange[] {
  const before = live.grant_ceiling;
  const after = candidate.grant_ceiling;
  const changes: JobPowerChange[] = [];
  if (!subset(after.records, before.records))
    changes.push({ code: 'records', text: 'Access to additional record types or actions' });
  if (!subset(after.tools, before.tools))
    changes.push({ code: 'tools', text: 'New tools or tool actions' });
  if (after.model && !before.model) changes.push({ code: 'model', text: 'Can use AI models' });
  if (after.calendar && !before.calendar)
    changes.push({ code: 'calendar', text: 'Can read calendars' });
  // Publishing a voice version is its own decision, so a new pin alone adds nothing.
  const calling = (calls: typeof after.calls) => calls && [calls.agentId, calls.numberId];
  if (after.calls && !sameValue(calling(after.calls), calling(before.calls)))
    changes.push({ code: 'calls', text: 'New phone or Voice access' });
  if (
    after.messages &&
    (!before.messages ||
      after.messages.numberId !== before.messages.numberId ||
      !subset(after.messages.templates, before.messages.templates))
  )
    changes.push({ code: 'whatsapp', text: 'New WhatsApp sender or templates' });
  const accountIdentity = (
    binding: NonNullable<JobVersion['grant_ceiling']['triggerMember']>['accounts'][number],
  ) => {
    const { releaseDigest: _release, ...identity } = binding;
    return identity;
  };
  if (
    after.triggerMember?.userId !== before.triggerMember?.userId ||
    !subset(
      (after.triggerMember?.accounts ?? []).map(accountIdentity),
      (before.triggerMember?.accounts ?? []).map(accountIdentity),
    )
  )
    changes.push({ code: 'acting_member', text: 'Different acting member or accounts' });
  if (before.fence && !withinFence(before.fence, after.fence))
    changes.push({ code: 'fence', text: 'Changes to the recipient family restriction' });
  if (
    candidate.record_action &&
    candidate.record_action.objectTypeId !== live.record_action?.objectTypeId
  )
    changes.push({ code: 'record_action', text: 'New record action audience' });
  if (!subset(Object.values(candidate.intent_steps), Object.values(live.intent_steps)))
    changes.push({ code: 'action_kinds', text: 'Additional action kinds' });
  if (!withinInput(live.input_schema, candidate.input_schema))
    changes.push({ code: 'input', text: 'Changed input permissions' });
  if (live.rules?.stopWhen && !withinStop(live.rules.stopWhen, candidate.rules?.stopWhen))
    changes.push({ code: 'stop_rule', text: 'Changes to the stop rule' });
  if ((candidate.rules?.sendGapHours ?? 0) < (live.rules?.sendGapHours ?? 0))
    changes.push({ code: 'send_gap', text: 'Can send messages more frequently' });
  for (const [key, label] of [
    ['maxRuns', 'runs'],
    ['maxDays', 'days'],
    ['maxSends', 'sends'],
    ['runSeconds', 'seconds per run'],
  ] as const) {
    if (candidate.limits[key] > live.limits[key])
      changes.push({
        code: 'limit',
        key,
        before: live.limits[key],
        after: candidate.limits[key],
        text: `Raises the limit from ${live.limits[key]} to ${candidate.limits[key]} ${label}`,
      });
  }
  return changes;
}
export function addsJobPower(live: JobVersion, candidate: JobVersion): boolean {
  return jobPowerChanges(live, candidate).length > 0;
}

/** Removing fields or tightening the accepted values of retained fields adds no power. */
function inputNarrows(before: InputSchema, after: InputSchema): boolean {
  if (
    (before.type !== after.type && !(before.type === 'number' && after.type === 'integer')) ||
    (after.nullable && !before.nullable)
  )
    return false;
  if (after.type === 'object') {
    const properties = after.properties ?? {};
    return (
      (before.required ?? []).every(
        (key) => !Object.hasOwn(properties, key) || after.required?.includes(key),
      ) &&
      Object.entries(properties).every(([key, field]) => {
        const prior = before.properties?.[key];
        return !!prior && inputNarrows(prior, field);
      })
    );
  }
  if (after.type === 'array')
    return (
      !!before.items &&
      !!after.items &&
      (after.maxItems ?? Infinity) <= (before.maxItems ?? 0) &&
      inputNarrows(before.items, after.items)
    );
  return (after.maxLength ?? Infinity) <= (before.maxLength ?? Infinity);
}

function withinInput(before: unknown, after: unknown) {
  if (sameValue(before, after)) return true;
  const old = inputSchema.safeParse(before);
  const next = inputSchema.safeParse(after);
  return old.success && next.success && inputNarrows(old.data, next.data);
}

/** Family relation changes can widen access to related CRM records, even
 * when they remove recipients. Addresses may be removed or renamed, and keys reordered. */
function withinFence(
  before: NonNullable<JobVersion['grant_ceiling']['fence']>,
  after: JobVersion['grant_ceiling']['fence'],
) {
  return (
    !!after &&
    !addsOutsideContacts(before, after) &&
    subset(after.family, before.family) &&
    subset(before.family, after.family) &&
    (!after.calendarEntryField || after.calendarEntryField === before.calendarEntryField)
  );
}

type Stop = NonNullable<NonNullable<JobVersion['rules']>['stopWhen']>;

/** A filter made only of alternatives can be flattened without changing its meaning. */
function disjuncts(filter: JobRecordFilter): JobRecordFilter[] {
  if (Object.keys(filter).length !== 1 || !Array.isArray(filter.or)) return [filter];
  return filter.or.flatMap((term) =>
    term && typeof term === 'object' && !Array.isArray(term) ? disjuncts(term) : [filter],
  );
}

/** Stopping more often reduces power. Each old alternative must still
 * imply one of the new alternatives. */
function withinStop(before: Stop, after: Stop | undefined): boolean {
  if (!after || before.objectTypeId !== after.objectTypeId) return false;
  const alternatives = disjuncts(after.filter);
  return disjuncts(before.filter).every((old) =>
    alternatives.some((candidate) => withinFilter(candidate, old)),
  );
}

/** A conjunction can add restrictions without introducing a new audience. */
function conjuncts(filter: JobRecordFilter): unknown[] {
  return Object.entries(filter).flatMap(([key, value]) =>
    key === 'and' && Array.isArray(value)
      ? value.flatMap((term) =>
          term && typeof term === 'object' && !Array.isArray(term)
            ? conjuncts(term)
            : [{ [key]: value }],
        )
      : [{ [key]: value }],
  );
}
function withinFilter(before: JobRecordFilter | undefined, after: JobRecordFilter | undefined) {
  return subset(conjuncts(before ?? {}), conjuncts(after ?? {}));
}

/** Recognize equal-frequency clock moves for simple schedules, and conservative filter narrowing. */
export function withinTriggerPower(before: JobTriggerSource, after: JobTriggerSource): boolean {
  if (sameValue(before, after)) return true;
  if (before.kind === 'schedule' && after.kind === 'schedule') {
    const [bm, bh, ...bd] = before.cron.split(/\s+/);
    const [am, ah, ...ad] = after.cron.split(/\s+/);
    const sameFrequency =
      before.cron === after.cron ||
      (/^\d+$/.test(bm ?? '') &&
        /^\d+$/.test(bh ?? '') &&
        /^\d+$/.test(am ?? '') &&
        /^\d+$/.test(ah ?? '') &&
        sameValue(bd, ad));
    if (!sameFrequency) return false;
    if (!before.records || !after.records) return !before.records && !after.records;
    const { filter: bf, maxStarts: bl, ...bs } = before.records;
    const { filter: af, maxStarts: al, ...as } = after.records;
    return (
      sameValue(bs, as) &&
      withinFilter(bf, af) &&
      (al ?? JOB_SWEEP_DEFAULT_STARTS) <= (bl ?? JOB_SWEEP_DEFAULT_STARTS)
    );
  }
  if (before.kind === 'record_change' && after.kind === 'record_change') {
    const { filter: bf, ...bs } = before;
    const { filter: af, ...as } = after;
    return sameValue(bs, as) && withinFilter(bf, af);
  }
  if (
    before.kind === 'record_event' &&
    after.kind === 'record_event' &&
    before.focus &&
    after.focus
  ) {
    return (
      before.objectTypeId === after.objectTypeId &&
      before.focus.objectTypeId === after.focus.objectTypeId &&
      withinFilter(before.focus.filter, after.focus.filter)
    );
  }
  return false;
}
