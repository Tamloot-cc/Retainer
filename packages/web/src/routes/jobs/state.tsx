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
import { automationCopy } from '../automations/copy.js';
import { useSimple } from '../developer.js';
import { stateReasonText } from './plain.js';

const states = {
  running: ['Running', 'neutral', CircleDot],
  waiting: ['Waiting', 'neutral', Clock],
  needs_you: ['Needs you', 'pending', MessageCircleQuestionMark],
  stuck: ['Stuck', 'error', CircleAlert],
  done: ['Done', 'success', CircleCheck],
  stopped: ['Stopped', 'neutral', CircleStop],
  expired: ['Expired', 'neutral', Hourglass],
} as const satisfies Record<
  JobState,
  readonly [string, 'neutral' | 'pending' | 'error' | 'success', typeof Clock]
>;

/** A job state in words, such as "Needs you". */
export const jobStateLabel = (state: JobState) => states[state][0];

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
  const copy = automationCopy(useSimple());
  if (startStatus === 'missed_start')
    return (
      <Badge tone={missedStartAcknowledgedAt ? 'neutral' : 'pending'}>
        {copy.reasons.missed_start}
      </Badge>
    );
  if (startStatus) return <Badge>{copy.states[startStatus]}</Badge>;
  const [label, tone] = states[state];
  return <Badge tone={tone}>{label}</Badge>;
}

/** A plan's status, with a self-pause called out. */
export function PlanStatusBadge({ plan }: { plan: Pick<JobPlan, 'status' | 'pausedReason'> }) {
  const simple = useSimple();
  // Why it paused is said beside it, where it can be acted on.
  if (plan.status === 'paused') return <Badge tone="pending">Paused</Badge>;
  if (plan.status === 'draft') return <Badge>Draft</Badge>;
  if (plan.status === 'archived') return <Badge>{simple ? 'Off' : 'Archived'}</Badge>;
  return <Badge tone="success">{simple ? 'On' : 'Active'}</Badge>;
}

const liveOrder = ['stuck', 'needs_you', 'running', 'waiting'] as const;

/** A plan's live jobs counted by state, attention first: "3 Stuck", "12 Waiting". */
export function LiveCounts({ stats }: { stats: Pick<JobPlanStats, 'live'> }) {
  const shown = liveOrder.filter((state) => stats.live[state] > 0);
  if (!shown.length) return <Badge>No live jobs</Badge>;
  return (
    <>
      {shown.map((state) => {
        const [label, tone] = states[state];
        return (
          <Badge key={state} tone={tone}>
            {stats.live[state]} {label.toLowerCase()}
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
  const [, , Icon] = states[job.state];
  const title = name === 'plan' ? job.name : (job.focus?.label ?? job.name);
  const live = isLive(job);
  // A Stuck job's timer is held until it is retried, so it promises no look.
  const timer = live && job.state !== 'stuck' ? job.timer : null;
  const reason = job.state === 'done' ? null : stateReasonText(job);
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
            Next look <RelativeTime at={timer.at} />
          </>
        ) : job.endedAt ? (
          <>
            Ended <RelativeTime at={job.endedAt} />
          </>
        ) : (
          <>
            Started <RelativeTime at={job.startedAt} />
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
