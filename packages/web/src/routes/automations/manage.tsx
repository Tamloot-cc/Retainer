import type { AutomationControlOption, AutomationRef } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, EntryTime, Notice } from '../../ui/index.js';
import { changeLabels } from './change.js';
import { automationCopy, automationLanguage } from './copy.js';
import { AutomationSetup } from './setup.js';

export function AutomationManagement({
  target,
  actions,
  resourceRevision,
}: {
  target: AutomationRef;
  actions?: AutomationControlOption['action'][];
  resourceRevision?: string | null;
}) {
  const { session, accounts, staff } = useWorkspace();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [applied, setApplied] = useState<string>();
  const lang = automationLanguage() === 'he' ? 1 : 0;
  const copy = automationCopy();
  const request = useRef<{ fingerprint: string; key: string } | undefined>(undefined);
  const [cursor, setCursor] = useState<string>();
  const query = useQuery({
    queryKey: [session.workspace.id, 'automations', 'manage', target, cursor, resourceRevision],
    queryFn: ({ signal }) => api.getAutomation(target, { signal, historyCursor: cursor }),
    enabled: !!accounts && !staff && canMutate(session),
  });
  const prepare = useMutation({
    mutationFn: (option: AutomationControlOption) => {
      const fingerprint = JSON.stringify([target, option]);
      if (request.current?.fingerprint !== fingerprint)
        request.current = { fingerprint, key: crypto.randomUUID() };
      return api.requestAutomationChange({
        target,
        ...option,
        idempotencyKey: request.current.key,
      });
    },
    onSuccess: (result) => {
      request.current = undefined;
      if (result.applied) {
        setApplied(result.requestId);
        void client.invalidateQueries({ queryKey: [session.workspace.id] });
        return;
      }
      return navigate({
        to: '/automations/decide/$requestId',
        params: { requestId: result.requestId },
      });
    },
  });
  const details = query.data;
  if (query.error) return <Notice error>{query.error.message}</Notice>;
  if (!details) return null;
  const { history, voice } = details;
  const controls = (details.controls ?? []).filter(
    ({ action }) => !actions || actions.includes(action),
  );
  if (!controls.length && !history?.items.length && !cursor) return null;
  const direct = controls.filter(
    ({ component }) => component.kind !== 'follow_up' && component.kind !== 'rule',
  );
  const button = (option: AutomationControlOption, label = changeLabels[option.action][lang]) => (
    <Button
      key={option.action}
      touch
      size="small"
      disabled={prepare.isPending}
      onClick={() => prepare.mutate(option)}
    >
      {label}
    </Button>
  );
  return (
    <section className="space-y-3">
      {applied && <AutomationSetup requestId={applied} />}
      {direct.length > 0 && (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="sr-only">{['Automation actions', 'פעולות אוטומציה'][lang]}</legend>
          {direct.map((option) =>
            button(
              option,
              option.component.kind === 'voice_agent' && option.action === 'pause'
                ? copy.pauseAnswering
                : option.component.kind === 'voice_agent' && option.action === 'resume'
                  ? copy.resumeAnswering
                  : undefined,
            ),
          )}
        </fieldset>
      )}
      {voice && controls.some(({ component }) => component.kind === 'follow_up') && (
        <section className="space-y-2">
          <h2 className="font-semibold">{copy.afterCall}</h2>
          {voice.followUps.map((binding) => {
            const line = voice.lines.find(({ id }) => id === binding.lineId);
            return (
              <div key={binding.triggerId} className="space-y-1">
                <Link
                  to="/jobs/plans/$planId"
                  params={{ planId: binding.planId }}
                  className="text-sm underline"
                >
                  <bdi>{line?.number ?? line?.slug ?? copy.afterCall}</bdi>
                </Link>
                <div className="flex flex-wrap gap-2">
                  {controls
                    .filter(
                      ({ component }) =>
                        component.kind === 'follow_up' && component.triggerId === binding.triggerId,
                    )
                    .map((option) =>
                      button(
                        option,
                        option.action === 'pause'
                          ? copy.pauseFollowUp
                          : option.action === 'resume'
                            ? copy.resumeFollowUp
                            : undefined,
                      ),
                    )}
                </div>
              </div>
            );
          })}
        </section>
      )}
      {prepare.isPending && (
        <p role="status" className="text-sm">
          {['Preparing review…', 'מכין בדיקה…'][lang]}
        </p>
      )}
      {prepare.error && <Notice error>{prepare.error.message}</Notice>}
      {(history?.items.length || cursor) && (
        <details className="text-sm">
          <summary className="min-h-11 content-center cursor-pointer">
            {['Change history', 'היסטוריית שינויים'][lang]}
          </summary>
          <ul className="space-y-2">
            {history?.items.map(({ id, action, receipt, note, canReadRequest }) => (
              <li key={id} className="flex flex-wrap items-center gap-2">
                {canReadRequest !== false ? (
                  <Link
                    to="/automations/decide/$requestId"
                    params={{ requestId: id }}
                    className="inline-flex min-h-11 items-center underline"
                  >
                    {changeLabels[action][lang]}
                  </Link>
                ) : (
                  <span>{changeLabels[action][lang]}</span>
                )}
                {note && <span>{note}</span>}
                {receipt.actor.name && <span>{receipt.actor.name}</span>}
                <EntryTime at={receipt.at} />
                {receipt.decision === 'decline' && ['Declined', 'נדחה'][lang]}
              </li>
            ))}
          </ul>
          {cursor && (
            <Button touch onClick={() => setCursor(undefined)}>
              {['Newest', 'חדש ביותר'][lang]}
            </Button>
          )}
          {history?.nextCursor && (
            <Button touch onClick={() => setCursor(history.nextCursor ?? undefined)}>
              {['Older', 'ישן יותר'][lang]}
            </Button>
          )}
        </details>
      )}
    </section>
  );
}
