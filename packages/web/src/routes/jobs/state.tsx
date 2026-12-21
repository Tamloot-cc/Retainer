import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JobPlan, JobPlanStats, JobState, JobView } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import {
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleStop,
  Clock,
  Hourglass,
  MessageCircleQuestionMark,
} from 'lucide-react';
import { Entry, EntryText, RelativeTime } from '../../ui/entry.js';
import { Badge } from '../../ui/index.js';
import { useAutomationCopy } from '../automations/copy.js';
import { useSimple } from '../developer.js';
import { englishI18n } from '../records/words.js';
import { stateReasonText } from './plain.js';

const states = {
  running: [msg`Running`, 'neutral', CircleDot],
  waiting: [msg`Waiting`, 'neutral', Clock],
  needs_you: [msg`Needs you`, 'pending', MessageCircleQuestionMark],
  stuck: [msg`Stuck`, 'error', CircleAlert],
  done: [msg`Done`, 'success', CircleCheck],
  stopped: [msg`Stopped`, 'neutral', CircleStop],
  expired: [msg`Expired`, 'neutral', Hourglass],
} as const satisfies Record<
  JobState,
  readonly [MessageDescriptor, 'neutral' | 'pending' | 'error' | 'success', typeof Clock]
>;

/** A job state in words, such as "Needs you". */
export const jobStateLabel = (state: JobState, i18n = englishI18n()) => i18n._(states[state][0]);

/** Whether a job can still act. A missed start reads as ended even before the sweep closes it. */
export const isLive = (job: Pick<JobView, 'endedAt' | 'startStatus'>) =>
  !job.endedAt && job.startStatus !== 'missed_start';

/** How many of a plan's jobs are live. */
export const liveTotal = (stats: JobPlanStats) =>
  Object.values(stats.live).reduce((sum, value) => sum + value, 0);

/** How many of a plan's jobs have ended, whatever the outcome. */
export const endedTotal = (stats: JobPlanStats) =>
  stats.ended.reduce((sum, { count }) => sum + count, 0);

export function JobStateBadge({
  state,
  startStatus,
  missedStartAcknowledgedAt,
}: Pick<JobView, 'state' | 'startStatus' | 'missedStartAcknowledgedAt'>) {
  const { i18n } = useLingui();
  const copy = useAutomationCopy();
  if (startStatus === 'missed_start')
    return (
      <Badge tone={missedStartAcknowledgedAt ? 'neutral' : 'pending'}>
        {copy.reasons.missed_start}
      </Badge>
    );
  if (startStatus) return <Badge>{copy.states[startStatus]}</Badge>;
  const [label, tone] = states[state];
  return <Badge tone={tone}>{i18n._(label)}</Badge>;
}

/** A plan's status, with a self-pause called out. */
export function PlanStatusBadge({ plan }: { plan: Pick<JobPlan, 'status' | 'pausedReason'> }) {
  const { t } = useLingui();
  const simple = useSimple();
  // Why it paused is said beside it, where it can be acted on.
  if (plan.status === 'paused')
    return (
      <Badge tone="pending">
        <Trans>Paused</Trans>
      </Badge>
    );
  if (plan.status === 'draft')
    return (
      <Badge>
        <Trans>Draft</Trans>
      </Badge>
    );
  if (plan.status === 'archived') return <Badge>{simple ? t`Off` : t`Archived`}</Badge>;
  return <Badge tone="success">{simple ? t`On` : t`Active`}</Badge>;
}

const liveOrder = ['stuck', 'needs_you', 'running', 'waiting'] as const;

/** A plan's live jobs counted by state, attention first: "3 Stuck", "12 Waiting". */
export function LiveCounts({ stats }: { stats: Pick<JobPlanStats, 'live'> }) {
  const { i18n } = useLingui();
  const shown = liveOrder.filter((state) => stats.live[state] > 0);
  if (!shown.length)
    return (
      <Badge>
        <Trans>No live jobs</Trans>
      </Badge>
    );
  return (
    <>
      {shown.map((state) => {
        const [label, tone] = states[state];
        return (
          <Badge key={state} tone={tone}>
            {stats.live[state]} {i18n._(label).toLowerCase()}
          </Badge>
        );
      })}
    </>
  );
}

/**
 * One job in a list: the record it works on (or, on a record's page, its
 * plan), its state, and what comes next or how it ended.
 */
export function JobRow({ job, name = 'record' }: { job: JobView; name?: 'record' | 'plan' }) {
  const { i18n } = useLingui();
  const [, , Icon] = states[job.state];
  const title = name === 'plan' ? job.name : (job.focus?.label ?? job.name);
  const live = isLive(job);
  // A Stuck job's timer is held until it is retried, so it promises no look.
  const timer = live && job.state !== 'stuck' ? job.timer : null;
  const reason = job.state === 'done' ? null : stateReasonText(job, i18n);
  return (
    <Entry
      icon={Icon}
      title={
        <>
          <Link to="/jobs/$jobId" params={{ jobId: job.id }} className="font-medium underline">
            {title}
          </Link>
          <JobStateBadge {...job} />
        </>
      }
      time={
        job.startAt && job.startStatus ? (
          <RelativeTime at={job.startAt.at} />
        ) : timer ? (
          <>
            <Trans>Next look</Trans> <RelativeTime at={timer.at} />
          </>
        ) : job.endedAt ? (
          <>
            <Trans>Ended</Trans> <RelativeTime at={job.endedAt} />
          </>
        ) : (
          <>
            <Trans>Started</Trans> <RelativeTime at={job.startedAt} />
          </>
        )
      }
    >
      {reason ? (
        <EntryText>{reason}</EntryText>
      ) : timer ? (
        <EntryText>{timer.reason}</EntryText>
      ) : job.outcome ? (
        <EntryText>{job.outcome}</EntryText>
      ) : null}
    </Entry>
  );
}
