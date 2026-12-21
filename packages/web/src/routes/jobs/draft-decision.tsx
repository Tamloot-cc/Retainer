import { Trans, useLingui } from '@lingui/react/macro';
import {
  hasRoutingWork,
  type JobDraftReview,
  type JobPlanVersion,
  type JobTriggerSource,
} from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import { Button, Dialog, Notice } from '../../ui/index.js';
import { useAutomationCopy } from '../automations/copy.js';
import { OperationFailure } from '../automations/failure.js';
import { Decide, DoneStrip, JobStarted, linkClass, ProblemList } from './decision.js';
import { jobsKey, requestPlanChange, useJobWords, useRefreshJobs } from './model.js';
import {
  changedRows,
  count,
  focusWords,
  planFocus,
  powerText,
  sendNoun,
  type startText,
  triggerText,
  turnOnText,
  versionChangeText,
  versionRows,
} from './plain.js';
import { useJobTimingCopy } from './start-window.js';
import { useMatchCount } from './triggers.js';

/** A draft in words: what it is about, when it starts, its rows, and what it changes. */
export function useDraftWords(draft: JobDraftReview) {
  const { i18n } = useLingui();
  const { session } = useWorkspace();
  const { objects, tools } = useJobWords();
  const { version } = draft;
  const replace = draft.routing?.kind === 'replace';
  const pending = draft.state === 'pending';
  const starts = [
    ...(replace && pending ? [] : draft.triggers.filter(({ status }) => status === 'enabled')),
    ...draft.proposals
      .filter(({ triggerId }) => !triggerId)
      .map(({ input, line }) => ({
        ...input,
        ...(line && input.source.kind === 'inbound_call' && { sourceLabel: line }),
      })),
  ];
  const focus = focusWords(objects, planFocus(version, starts, objects), i18n);
  const plan = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'plan', draft.planId],
    queryFn: ({ signal }) => api.jobPlan(draft.planId, signal),
    enabled: !!draft.baseVersionId,
  });
  const base = plan.data?.versions.find(({ id }) => id === draft.baseVersionId);
  const words = { objects, tools, focus };
  const rows = versionRows(
    version,
    {
      ...words,
      ...(version.consent || draft.kind === 'one_off'
        ? { member: draft.member.name, accounts: draft.accounts }
        : {}),
    },
    i18n,
  );
  const changes = base && changedRows(versionRows(base, words, i18n), rows, i18n);
  return { objects, tools, focus, starts, rows, base, changes, replace, plan: plan.data };
}

/** How many separate things an edit changes: rows, names, steps and start rules. */
export function changeCount(
  base: JobPlanVersion,
  version: JobPlanVersion,
  changes: ReadonlyMap<unknown, unknown>,
  replace: boolean,
) {
  const named = [
    base.name !== version.name,
    base.description !== version.description,
    base.source !== undefined && version.source !== undefined && base.source !== version.source,
    replace,
  ].filter(Boolean).length;
  return Math.max(1, changes.size + named);
}

/**
 * Everything a draft can ask of the person reading it, said one way: the
 * question, its sentence and its buttons, or what became of it. The Details
 * page, a version's page, the chat card and the decision page lay it out.
 */
