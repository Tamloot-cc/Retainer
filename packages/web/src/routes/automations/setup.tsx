import type { AutomationStatus } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, Notice } from '../../ui/index.js';
import { BuildPreview } from '../builds/preview.js';
import { StoredJobDraftCard } from '../jobs/draft-review.js';
import { AutomationChangeCard } from './change.js';
import { automationCopy, automationLanguage } from './copy.js';

const labels = {
  propose_voice: ['Review Voice', 'בדיקת הקול'],
  publish_voice: ['Review Voice', 'בדיקת הקול'],
  consent: ['Review access', 'בדיקת גישה'],
  approve: ['Review plan', 'בדיקת התוכנית'],
  enable: ['Review activation', 'בדיקת הפעלה'],
  start: ['Review Start', 'בדיקת ההתחלה'],
  change: ['Review change', 'בדיקת שינוי'],
};

const states: Record<AutomationStatus['steps'][number]['state'], [string, string]> = {
  unavailable: ['Unavailable', 'לא זמין'],
  waiting_for_review: ['Waiting for review', 'ממתין לבדיקה'],
  waiting_for_publication: ['Waiting for publication', 'ממתין לפרסום'],
  waiting_for_line: ['Waiting for a line', 'ממתין לשיוך קו'],
  ready_to_prepare: ['Ready to prepare', 'אפשר להמשיך בהכנה'],
  checking: ['Checking', 'בבדיקה'],
  invalid: ['Needs changes', 'דורש תיקונים'],
  needs_consent: ['Needs consent', 'ממתין להסכמה'],
  needs_approval: ['Needs approval', 'ממתין לאישור'],
  needs_activation: ['Needs activation', 'ממתין להפעלה'],
  needs_start: ['Ready for Start review', 'ממתין לאישור התחלה'],
  approved: ['Approved', 'אושר'],
  enabled: ['Enabled', 'מופעל'],
  active: ['Live', 'פעיל'],
  paused: ['Paused', 'מושהה'],
  blocked: ['Blocked', 'חסום'],
  removed: ['Off', 'כבוי'],
  finished: ['Finished', 'הסתיים'],
  scheduled: ['Scheduled', 'מתוזמן'],
  expired: ['Expired', 'פג תוקף'],
  withdrawn: ['Withdrawn', 'נמשך'],
  superseded: ['Replaced', 'הוחלף'],
  cancelled: ['Cancelled', 'בוטל'],
};

export function AutomationSetup({
  requestId,
  inline = false,
  onContinue,
}: {
  requestId: string;
  inline?: boolean;
  onContinue?: ((id: string) => void) | undefined;
}) {
  const { session } = useWorkspace();
  const heading = useId();
  const copy = automationCopy();
  const language = automationLanguage() === 'he' ? 1 : 0;
  const query = useQuery({
    queryKey: [session.workspace.id, 'automations', 'setup', requestId],
    queryFn: ({ signal }) => api.getAutomationStatus(requestId, signal),
    refetchOnMount: 'always',
    refetchInterval: ({ state }) => (state.data && !state.data.complete ? 3000 : false),
    retry: false,
  });
  if (query.error) return <Notice error>{query.error.message}</Notice>;
  if (!query.data) return <Loading>{copy.loading}</Loading>;
  const setup = query.data;
  if (setup.change)
    return <AutomationChangeCard key={setup.revision} setup={setup} review={setup.change} />;
  const canContinue = setup.steps.some((step) =>
    ['ready_to_prepare', 'invalid', 'expired', 'withdrawn'].includes(step.state),
  );
  const voice = setup.steps.find(({ kind }) => kind === 'voice_agent')?.ref;
  const waitingForLine = setup.steps.some(({ state }) => state === 'waiting_for_line');
  return (
    <section aria-labelledby={heading} className="space-y-3 rounded-xl border border-border p-4">
      <div>
        <h2 id={heading} className="text-base font-semibold">
          <bdi>{setup.title}</bdi>
        </h2>
        {setup.jobSetup && (
          <p dir="auto" className="text-sm text-muted-foreground">
            {setup.jobSetup.goal}
          </p>
        )}
      </div>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 text-sm">
        {setup.steps.map((step) => (
          <div key={step.kind} className="contents">
            <dt>
              {step.kind === 'voice_agent'
                ? language
                  ? 'קול'
                  : 'Voice'
                : setup.jobSetup?.direction === 'inbound'
                  ? copy.afterCall
                  : language
                    ? 'משימה'
                    : 'Job'}
            </dt>
            <dd>
              <Badge>
                {step.kind === 'voice_agent' && step.state === 'active'
                  ? language
                    ? 'פורסם'
                    : 'Published'
                  : states[step.state][language]}
              </Badge>
            </dd>
          </div>
        ))}
      </dl>
      <p role="status" className={language ? 'sr-only' : 'text-sm text-muted-foreground'}>
        {language ? setup.steps.map(({ state }) => states[state][1]).join(' · ') : setup.next}
      </p>
      <div className="flex flex-wrap gap-2">
        {waitingForLine && voice && (
          <Button asChild touch size="small">
            <Link to="/voice-agents/$id" params={{ id: voice.id }} hash="phone-numbers">
              {language ? 'מספרי טלפון' : 'Phone numbers'}
            </Link>
          </Button>
        )}
        {setup.decisions.map((decision) => (
          <Button asChild key={decision.kind} touch size="small">
            <a href={decision.path} aria-describedby={heading}>
              {labels[decision.kind][language]}
            </a>
          </Button>
        ))}
        {canContinue &&
          session.agentAvailable &&
          (onContinue ? (
            <Button touch onClick={() => onContinue(requestId)}>
              {copy.continueSetup}
            </Button>
          ) : (
            <Button touch asChild>
              <Link to="/chat" search={{ new: 'automation', setup: requestId }}>
                {copy.continueSetup}
              </Link>
            </Button>
          ))}
      </div>
      {inline &&
        setup.steps.map((step) => {
          if (!step.draftId) return null;
          if (step.kind === 'voice_agent' && step.state === 'waiting_for_review')
            return <BuildPreview key={step.draftId} draftId={step.draftId} feature="voice_agent" />;
          if (
            step.kind === 'job' &&
            [
              'checking',
              'invalid',
              'needs_start',
              'needs_consent',
              'needs_approval',
              'needs_activation',
            ].includes(step.state)
          )
            return <StoredJobDraftCard key={step.draftId} draftId={step.draftId} />;
          return null;
        })}
    </section>
  );
}
