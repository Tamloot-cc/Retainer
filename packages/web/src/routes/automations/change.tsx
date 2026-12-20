import type {
  AutomationChangeDecision,
  AutomationChangeReview,
  AutomationControlAction,
  AutomationStatus,
} from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Checkbox, Notice, Radio } from '../../ui/index.js';
import { useSimple } from '../developer.js';
import { useJobWords } from '../jobs/model.js';
import { startText } from '../jobs/plain.js';
import { automationLanguage } from './copy.js';

export const changeLabels: Record<AutomationControlAction, [string, string]> = {
  pause: ['Pause', 'השהיה'],
  resume: ['Resume', 'חידוש'],
  stop: ['Stop job', 'עצירת משימה'],
  disable: ['Disable rule', 'כיבוי כלל'],
  remove_follow_up: ['Remove follow-up', 'הסרת מעקב'],
  archive: ['Archive', 'העברה לארכיון'],
  restore_archive: ['Restore', 'שחזור'],
  delete: ['Delete permanently', 'מחיקה לצמיתות'],
};

export function AutomationChangeCard({
  setup,
  review,
}: {
  setup: AutomationStatus;
  review: AutomationChangeReview;
}) {
  const simple = useSimple();
  const lang = automationLanguage(simple) === 'he' ? 1 : 0;
  const label =
    review.action === 'stop' && review.component.kind === 'plan'
      ? (['Stop all jobs', 'עצירת כל המשימות'] as const)[lang]
      : changeLabels[review.action][lang];
  const { session } = useWorkspace();
  const client = useQueryClient();
  const heading = useId();
  const outcomeRef = useRef<HTMLDivElement>(null);
  const { objects } = useJobWords(!!review.impact.rules?.length);
  const [live, setLive] = useState<'finish' | 'stop'>();
  const submitted = useRef<{ fingerprint: string; key: string } | undefined>(undefined);
  const mutation = useMutation({
    mutationFn: (input: AutomationChangeDecision) =>
      api.decideAutomationChange(setup.requestId, input),
    onSettled: () => client.invalidateQueries({ queryKey: [session.workspace.id] }),
  });
  const { action, state, impact, cleanup, receipt } = review;
  const effectiveReceipt = receipt ?? mutation.data;
  const counts = effectiveReceipt?.impact ?? impact;
  const ready = state === 'pending' && !effectiveReceipt;
  const dismissible = (state === 'stale' || state === 'blocked') && !effectiveReceipt;
  useEffect(() => {
    if (mutation.data) outcomeRef.current?.focus();
  }, [mutation.data]);
  const choose = (decision: 'approve' | 'decline', form?: FormData) => {
    if (mutation.isPending) return;
    const held = form?.get('held');
    const common = { expectedRevision: setup.revision, impact: review.digest };
    const input =
      decision === 'decline'
        ? { ...common, decision }
        : {
            ...common,
            decision,

            ...(live && { live }),
            ...(decision === 'approve' &&
              (held === 'run' || held === 'discard') && { held: held as 'run' | 'discard' }),
            ...(form?.has('resumeLive') && { resumeLive: true as const }),
            ...(form?.has('irreversible') && { irreversible: true as const }),
            ...(decision === 'approve' &&
              impact.rules && { rules: form?.getAll('rules').map(String) ?? [] }),
          };
    const fingerprint = JSON.stringify(input);
    if (submitted.current?.fingerprint !== fingerprint)
      submitted.current = { fingerprint, key: crypto.randomUUID() };
    mutation.mutate({ ...input, idempotencyKey: submitted.current.key });
  };
  const approve = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    choose('approve', new FormData(event.currentTarget));
  };
  const outcome =
    effectiveReceipt?.decision === 'decline' || state === 'cancelled'
      ? ['Review closed.', 'הבדיקה נסגרה.'][lang]
      : state === 'stale'
        ? [
            'The automation changed. Prepare a fresh review.',
            'האוטומציה השתנתה. יש להכין בדיקה חדשה.',
          ][lang]
        : cleanup?.remaining
          ? ['Change applied. Existing jobs are stopping.', 'השינוי הוחל. המשימות הקיימות נעצרות.'][
              lang
            ]
          : effectiveReceipt && ['Change applied.', 'השינוי הוחל.'][lang];
  const liveChoices = [
    ['finish', ['Let them finish', 'לאפשר למשימות להסתיים']],
    ['stop', ['Stop them too', 'לעצור גם את המשימות']],
  ] as const;
  const heldChoices = [
    ['run', ['Run held work', 'להריץ עבודה ממתינה']],
    ['discard', ['Discard held work', 'לבטל עבודה ממתינה']],
  ] as const;

  return (
    <section aria-labelledby={heading} className="space-y-4 rounded-xl border border-border p-4">
      <div>
        <h2 id={heading} className="text-base font-semibold">
          {label}
        </h2>
        <p className="text-sm text-muted-foreground">
          <bdi>{setup.title}</bdi>
          {impact.line && (
            <>
              {' '}
              · <bdi dir="ltr">{impact.line}</bdi>
            </>
          )}
        </p>
      </div>
      <div ref={outcomeRef} role="status" tabIndex={-1} className="text-sm">
        {outcome}
        {cleanup && (
          <>
            {' '}
            · <bdi>{cleanup.stopped}</bdi> {['jobs stopped', 'משימות נעצרו'][lang]}
          </>
        )}
      </div>
      {impact.keepsAnswering && (
        <p className="text-sm">
          {action === 'remove_follow_up'
            ? [
                'Reception keeps answering. New calls will no longer start this follow-up.',
                'המענה לשיחות ימשיך. שיחות חדשות לא יפעילו את המעקב הזה.',
              ][lang]
            : ['Reception keeps answering.', 'המענה לשיחות ימשיך.'][lang]}
        </p>
      )}
      {action === 'archive' && (
        <p className="text-sm">
          {
            [
              'This automation will be closed to new work. Its history stays available.',
              'האוטומציה תיסגר לעבודה חדשה. ההיסטוריה תישאר זמינה.',
            ][lang]
          }
        </p>
      )}
      {!!impact.channels.length && (
        <p className="text-sm">
          {['Affected channels', 'ערוצים שיושפעו'][lang]}
          {' · '}
          {impact.channels
            .map(
              (channel) =>
                ({
                  phone: ['Phone', 'טלפון'],
                  web: ['Web', 'אינטרנט'],
                  text: ['Messaging', 'הודעות'],
                  outbound: ['Outbound Jobs', 'משימות עם שיחות יוצאות'],
                })[channel][lang],
            )
            .join(' · ')}
        </p>
      )}
      <ul className="space-y-1 text-sm">
        {counts.live > 0 && (
          <li>
            {counts.live}{' '}
            {review.component.kind === 'voice_agent'
              ? [
                  counts.live === 1 ? 'open conversation' : 'open conversations',
                  counts.live === 1 ? 'שיחה פתוחה' : 'שיחות פתוחות',
                ][lang]
              : [
                  counts.live === 1 ? 'live job' : 'live jobs',
                  counts.live === 1 ? 'משימה פעילה' : 'משימות פעילות',
                ][lang]}
          </li>
        )}
        {counts.scheduled > 0 && (
          <li>
            {counts.scheduled} {['scheduled starts', 'התחלות מתוזמנות'][lang]}
          </li>
        )}
        {counts.held > 0 && (
          <li>
            {counts.held} {['queued items', 'פריטים ממתינים'][lang]}
            {['archive', 'remove_follow_up', 'disable'].includes(action) &&
              [' will be discarded', ' יבוטלו'][lang]}
          </li>
        )}
        {(counts.unread || counts.lateCalls > 0) && (
          <li>
            {
              [
                'More work may arrive from events not yet processed.',
                'עבודה נוספת עשויה להגיע מאירועים שעדיין לא עובדו.',
              ][lang]
            }
          </li>
        )}
        {counts.admitted > 0 && (
          <li>
            {counts.admitted}{' '}
            {
              [
                'actions already admitted may still finish.',
                'פעולות שכבר אושרו עדיין עשויות להסתיים.',
              ][lang]
            }
          </li>
        )}
      </ul>
      {impact.inventory && (
        <details open className="text-sm">
          <summary className="min-h-11 content-center cursor-pointer">
            {['Data that will be deleted', 'נתונים שיימחקו'][lang]}
          </summary>
          <ul>
            {Object.entries(impact.inventory)
              .filter(([, count]) => count > 0)
              .map(([kind, count]) => (
                <li key={kind}>
                  <bdi>
                    {count} {kind.replace(/([A-Z])/g, ' $1').toLowerCase()}
                  </bdi>
                </li>
              ))}
          </ul>
        </details>
      )}
      {impact.blockers.length > 0 && !effectiveReceipt && (
        <Notice error>
          <ul>
            {impact.blockers.map(({ code, message }) => (
              <li key={code}>{message}</li>
            ))}
          </ul>
        </Notice>
      )}
      {mutation.error && <Notice error>{mutation.error.message}</Notice>}
      {dismissible && (
        <Button
          touch
          type="button"
          variant="outline"
          disabled={mutation.isPending}
          onClick={() => choose('decline')}
        >
          {mutation.isPending
            ? ['Saving…', 'שומר…'][lang]
            : ['Dismiss review', 'סגירת הסקירה'][lang]}
        </Button>
      )}
      {ready && (
        <form onSubmit={approve} className="space-y-3">
          {impact.liveChoice && (
            <fieldset disabled={mutation.isPending}>
              <legend className="text-sm font-medium">
                {['Existing jobs', 'משימות קיימות'][lang]}
              </legend>
              <div className="space-y-2">
                {liveChoices.map(([value, name]) => (
                  <Radio
                    key={value}
                    variant="option"
                    name="live"
                    value={value}
                    label={name[lang]}
                    required
                    checked={live === value}
                    onChange={() => setLive(value)}
                  />
                ))}
              </div>
            </fieldset>
          )}
          {live === 'finish' && impact.finishResumesLive && (
            <Checkbox
              variant="card"
              name="resumeLive"
              required
              disabled={mutation.isPending}
              label={
                [
                  'Resume the existing jobs so they can finish.',
                  'לחדש את המשימות הקיימות כדי שיוכלו להסתיים.',
                ][lang]
              }
            />
          )}
          {impact.heldChoice && (
            <fieldset disabled={mutation.isPending}>
              <legend className="text-sm font-medium">{['Held work', 'עבודה ממתינה'][lang]}</legend>
              <div className="space-y-2">
                {heldChoices.map(([value, name]) => (
                  <Radio
                    key={value}
                    variant="option"
                    name="held"
                    value={value}
                    label={name[lang]}
                    required
                  />
                ))}
              </div>
            </fieldset>
          )}
          {impact.rules && (
            <fieldset disabled={mutation.isPending} className="space-y-2">
              <legend className="text-sm font-medium">
                {['Start rules to turn on', 'כללי התחלה להפעלה'][lang]}
              </legend>
              <p className="text-sm text-muted-foreground">
                {impact.rules.length
                  ? [
                      'We don’t know which rules were on when this was archived. Any you leave unchecked stay off.',
                      'לא ידוע אילו כללים היו פעילים בעת ההעברה לארכיון. כללים שלא יסומנו יישארו כבויים.',
                    ][lang]
                  : [
                      'Its earlier rules can’t be turned back on. After restoring, add a start rule or start it by hand.',
                      'אי אפשר להפעיל מחדש את הכללים הקודמים. לאחר השחזור יש להוסיף כלל התחלה או להתחיל ידנית.',
                    ][lang]}
              </p>
              {impact.rules.map((rule) => {
                const { title, text } = startText(
                  rule.source,
                  objects,
                  rule.mode,
                  rule.keyMode ?? undefined,
                  simple,
                );
                return (
                  <Checkbox
                    key={rule.id}
                    variant="card"
                    name="rules"
                    value={rule.id}
                    label={title}
                    description={text}
                  />
                );
              })}
            </fieldset>
          )}
          {action === 'delete' && (
            <Checkbox
              variant="card"
              name="irreversible"
              required
              disabled={mutation.isPending}
              label={
                ['I understand this deletion is permanent.', 'ברור לי שהמחיקה היא לצמיתות.'][lang]
              }
            />
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              touch
              type="button"
              variant="outline"
              disabled={mutation.isPending}
              onClick={() => choose('decline')}
            >
              {['Cancel', 'ביטול'][lang]}
            </Button>
            <Button
              touch
              type="submit"
              variant={
                ['delete', 'remove_follow_up', 'stop'].includes(action) ? 'destructive' : 'primary'
              }
              disabled={mutation.isPending}
            >
              {mutation.isPending ? ['Saving…', 'שומר…'][lang] : label}
            </Button>
          </div>
        </form>
      )}
      {effectiveReceipt?.state === 'removed' && review.planId && (
        <Link
          to="/jobs/plans/$planId"
          params={{ planId: review.planId }}
          className="inline-flex min-h-11 items-center text-sm underline"
        >
          {['Follow-up history', 'היסטוריית מעקב'][lang]}
        </Link>
      )}
    </section>
  );
}
