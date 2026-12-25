import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AutomationControlOption, AutomationDetail, AutomationRef } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Dialog, EntryTime, Notice } from '../../ui/index.js';
import { useSimple } from '../developer.js';
import { changeLabels } from './change.js';
import { useAutomationCopy } from './copy.js';
import { OperationFailure } from './failure.js';
import { AutomationSetup } from './setup.js';

/** Agents ask for these here; the job and plan pages have their own buttons for them. */
const WORK_ACTIONS: ReadonlySet<string> = new Set([
  'retry',
  'run_now',
  'send_again',
  'close_missed_start',
]);

/**
 * The changes a person may make to an automation here, such as Pause or Delete.
 * One that adds no power applies at once, with its Undo in `feedback`; the rest
 * open their decision.
 */
export function useAutomationChanges(target: AutomationRef, resourceRevision?: string | null) {
  const simple = useSimple();
  const { session, accounts, staff } = useWorkspace();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [applied, setApplied] = useState<{ requestId: string; option: AutomationControlOption }>();
  const request = useRef<{ fingerprint: string; key: string } | undefined>(undefined);
  const [cursor, setCursor] = useState<string>();
  const [confirmation, setConfirmation] = useState<AutomationControlOption>();
  const queryKey = [
    session.workspace.id,
    'automations',
    'manage',
    target,
    cursor,
    resourceRevision,
  ];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.getAutomation(target, { signal, historyCursor: cursor }),
    enabled: !!accounts && !staff && canMutate(session),
  });
  // Each control carries the revision it was read at, and the server refuses an older one.
  // So after a change here, the controls wait for the new ones.
  const outdated = query.isFetching && !!client.getQueryState(queryKey)?.isInvalidated;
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
    // Someone else may have changed it: read the controls again, so a second try can work.
    onError: () => void client.invalidateQueries({ queryKey }),
  });
  const error = query.error ?? prepare.error;
  return {
    /** Off for a key or staff session, which change automations directly. */
    enabled: !!accounts && !staff && canMutate(session),
    details: query.data,
    controls: (query.data?.controls ?? []).filter(
      ({ action }) =>
        !WORK_ACTIONS.has(action) && (!simple || (action !== 'archive' && action !== 'delete')),
    ),
    run: (option: AutomationControlOption) => {
      if (simple && (option.action === 'pause' || option.action === 'resume')) {
        setConfirmation(option);
      } else prepare.mutate(option);
    },
    /** Asks for a change without the question `run` puts first in Simple. */
    apply: (option: AutomationControlOption) => prepare.mutate(option),
    /** A change is being made, or the controls are being read again after one. */
    pending: prepare.isPending || outdated,
    /** The change just applied here, if any. */
    applied: applied?.option,
    failure: error ? <Notice error>{<OperationFailure error={error} />}</Notice> : null,
    confirmation: confirmation && (
      <AutomationEffectDialog
        pause={confirmation.action === 'pause'}
        component={confirmation.component.kind}
        onClose={() => setConfirmation(undefined)}
        onConfirm={() => prepare.mutate(confirmation)}
      />
    ),
    feedback: (
      <>
        {applied ? <AutomationSetup key={applied.requestId} requestId={applied.requestId} /> : null}
        {error ? <Notice error>{<OperationFailure error={error} />}</Notice> : null}
      </>
    ),
    history: simple ? null : (
      <ChangeHistory history={query.data?.history} cursor={cursor} onCursor={setCursor} />
    ),
  };
}

/** A change's button label, with "answering" and "follow-up" named where a page has both. */
export function useChangeLabel() {
  const { i18n } = useLingui();
  const copy = useAutomationCopy();
  return function changeLabel(
    {
      action,
      component,
    }: {
      action: AutomationControlOption['action'];
      component: Pick<AutomationControlOption['component'], 'kind'>;
    },
    simple = false,
  ) {
    if (simple && component.kind === 'follow_up') {
      if (action === 'pause') return copy.pauseFollowUp;
      if (action === 'resume') return copy.resumeFollowUp;
    }
    if (component.kind === 'voice_agent' && action === 'pause') return copy.pauseAnswering;
    if (component.kind === 'voice_agent' && action === 'resume') return copy.resumeAnswering;
    return i18n._(changeLabels[action]);
  };
}

