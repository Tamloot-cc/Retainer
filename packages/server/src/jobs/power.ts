import type { JobRecordFilter, JobTriggerSource } from '@retainer/shared';
import { requestHash } from '../idempotency.js';
import type { JobVersion } from '../job-runtime/types.js';

const equal = (a: unknown, b: unknown) => requestHash(a ?? null) === requestHash(b ?? null);
const subset = (after: readonly unknown[], before: readonly unknown[]) =>
  after.every((item) => before.some((previous) => equal(item, previous)));

/** Compare executable authority, not the text or implementation of a plan. Unknown
 * filter or account changes require a decision. Compare against the live version. */
export function addsJobPower(live: JobVersion, candidate: JobVersion): boolean {
  const before = live.grant_ceiling;
  const after = candidate.grant_ceiling;
  if (
    !subset(after.records, before.records) ||
    !subset(after.tools, before.tools) ||
    (after.model && !before.model) ||
    (after.calendar && !before.calendar) ||
    (after.calls && !equal(after.calls, before.calls)) ||
    (after.messages &&
      (!before.messages ||
        after.messages.numberId !== before.messages.numberId ||
        !subset(after.messages.templates, before.messages.templates))) ||
    !equal(after.triggerMember, before.triggerMember) ||
    (before.fence && !equal(after.fence, before.fence)) ||
    (candidate.record_action &&
      candidate.record_action.objectTypeId !== live.record_action?.objectTypeId) ||
    !subset(Object.values(candidate.intent_steps), Object.values(live.intent_steps)) ||
    !equal(candidate.input_schema, live.input_schema) ||
    (live.rules?.stopWhen && !equal(live.rules.stopWhen, candidate.rules?.stopWhen)) ||
    (candidate.rules?.sendGapHours ?? 0) < (live.rules?.sendGapHours ?? 0)
  )
    return true;
  return (['maxRuns', 'maxDays', 'maxSends', 'runSeconds'] as const).some(
    (key) => candidate.limits[key] > live.limits[key],
  );
}

/** A conjunction can add restrictions without introducing a new audience. */
function withinFilter(before: JobRecordFilter | undefined, after: JobRecordFilter | undefined) {
  if (!before || Object.keys(before).length === 0) return true;
  if (equal(before, after)) return true;
  return !!after && Array.isArray(after.and) && after.and.some((term) => equal(term, before));
}

/** Recognize equal-frequency clock moves for simple schedules, and conservative filter narrowing. */
export function withinTriggerPower(before: JobTriggerSource, after: JobTriggerSource): boolean {
  if (equal(before, after)) return true;
  if (before.kind === 'schedule' && after.kind === 'schedule') {
    const [bm, bh, ...bd] = before.cron.split(/\s+/);
    const [am, ah, ...ad] = after.cron.split(/\s+/);
    const sameFrequency =
      before.cron === after.cron ||
      (/^\d+$/.test(bm ?? '') &&
        /^\d+$/.test(bh ?? '') &&
        /^\d+$/.test(am ?? '') &&
        /^\d+$/.test(ah ?? '') &&
        equal(bd, ad));
    if (!sameFrequency) return false;
    if (!before.records || !after.records) return !before.records && !after.records;
    const { filter: bf, maxStarts: bl, ...bs } = before.records;
    const { filter: af, maxStarts: al, ...as } = after.records;
    return equal(bs, as) && withinFilter(bf, af) && (al ?? 100) <= (bl ?? 100);
  }
  if (before.kind === 'record_change' && after.kind === 'record_change') {
    const { filter: bf, ...bs } = before;
    const { filter: af, ...as } = after;
    return equal(bs, as) && withinFilter(bf, af);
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