export function useDraftDecision(
  draft: JobDraftReview,
  { onTurnedOn }: { onTurnedOn?: (() => void) | undefined } = {},
) {
  const { t, i18n } = useLingui();
  const { session, accounts } = useWorkspace();
  const refresh = useRefreshJobs();
  const words = useDraftWords(draft);
  const { objects, focus, starts, base, changes, replace } = words;
  const { draftId, version, start } = draft;
  const copy = useAutomationCopy();
  const timing = useJobTimingCopy();
  const startAt = start?.input.startAt;
  const pending = draft.state === 'pending';
  const grant = version.consent;
  const needsAccess = !!grant && !grant.granted && !draft.reusableConsent;
  const requested = draft.consentRequest === 'requested';
  const declined = draft.consentRequest === 'declined';
  const ready = pending && !draft.stale && draft.validation.status === 'valid';
  const ownerDecision =
    ready && needsAccess && !!grant?.canGrant && !declined && (requested || !draft.canApprove);
  const ask = ready && draft.canApprove && needsAccess && !grant?.canGrant && !draft.consentRequest;
  const turnOn =
    ready &&
    draft.canApprove &&
    !ownerDecision &&
    !declined &&
    (!needsAccess || !!grant?.canGrant) &&
    !draft.publisherBlocker;
  const work = replace ? (draft.routing?.pending ?? 'drain') : undefined;
  const cannotDrain =
    work === 'drain' &&
    words.plan?.status === 'paused' &&
    !!draft.routing &&
    hasRoutingWork(draft.routing.work);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const prepared = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'draft', draftId, 'prepare'],
    queryFn: ({ signal }) => {
      if (!start) throw new Error('This job has nothing to start with.');
      return api.prepareJob(draft.planId, start.input, signal);
    },
    enabled: draft.canStart && !!start,
    retry: false,
  });
  const begin = useMutation({
    mutationFn: (proof: string) => {
      if (!start) throw new Error('This job has nothing to start with.');
      return api.startJob(draft.planId, { ...start.input, approvalProof: proof }, start.requestId);
    },
    onSettled: refresh,
  });
  const publish = useMutation({
    mutationFn: () =>
      api.publishJobDraft(draftId, {
        allowAccess: needsAccess && grant?.canGrant ? grant.bindingDigest : undefined,
        pendingWork: work,
      }),
    onSuccess: () => {
      if (!draft.baseVersionId) onTurnedOn?.();
    },
    onSettled: refresh,
  });
  // A first version has nothing before it to go back to, so its way back is Pause.
  const pause = useMutation({
    mutationFn: async () => {
      if (!accounts) {
        await api.pauseJobPlan(draft.planId, version.id);
        return;
      }
      await requestPlanChange(draft.planId, 'pause');
    },
    onSettled: refresh,
  });
  const undo = useMutation({
    mutationFn: (requestId: string) => api.undoAutomationChange(requestId),
    onSettled: refresh,
  });
  const access = useMutation({
    mutationFn: async (action: 'allow' | 'decline' | 'request') => {
      if (action === 'allow')
        await api.consentJobPlanVersion(draft.planId, version.id, grant?.bindingDigest ?? '');
      else await api.decideJobDraftAccess(draftId, action);
    },
    onSettled: refresh,
  });
  const decline = useMutation({
    mutationFn: () => api.declineJobDraft(draftId),
    onSettled: refresh,
  });

  const jobId = draft.startedJobId ?? begin.data?.jobId;
  const proof = draft.canStart && !jobId && !prepared.error ? prepared.data : undefined;
  const busy = begin.isPending || publish.isPending || access.isPending || decline.isPending;
  const account = version.grantCeiling.tools.length || grant ? draft.member.name : null;
  const matches = useMatchCount(
    draft.planId,
    starts.map(({ source }) => source as JobTriggerSource),
    objects,
    pending && !draft.baseVersionId,
  );

  const plan = (
    <Link className={linkClass} to="/jobs/plans/$planId" params={{ planId: draft.planId }}>
      <Trans>Open automation</Trans>
    </Link>
  );
  const declineButton = draft.canDecline ? (
    <Button touch disabled={busy} onClick={() => decline.mutate()}>
      <Trans>Decline</Trans>
    </Button>
  ) : null;

  const displayName = isolate(version.name);
  const memberName = isolate(draft.member.name);
  let title: string;
  let text: ReactNode = null;
  let primary: ReactNode = null;
  let secondary: ReactNode = null;
  let done: ReactNode = null;
  let badge: { tone: 'pending' | 'success' | 'neutral'; label: string } = {
    tone: 'neutral',
    label: t`Draft`,
  };
  const waiting = { tone: 'pending', label: t`Waiting for you` } as const;

  if (jobId) {
    title = startAt ? copy.states.scheduled : t`Started`;
    badge = { tone: 'success', label: title };
    done = <JobStarted jobId={jobId} label={title} undoable={begin.isSuccess} />;
  } else if (draft.state === 'approved') {
    const live = draft.activeVersionId === version.id;
    title = live ? t`On` : t`Not live`;
    badge = live ? { tone: 'success', label: t`On` } : { tone: 'neutral', label: t`Not live` };
    const requestId = draft.automationRequestId;
    done = undo.isSuccess ? (
      <DoneStrip after={plan}>
        <Trans>Undone. The version before it is live again.</Trans>
      </DoneStrip>
    ) : pause.isSuccess ? (
      <DoneStrip after={plan}>
        <Trans>Paused. It starts nothing until you resume it.</Trans>
      </DoneStrip>
    ) : (
      <DoneStrip
        after={plan}
        undo={
          publish.isSuccess && draft.baseVersionId && requestId && draft.canUndo
            ? { run: () => undo.mutate(requestId), pending: undo.isPending, error: undo.error }
            : publish.isSuccess && !draft.baseVersionId
              ? {
                  label: t`Pause`,
                  run: () => pause.mutate(),
                  pending: pause.isPending,
                  error: pause.error,
                }
              : undefined
        }
      >
        {publish.isSuccess
          ? draft.baseVersionId
            ? t`Applied just now.`
            : t`On since just now.`
          : live
            ? t`This version is live.`
            : t`Another version is live now.`}
      </DoneStrip>
    );
  } else if (!pending) {
    title = draft.state === 'superseded' ? t`Replaced by a newer draft` : t`Declined`;
    badge = { tone: 'neutral', label: draft.state !== 'superseded' ? title : t`Replaced` };
    done = (
      <DoneStrip
        after={
          draft.successor ? (
            <Link
              className={linkClass}
              to="/jobs/drafts/$draftId"
              params={{ draftId: draft.successor.draftId }}
            >
              <Trans>Open the newer draft</Trans>
            </Link>
          ) : null
        }
      >
        {draft.state !== 'superseded'
          ? t`Declined. Nothing changed.`
          : t`Replaced by a newer draft.`}
      </DoneStrip>
    );
  } else if (draft.stale) {
    title = t`This is out of date`;
    text = t`The automation changed after this was prepared. Ask the agent to prepare it again.`;
    secondary = declineButton;
  } else if (draft.validation.status !== 'valid') {
    const checking = draft.validation.status === 'pending';
    title = checking ? t`Checking it` : t`${displayName} can’t run yet`;
    text = checking
      ? t`This takes a few seconds.`
      : t`The check found a problem. Ask the agent to fix it.`;
    secondary = checking ? null : declineButton;
  } else if (declined) {
    title = t`${memberName} declined`;
    text = t`It can’t use ${memberName}’s account, so it stays off.`;
    secondary = declineButton;
  } else if (ownerDecision) {
    badge = waiting;
    title = t`Let ${displayName} use your account?`;
    const summary = turnOnText({ starts, grant: version.grantCeiling, focus, member: null }, i18n);
    text = draft.accounts.length
      ? t`${summary} It acts as you, with ${draft.accounts.map(isolate).join(', ')}.`
      : t`${summary} It acts as you.`;
    secondary = requested ? (
      <Button touch disabled={busy} onClick={() => access.mutate('decline')}>
        <Trans>Decline</Trans>
      </Button>
    ) : null;
    primary = (
      <Decide disabled={busy} onClick={() => access.mutate('allow')}>
        <Trans>Allow</Trans>
      </Decide>
    );
  } else if (requested) {
    title = t`Waiting for ${memberName}`;
    text = t`${memberName} must allow it to use their account.`;
    secondary = declineButton;
  } else if (draft.publisherBlocker) {
    title = t`${displayName} can’t be turned on yet`;
    text =
      draft.publisherBlocker.code === 'linked_voice_private_account'
        ? t`The linked Voice uses a private account. Its owner must review and publish the Job.`
        : t`This automation cannot be published yet.`;
    secondary = declineButton;
  } else if (ask) {
    badge = waiting;
    title = t`Turn on ${displayName}?`;
    text = t`It uses ${memberName}’s account, so ${memberName} must allow it first.`;
    secondary = declineButton;
    primary = (
      <Decide disabled={busy} onClick={() => access.mutate('request')}>
        {t`Ask ${memberName} for access`}
      </Decide>
    );
  } else if (turnOn) {
    badge = waiting;
    if (draft.baseVersionId) {
      const n = base && changes ? changeCount(base, version, changes, replace) : undefined;
      title =
        base && n ? t`${count(n, 'change', i18n)} from version ${base.number}` : t`Apply changes?`;
      text = base
        ? [
            versionChangeText(
              base,
              version,
              {
                noun: sendNoun(version.grantCeiling),
                focus,
                live: draft.liveJobs ?? 0,
                startRules: replace,
              },
              i18n,
            ),
            replace ? t`New start rules replace the current ones.` : '',
          ]
            .filter(Boolean)
            .join(' ')
        : null;
    } else {
      title = t`Turn on ${displayName}?`;
      text = `${turnOnText({ starts, grant: version.grantCeiling, focus, member: account }, i18n)}${matches ? ` ${matches}` : ''}`;
    }
    secondary = declineButton;
    primary = (
      <Decide
        disabled={busy || cannotDrain}
        onClick={() => (work === 'discard' ? setConfirmDiscard(true) : publish.mutate())}
      >
        {draft.baseVersionId ? t`Apply changes` : t`Turn on`}
      </Decide>
    );
  } else if (draft.canStart) {
    badge = waiting;
    title = startAt ? t`Schedule ${displayName}?` : t`Start ${displayName}?`;
    text = version.description ?? version.goal;
    secondary = declineButton;
    primary = (
      <Decide
        disabled={busy || !proof || prepared.isFetching}
        onClick={() => proof && begin.mutate(proof.approvalProof)}
      >
        {startAt ? timing.schedule : t`Start job`}
      </Decide>
    );
  } else {
    title = draft.kind === 'shared' ? t`Waiting for an editor` : t`Waiting for ${memberName}`;
    text =
      draft.kind === 'shared'
        ? t`An editor of this workspace can turn it on.`
        : t`Only ${memberName} can start this job.`;
  }

  const error =
    begin.error ??
    publish.error ??
    access.error ??
    decline.error ??
    (draft.canStart && !jobId ? prepared.error : null);
  const power = pending ? (draft.newPower ?? []).map((change) => powerText(change, i18n)) : [];
  const details =
    turnOn && (power.length || replace) ? (
      <div className="flex flex-col gap-3">
        {power.length ? (
          <div>
            <p className="font-medium">
              <Trans>New for this automation</Trans>
            </p>
            <ul className="list-disc ps-5 text-muted-foreground">
              {power.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {replace ? (
          <ReplacedRules draft={draft} objects={objects}>
            <p>
              {work === 'discard'
                ? t`Starts already waiting are discarded.`
                : cannotDrain
                  ? t`This plan is paused. Ask the agent to fix it while keeping the current start rules, or prepare a confirmed discard of the waiting starts.`
                  : t`Starts already waiting still run.`}
            </p>
          </ReplacedRules>
        ) : null}
      </div>
    ) : null;
  const notices = (
    <>
      {error ? <Notice error>{<OperationFailure error={error} />}</Notice> : null}
      {pending ? <ProblemList problems={draft.validation.problems} /> : null}
      <Dialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title={t`Discard waiting starts?`}
        description={t`Starts waiting under the current rules won’t run. This can’t be undone.`}
        layout="compact"
      >
        <div className="flex justify-end gap-2">
          <Button touch onClick={() => setConfirmDiscard(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            touch
            variant="primary"
            disabled={busy}
            onClick={() => {
              setConfirmDiscard(false);
              publish.mutate();
            }}
          >
            <Trans>Discard and apply</Trans>
          </Button>
        </div>
      </Dialog>
    </>
  );
  return {
    ...words,
    badge,
    title,
    text,
    primary,
    secondary,
    details,
    done,
    notices,
    jobId,
    pending,
  };
}

/** The start rules an edit replaces, and what happens to what they already started. */
function ReplacedRules({
  draft,
  objects,
  children,
}: {
  draft: JobDraftReview;
  objects: Parameters<typeof startText>[1];
  children: ReactNode;
}) {
  const { t, i18n } = useLingui();
  const { work } = draft.routing ?? {};
  const waiting = work ? work.captured + work.sweeps + work.lateCalls : 0;
  return (
    <div className="flex flex-col gap-1 text-muted-foreground">
      <p className="font-medium text-foreground">
        <Trans>Replaces</Trans>
      </p>
      <ul className="list-disc ps-5">
        {draft.triggers
          .filter(({ status }) => status !== 'disabled')
          .map((rule) => (
            <li key={rule.id}>
              {triggerText(rule.source, objects, rule.mode, rule.keyMode, i18n)}
            </li>
          ))}
      </ul>
      <p>
        <Trans>Earlier events aren’t replayed.</Trans>
        {waiting || work?.unread
          ? t` ${waiting ? count(waiting, 'start', i18n) : t`Some starts`} may still be waiting.`
          : ''}
      </p>
      {children}
    </div>
  );
}
