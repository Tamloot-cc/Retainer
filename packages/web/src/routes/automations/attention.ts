import type {
  AutomationItem,
  AutomationRef,
  AutomationReview,
  AutomationWorkspaceSetup,
} from '@retainer/shared';

type Reason = AutomationItem['attention'][number];
type FollowUp = NonNullable<AutomationItem['followUps']>[number];

/** The job-level reasons a list groups by, in the order they show. */
export const jobReasons = ['stuck', 'external_action', 'question', 'missed_start'] as const;
export type JobReason = (typeof jobReasons)[number];

export type AttentionJob = { ref: AutomationRef; label: string | null };

/** One thing an automation needs from a person, with a single action. */
export type AttentionLine =
  | { kind: 'review'; review: AutomationReview }
  | { kind: 'setup'; setup: AutomationWorkspaceSetup }
  | { kind: 'plan'; reason: 'failure_pause' | 'blocked_trigger' }
  | {
      kind: 'jobs';
      reason: JobReason;
      jobs: AttentionJob[];
      /** How many in all, or null when the list holds only the newest few. */
      total: number | null;
    }
  | { kind: 'follow_up'; followUp: FollowUp }
  | { kind: 'other'; reason: Reason };

/**
 * What an automation in the Needs attention list asks for, one line per
 * decision: reviews first, then the plan's own problems, then its jobs
 * grouped by reason ("Omar Haddad and 11 others are stuck"), then its
 * after-call follow-ups and anything else.
 */
export function attentionLines(item: AutomationItem): AttentionLine[] {
  const lines: AttentionLine[] = [];
  const reviews = item.reviews ?? (item.review ? [item.review] : []);
  for (const review of reviews) lines.push({ kind: 'review', review });
  for (const setup of item.setupRequests ?? []) {
    const covered = reviews.some(
      ({ kind }) =>
        (kind === 'job' && setup.step === 'job') || (kind === 'voice' && setup.step === 'publish'),
    );
    if (!covered) lines.push({ kind: 'setup', setup });
  }
  for (const reason of ['failure_pause', 'blocked_trigger'] as const)
    if (item.attention.includes(reason)) lines.push({ kind: 'plan', reason });

  // A job or a question in the list is its own exception.
  const own: AutomationItem['exceptions'] =
    item.ref.kind === 'job' || item.ref.kind === 'question'
      ? [{ ref: item.ref, recordLabel: item.recordLabel, attention: item.attention }]
      : [];
  const exceptions = [...own, ...item.exceptions];
  // The list carries the newest five jobs that need attention, and the reasons of all of them.
  const sampled = item.exceptions.length;
  const complete = item.counts ? item.counts.attention <= sampled : sampled < 5;
  const unionReasons = jobReasons.filter((reason) => item.attention.includes(reason));
  const onlyReason = (reason: JobReason) =>
    unionReasons.every((other) => other === reason) &&
    item.exceptions.every(({ attention }) => attention.length === 1 && attention[0] === reason);
  for (const reason of jobReasons) {
    const jobs = exceptions
      .filter(({ attention }) => attention.includes(reason))
      .map(({ ref, recordLabel }) => ({ ref, label: recordLabel }));
    // Jobs of the plan need this too, but none is among the newest few: say so without names.
    if (!jobs.length) {
      if (item.ref.kind === 'plan' && item.attention.includes(reason))
        lines.push({ kind: 'jobs', reason, jobs: [], total: null });
      continue;
    }
    const total = complete
      ? jobs.length
      : onlyReason(reason) && item.counts
        ? item.counts.attention
        : null;
    lines.push({ kind: 'jobs', reason, jobs, total });
  }

  const followUps = (item.followUps ?? []).filter(
    ({ attention, review }) => attention.length > 0 || !!review,
  );
  for (const followUp of followUps) lines.push({ kind: 'follow_up', followUp });

  const shown = new Set<Reason>([
    'failure_pause',
    'blocked_trigger',
    ...jobReasons,
    ...(reviews.some(({ kind }) => kind === 'job') ? (['review'] as const) : []),
    ...(reviews.some(({ kind }) => kind === 'voice') ? (['voice_review'] as const) : []),
    ...(followUps.length ? (['follow_up'] as const) : []),
  ]);
  for (const reason of item.attention)
    if (
      !shown.has(reason) &&
      !lines.some((line) => line.kind === 'other' && line.reason === reason)
    )
      lines.push({ kind: 'other', reason });
  return lines;
}