/** The changes as buttons, for a page whose header has no menu for them. */
export function AutomationManagement({
  target,
  actions,
}: {
  target: AutomationRef;
  actions?: AutomationControlOption['action'][];
}) {
  const { t } = useLingui();
  const changeLabel = useChangeLabel();
  const simple = useSimple();
  const changes = useAutomationChanges(target);
  const direct = changes.controls.filter(
    ({ action, component }) =>
      (!actions || actions.includes(action)) &&
      component.kind !== 'follow_up' &&
      component.kind !== 'rule',
  );
  return (
    <section className="flex flex-col gap-3 empty:hidden">
      {changes.feedback}
      {changes.confirmation}
      {direct.length > 0 && (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="sr-only">{t`Automation actions`}</legend>
          {direct.map((option) => (
            <Button
              key={option.action}
              touch
              size="small"
              disabled={changes.pending}
              onClick={() => changes.run(option)}
            >
              {changeLabel(option, simple)}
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
  const { t, i18n } = useLingui();

  if (!history?.items.length && !cursor) return null;
  return (
    <details className="text-sm">
      <summary className="min-h-11 content-center cursor-pointer">{t`Change history`}</summary>
      <ul className="space-y-2">
        {history?.items.map(({ id, action, receipt, note, canReadRequest }) => (
          <li key={id} className="flex flex-wrap items-center gap-2">
            {canReadRequest !== false ? (
              <Link
                to="/automations/decide/$requestId"
                params={{ requestId: id }}
                className="inline-flex min-h-11 items-center underline"
              >
                {i18n._(changeLabels[action])}
              </Link>
            ) : (
              <span>{i18n._(changeLabels[action])}</span>
            )}
            {note && <span>{note}</span>}
            {receipt.actor.name && <span>{receipt.actor.name}</span>}
            <EntryTime at={receipt.at} />
            {receipt.decision === 'decline' && t`Declined`}
          </li>
        ))}
      </ul>
      {cursor && (
        <Button touch onClick={() => onCursor(undefined)}>
          {t`Newest`}
        </Button>
      )}
      {history?.nextCursor && (
        <Button touch onClick={() => onCursor(history.nextCursor ?? undefined)}>
          {t`Older`}
        </Button>
      )}
    </details>
  );
}

/** Explain the independent effect of toggling a component before requesting the change. */
function automationEffect(pause: boolean, component: AutomationControlOption['component']['kind']) {
  if (component === 'voice_agent')
    return pause
      ? msg`The agent will stop answering new calls and messages. Follow-up for calls already taken continues.`
      : msg`The agent will answer new calls and messages again. After-call automations keep their current state.`;
  if (component === 'follow_up')
    return pause
      ? msg`This follow-up pauses. Calls are still answered.`
      : msg`This follow-up resumes. Nothing changes in how calls are answered.`;
  return pause
    ? msg`This automation pauses. Work it has already done stays recorded.`
    : msg`This automation resumes. You may be asked to review its access or held work.`;
}

/** Asks before pausing or resuming a component in Simple, where the effect is said first. */
export function AutomationEffectDialog({
  pause,
  component,
  onClose,
  onConfirm,
}: {
  pause: boolean;
  component: AutomationControlOption['component']['kind'];
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { i18n } = useLingui();
  const changeLabel = useChangeLabel();
  const label = changeLabel(
    { action: pause ? 'pause' : 'resume', component: { kind: component } },
    true,
  );
  return (
    <Dialog
      open
      title={`${label}?`}
      description={i18n._(automationEffect(pause, component))}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div className="flex justify-end gap-2">
        <Button touch autoFocus onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          touch
          variant="primary"
          onClick={() => {
            onClose();
            onConfirm();
          }}
        >
          {label}
        </Button>
      </div>
    </Dialog>
  );
}
