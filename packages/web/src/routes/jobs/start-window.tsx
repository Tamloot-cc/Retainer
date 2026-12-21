import { useLingui } from '@lingui/react/macro';
import { type JobStartAt, jobStartDeadline } from '@retainer/shared';
import { useUiFormat } from '../../locales/format.js';

export function useJobTimingCopy() {
  const { t } = useLingui();
  return {
    schedule: t`Schedule job`,
    scheduling: t`Scheduling…`,
    newTime: t`Schedule again`,
    acknowledge: t`Acknowledge missed start`,
    cancel: t`Cancel scheduled job`,
    timing: t`Start window`,
    start: t`Start`,
    close: t`Start before`,
    explanation: t`The first run must begin within this window. Calls or messages may happen later.`,
    missedExplanation: t`The job never started. Schedule it again to review a new time.`,
    noRunsYet: t`No runs yet.`,
    neverRan: t`This job never ran.`,
    requested: t`Requested`,
    now: t`Now`,
  };
}

export function JobStartWindow({ startAt }: { startAt: JobStartAt }) {
  const copy = useJobTimingCopy();
  const format = useUiFormat();
  const timestamp = (date: Date) =>
    format.timestamp(
      date,
      { timeZone: startAt.timeZone, dateStyle: 'medium' },
      { timeZone: startAt.timeZone, timeStyle: 'long' },
    );
  const start = new Date(startAt.at);
  const deadline = jobStartDeadline(start);
  return (
    <div className="space-y-0.5 wrap-anywhere">
      <p>
        <bdi>
          <time dateTime={startAt.at}>{timestamp(start)}</time>
        </bdi>
        {' · '}
        <bdi>{startAt.timeZone}</bdi>
      </p>
      <p>
        {copy.close}{' '}
        <bdi>
          <time dateTime={deadline.toISOString()}>{timestamp(deadline)}</time>
        </bdi>
      </p>
      <p className="text-muted-foreground">{copy.explanation}</p>
    </div>
  );
}
