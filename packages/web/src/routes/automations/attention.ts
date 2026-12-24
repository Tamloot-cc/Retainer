import type {
  Allowed,
  AutomationItem,
  AutomationRef,
  AutomationReview,
  AutomationWorkspaceSetup,
} from '@retainer/shared';

type Reason = AutomationItem['attention'][number];
type FollowUp = NonNullable<AutomationItem['followUps']>[number];

/** The job-level reasons a list groups by, in the order they show. */
export const jobReasons = ['failing', 'external_action', 'question', 'missed_start'] as const;
export type JobReason = (typeof jobReasons)[number];

export type AttentionJob = {
  ref: AutomationRef;
  label: string | null;
  jobId?: string;
  retry?: Allowed;
};

/** One thing an automation needs from a person, with a single action. */
export type AttentionLine =
  | { kind: 'review'; review: AutomationReview }
  | { kind: 'setup'; setup: AutomationWorkspaceSetup }
  | { kind: 'plan'; reason: 'failure_pause' | 'blocked_trigger' }
  | {
      kind: 'jobs';
      reason: JobReason;
      jobs: AttentionJob[];
      /** How many in all; `jobs` holds only the newest few. */
      total: number;
    }
  | { kind: 'follow_up'; followUp: FollowUp }
  | { kind: 'other'; reason: Reason };

/**
 * What an automation in the Needs attention list asks for, one line per
 * decision: reviews first, then the plan's own problems, then its jobs
 * grouped by reason ("Omar Haddad and 11 others have errors"), then its
 * after-call follow-ups and anything else.
 */
export function attentionLines(item: AutomationItem): AttentionLine[] {
  const lines: AttentionLine[] = [];
  const reviews = item.reviews ?? (item.review ? [item.review] : []);
  for (const review of reviews) lines.push({ kind: 'review', review });
  for (const setup of item.setupRequests ?? []) {
    const covered = reviews.some(
      ({ kind, requestId }) =>
        requestId === setup.requestId ||
        (kind === 'job' && setup.step === 'job') ||
        (kind === 'voice' && setup.step === 'publish'),
    );
    if (!covered) lines.push({ kind: 'setup', setup });
  }
  for (const reason of ['failure_pause', 'blocked_trigger'] as const)
    if (item.attention.includes(reason)) lines.push({ kind: 'plan', reason });

  const own: AutomationItem['exceptions'] =
    item.ref.kind === 'job' || item.ref.kind === 'question'
      ? [
          {
            ref: item.ref,
            recordLabel: item.recordLabel,
            attention: item.attention,
            ...(item.ref.kind === 'job'
              ? { jobId: item.ref.id, actions: { retry: item.actions.retry } }
              : {}),
          },
        ]
      : [];
  const exceptions = [...own, ...item.exceptions];
  for (const reason of jobReasons) {
    const jobs = exceptions
      .filter(({ attention }) => attention.includes(reason))
      .map(({ ref, recordLabel, jobId, actions }) => ({
        ref,
        label: recordLabel,
        jobId,
        retry: actions?.retry,
      }));
    const total = item.attentionCounts[reason] ?? 0;
    if (total > 0) lines.push({ kind: 'jobs', reason, jobs, total });
  }

  const followUps = (item.followUps ?? []).filter(
    // An agent's own work is part of it, so what that work needs is in the lines above.
    ({ attention, review, owned }) => !owned && (attention.length > 0 || !!review),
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
