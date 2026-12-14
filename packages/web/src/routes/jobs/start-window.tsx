import { type JobStartAt, jobStartDeadline } from '@retainer/shared';
import { automationLanguage } from '../automations/copy.js';

const english = {
  schedule: 'Schedule job',
  scheduling: 'Scheduling…',
  scheduled: 'Scheduled',
  queued: 'Queued',
  missed: 'Missed start',
  newTime: 'Schedule again',
  acknowledge: 'Acknowledge missed start',
  cancel: 'Cancel scheduled job',
  timing: 'Start window',
  start: 'Start',
  close: 'Start before',
  explanation: 'The first run must begin within this window. Calls or messages may happen later.',
  missedExplanation: 'The job never started. Schedule it again to review a new time.',
  noRunsYet: 'No runs yet.',
  neverRan: 'This job never ran.',
  requested: 'Requested',
  now: 'Now',
};

const hebrew: typeof english = {
  schedule: 'תזמון משימה',
  scheduling: 'מתזמן…',
  scheduled: 'מתוזמנת',
  queued: 'בתור',
  missed: 'מועד ההתחלה הוחמץ',
  newTime: 'תזמון מחדש',
  acknowledge: 'אישור שמועד ההתחלה הוחמץ',
  cancel: 'ביטול משימה מתוזמנת',
  timing: 'חלון התחלה',
  start: 'התחלה',
  close: 'התחלה לפני',
  explanation:
    'ההרצה הראשונה צריכה להתחיל בחלון הזמן הזה. ייתכן ששיחות יתבצעו והודעות יישלחו מאוחר יותר.',
  missedExplanation: 'המשימה לא התחילה. אפשר לתזמן אותה מחדש ולבדוק מועד חדש.',
  noRunsYet: 'אין עדיין הרצות.',
  neverRan: 'המשימה לא רצה.',
  requested: 'מועד הבקשה',
  now: 'עכשיו',
};

export const jobTimingCopy = () => (automationLanguage() === 'he' ? hebrew : english);

export function JobStartWindow({ startAt }: { startAt: JobStartAt }) {
  const language = automationLanguage();
  const copy = jobTimingCopy();
  const format = new Intl.DateTimeFormat(language, {
    timeZone: startAt.timeZone,
    dateStyle: 'medium',
    timeStyle: 'long',
  });
  const start = new Date(startAt.at);
  const deadline = jobStartDeadline(start);
  return (
    <div
      className="space-y-0.5 wrap-anywhere"
      lang={language}
      dir={language === 'he' ? 'rtl' : 'ltr'}
    >
      <p>
        <bdi>
          <time dateTime={startAt.at}>{format.format(start)}</time>
        </bdi>
        {' · '}
        <bdi>{startAt.timeZone}</bdi>
      </p>
      <p>
        {copy.close}{' '}
        <bdi>
          <time dateTime={deadline.toISOString()}>{format.format(deadline)}</time>
        </bdi>
      </p>
      <p className="text-muted-foreground">{copy.explanation}</p>
    </div>
  );
}
