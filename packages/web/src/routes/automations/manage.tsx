import type { AutomationControlOption, AutomationDetail, AutomationRef } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, EntryTime, Notice } from '../../ui/index.js';
import { changeLabels } from './change.js';
import { automationCopy, automationLanguage } from './copy.js';
import { AutomationSetup } from './setup.js';

/**
 * The changes a person may make to an automation here, such as Pause or Delete.
 * One that adds no power applies at once, with its Undo in `feedback`; the rest
 * open their decision.
 */
export function useAutomationChanges(target: AutomationRef, resourceRevision?: string | null) {
  const { session, accounts, staff } = useWorkspace();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [applied, setApplied] = useState<{ requestId: string; option: AutomationControlOption }>();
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
    onSuccess: (result, option) => {
      request.current = undefined;
      if (result.applied) {
        setApplied({ requestId: result.requestId, option });
        void client.invalidateQueries({ queryKey: [session.workspace.id] });
        return;
      }
      return navigate({
        to: '/automations/decide/$requestId',
        params: { requestId: result.requestId },
      });
    },
  });
  const error = query.error ?? prepare.error;
  return {
    /** Off for a key or staff session, which change automations directly. */
    enabled: !!accounts && !staff && canMutate(session),
    details: query.data,
    controls: query.data?.controls ?? [],
    run: prepare.mutate,
    pending: prepare.isPending,
    /** The change just applied here, if any. */
    applied: applied?.option,
    failure: error ? <Notice error>{error.message}</Notice> : null,
    feedback: (
      <>
        {applied ? <AutomationSetup key={applied.requestId} requestId={applied.requestId} /> : null}
        {error ? <Notice error>{error.message}</Notice> : null}
      </>
    ),
    history: <ChangeHistory history={query.data?.history} cursor={cursor} onCursor={setCursor} />,
  };
}

/** A change's button label, with "answering" and "follow-up" named where a page has both. */
export function changeLabel({ action, component }: AutomationControlOption) {
  const copy = automationCopy();
  if (component.kind === 'voice_agent' && action === 'pause') return copy.pauseAnswering;
  if (component.kind === 'voice_agent' && action === 'resume') return copy.resumeAnswering;
  return changeLabels[action][automationLanguage() === 'he' ? 1 : 0];
}

/** The changes as buttons, for a page whose header has no menu for them. */
export function AutomationManagement({
  target,
  actions,
  resourceRevision,
}: {
  target: AutomationRef;
  actions?: AutomationControlOption['action'][];
  resourceRevision?: string | null;
}) {
  const changes = useAutomationChanges(target, resourceRevision);
  const direct = changes.controls.filter(
    ({ action, component }) =>
      (!actions || actions.includes(action)) &&
      component.kind !== 'follow_up' &&
      component.kind !== 'rule',
  );
  return (
    <section className="flex flex-col gap-3 empty:hidden">
      {changes.feedback}
      {direct.length > 0 && (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="sr-only">
            {automationLanguage() === 'he' ? 'פעולות אוטומציה' : 'Automation actions'}
          </legend>
          {direct.map((option) => (
            <Button
              key={option.action}
              touch
              size="small"
              disabled={changes.pending}
              onClick={() => changes.run(option)}
            >
              {changeLabel(option)}
            </Button>
          ))}
        </fieldset>
      )}
      {changes.history}
    </section>
  );
}

function ChangeHistory({
  history,
  cursor,
  onCursor,
}: {
  history: AutomationDetail['history'];
  cursor: string | undefined;
  onCursor: (cursor: string | undefined) => void;
}) {
  const lang = automationLanguage() === 'he' ? 1 : 0;
  if (!history?.items.length && !cursor) return null;
  return (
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
        <Button touch onClick={() => onCursor(undefined)}>
          {['Newest', 'חדש ביותר'][lang]}
        </Button>
      )}
      {history?.nextCursor && (
        <Button touch onClick={() => onCursor(history.nextCursor ?? undefined)}>
          {['Older', 'ישן יותר'][lang]}
        </Button>
      )}
    </details>
  );
}
