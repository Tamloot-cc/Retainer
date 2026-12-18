import type { JobDraftReview, JobPlanVersion, JobTriggerSource } from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Dialog, Notice, Radio } from '../../ui/index.js';
import { automationCopy } from '../automations/copy.js';
import { Decide, DoneStrip, linkClass, Strip } from './decision.js';
import { jobsKey, useJobWords, useRefreshJobs } from './model.js';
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
import { jobTimingCopy } from './start-window.js';
import { useMatchCount } from './triggers.js';

type PendingWork = 'drain' | 'discard';

/** A draft in words: what it is about, when it starts, its rows, and what it changes. */
export function useDraftWords(draft: JobDraftReview) {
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
  const focus = focusWords(objects, planFocus(version, starts, objects));
  const plan = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'plan', draft.planId],
    queryFn: ({ signal }) => api.jobPlan(draft.planId, signal),
    enabled: !!draft.baseVersionId,
  });
  const base = plan.data?.versions.find(({ id }) => id === draft.baseVersionId);
  const words = { objects, tools, focus };
  const rows = versionRows(version, {
    ...words,
    ...(version.consent || draft.kind === 'one_off'
      ? { member: draft.member.name, accounts: draft.accounts }
      : {}),
  });
  const changes = base && changedRows(versionRows(base, words), rows);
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
  {
    blocked = false,
    onTurnedOn,
  }: { blocked?: boolean; onTurnedOn?: (() => void) | undefined } = {},
) {
  const { session, accounts } = useWorkspace();
  const refresh = useRefreshJobs();
  const words = useDraftWords(draft);
  const { objects, focus, starts, base, changes, replace } = words;
  const { draftId, version, start } = draft;
  const copy = automationCopy();
  const timing = jobTimingCopy();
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
  // A request says what happens to pending starts. An older draft leaves the choice here.
  const choose = replace && !draft.routing?.pending && !draft.automationRequestId;
  const [pendingWork, setPendingWork] = useState<PendingWork>();
  const work = replace ? (draft.routing?.pending ?? pendingWork ?? 'drain') : undefined;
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
  const stop = useMutation({
    mutationFn: (jobId: string) => api.stopJob(jobId),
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
      const target = { kind: 'plan', id: draft.planId } as const;
      const detail = await api.getAutomation(target);
      await api.requestAutomationChange({
        target,
        component: { kind: 'plan' },
        action: 'pause',
        expectedRevision: detail.revision,
        idempotencyKey: crypto.randomUUID(),
      });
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
    mutationFn: async () => {
      const requestId = draft.automationRequestId;
      const status = requestId ? await api.getAutomationStatus(requestId) : undefined;
      if (requestId && status?.ownerId === session.actor.id)
        await api.prepareAutomation({
          intent: 'cancel',
          requestId,
          expectedRevision: status.revision,
          idempotencyKey: crypto.randomUUID(),
        });
      else await api.withdrawJobPlanVersion(draft.planId, version.id);
    },
    onSettled: refresh,
  });

  const jobId = draft.startedJobId ?? begin.data?.jobId;
  const proof = draft.canStart && !jobId && !prepared.error ? prepared.data : undefined;
  const busy =
    begin.isPending || publish.isPending || access.isPending || decline.isPending || blocked;
  const canDecline =
    pending &&
    canMutate(session) &&
    (canMutate(session, 'admin') || draft.member.id === session.actor.id);
  const account = version.grantCeiling.tools.length || grant ? draft.member.name : null;
  const matches = useMatchCount(
    draft.planId,
    starts.map(({ source }) => source as JobTriggerSource),
    objects,
    pending && !draft.baseVersionId,
  );

  const plan = (
    <Link className={linkClass} to="/jobs/plans/$planId" params={{ planId: draft.planId }}>
      Open automation
    </Link>
  );
  const declineButton = canDecline ? (
    <Button touch disabled={busy} onClick={() => decline.mutate()}>
      Decline
    </Button>
  ) : null;

  let title: string;
  let text: ReactNode = null;
  let primary: ReactNode = null;
  let secondary: ReactNode = null;
  let done: ReactNode = null;
  let badge: { tone: 'pending' | 'success' | 'neutral'; label: string } = {
    tone: 'neutral',
    label: 'Draft',
  };
  const waiting = { tone: 'pending', label: 'Waiting for you' } as const;

  if (jobId) {
    title = startAt ? copy.states.scheduled : 'Started';
    badge = { tone: 'success', label: title };
    done = stop.isSuccess ? (
      <DoneStrip>Stopped. Anything it already sent stays sent.</DoneStrip>
    ) : (
      <DoneStrip
        undo={
          begin.isSuccess
            ? { run: () => stop.mutate(jobId), pending: stop.isPending, error: stop.error }
            : undefined
        }
        after={
          <Link className={linkClass} to="/jobs/$jobId" params={{ jobId }}>
            Open job
          </Link>
        }
      >
        {title}
        {begin.isSuccess ? ' just now.' : '.'}
      </DoneStrip>
    );
  } else if (draft.state === 'approved') {
    const live = draft.activeVersionId === version.id;
    title = live ? 'On' : 'Not live';
    badge = live ? { tone: 'success', label: 'On' } : { tone: 'neutral', label: 'Not live' };
    const requestId = draft.automationRequestId;
    done = undo.isSuccess ? (
      <DoneStrip after={plan}>Undone. The version before it is live again.</DoneStrip>
    ) : pause.isSuccess ? (
      <DoneStrip after={plan}>Paused. It starts nothing until you resume it.</DoneStrip>
    ) : (
      <DoneStrip
        after={plan}
        undo={
          publish.isSuccess && draft.baseVersionId && requestId
            ? { run: () => undo.mutate(requestId), pending: undo.isPending, error: undo.error }
            : publish.isSuccess && !draft.baseVersionId
              ? {
                  label: 'Pause',
                  run: () => pause.mutate(),
                  pending: pause.isPending,
                  error: pause.error,
                }
              : undefined
        }
      >
        {publish.isSuccess
          ? draft.baseVersionId
            ? 'Applied just now.'
            : 'On since just now.'
          : live
            ? 'This version is live.'
            : 'Another version is live now.'}
      </DoneStrip>
    );
  } else if (!pending) {
    title = draft.state === 'superseded' ? 'Replaced by a newer draft' : 'Declined';
    badge = { tone: 'neutral', label: title === 'Declined' ? title : 'Replaced' };
    done = (
      <DoneStrip
        after={
          draft.successor ? (
            <Link
              className={linkClass}
              to="/jobs/drafts/$draftId"
              params={{ draftId: draft.successor.draftId }}
            >
              Open the newer draft
            </Link>
          ) : null
        }
      >
        {title === 'Declined' ? 'Declined. Nothing changed.' : `${title}.`}
      </DoneStrip>
    );
  } else if (draft.stale) {
    title = 'This is out of date';
    text = 'The automation changed after this was prepared. Ask the agent to prepare it again.';
    secondary = declineButton;
  } else if (draft.validation.status !== 'valid') {
    const checking = draft.validation.status === 'pending';
    title = checking ? 'Checking it' : `${version.name} can’t run yet`;
    text = checking
      ? 'This takes a few seconds.'
      : 'The check found a problem. Ask the agent to fix it.';
    secondary = checking ? null : declineButton;
  } else if (declined) {
    title = `${draft.member.name} declined`;
    text = `It can’t use ${draft.member.name}’s account, so it stays off.`;
    secondary = declineButton;
  } else if (ownerDecision) {
    badge = waiting;
    title = `Let ${version.name} use your account?`;
    text = `${turnOnText({ starts, grant: version.grantCeiling, focus, member: null })} It acts as you${draft.accounts.length ? `, with ${draft.accounts.join(', ')}` : ''}.`;
    secondary = requested ? (
      <Button touch disabled={busy} onClick={() => access.mutate('decline')}>
        Decline
      </Button>
    ) : null;
    primary = (
      <Decide disabled={busy} onClick={() => access.mutate('allow')}>
        Allow
      </Decide>
    );
  } else if (requested) {
    title = `Waiting for ${draft.member.name}`;
    text = `${draft.member.name} must allow it to use their account.`;
    secondary = declineButton;
  } else if (draft.publisherBlocker) {
    title = `${version.name} can’t be turned on yet`;
    text = draft.publisherBlocker;
    secondary = declineButton;
  } else if (ask) {
    badge = waiting;
    title = `Turn on ${version.name}?`;
    text = `It uses ${draft.member.name}’s account, so ${draft.member.name} must allow it first.`;
    secondary = declineButton;
    primary = (
      <Decide disabled={busy} onClick={() => access.mutate('request')}>
        Ask {draft.member.name} for access
      </Decide>
    );
  } else if (turnOn) {
    badge = waiting;
    if (draft.baseVersionId) {
      const n = base && changes ? changeCount(base, version, changes, replace) : undefined;
      title = base && n ? `${count(n, 'change')} from version ${base.number}` : 'Apply changes?';
      text = base
        ? [
            versionChangeText(base, version, {
              noun: sendNoun(version.grantCeiling),
              focus,
              live: draft.liveJobs ?? 0,
            }),
            replace ? 'New start rules replace the current ones.' : '',
          ]
            .filter(Boolean)
            .join(' ')
        : null;
    } else {
      title = `Turn on ${version.name}?`;
      text = `${turnOnText({ starts, grant: version.grantCeiling, focus, member: account })}${matches ? ` ${matches}` : ''}`;
    }
    secondary = declineButton;
    primary = (
      <Decide
        disabled={busy || (choose && !pendingWork)}
        onClick={() => (work === 'discard' ? setConfirmDiscard(true) : publish.mutate())}
      >
        {draft.baseVersionId ? 'Apply changes' : 'Turn on'}
      </Decide>
    );
  } else if (draft.canStart) {
    badge = waiting;
    title = startAt ? `Schedule ${version.name}?` : `Start ${version.name}?`;
    text = version.description ?? version.goal;
    secondary = declineButton;
    primary = (
      <Decide
        disabled={busy || !proof || prepared.isFetching}
        onClick={() => proof && begin.mutate(proof.approvalProof)}
      >
        {startAt ? timing.schedule : 'Start job'}
      </Decide>
    );
  } else {
    title = draft.kind === 'shared' ? 'Waiting for an editor' : `Waiting for ${draft.member.name}`;
    text =
      draft.kind === 'shared'
        ? 'An editor of this workspace can turn it on.'
        : `Only ${draft.member.name} can start this job.`;
  }

  const error =
    begin.error ??
    publish.error ??
    access.error ??
    decline.error ??
    (draft.canStart && !jobId ? prepared.error : null);
  const power = pending ? (draft.newPower ?? []).map(powerText) : [];
  const details =
    turnOn && (power.length || replace) ? (
      <div className="flex flex-col gap-3">
        {power.length ? (
          <div>
            <p className="font-medium">New for this automation</p>
            <ul className="list-disc ps-5 text-muted-foreground">
              {power.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {replace ? (
          <ReplacedRules draft={draft} objects={objects}>
            {choose ? (
              <PendingStarts draftId={draftId} value={pendingWork} onChange={setPendingWork} />
            ) : (
              <p>
                {work === 'discard'
                  ? 'Starts already waiting are discarded.'
                  : 'Starts already waiting still run.'}
              </p>
            )}
          </ReplacedRules>
        ) : null}
      </div>
    ) : null;
  const notices = (
    <>
      {error ? <Notice error>{error.message}</Notice> : null}
      {pending && draft.validation.problems?.length ? (
        <Notice error>
          <ul className="list-disc space-y-1 ps-5 wrap-anywhere">
            {[...new Set(draft.validation.problems)].map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      <Dialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard waiting starts?"
        description="Starts waiting under the current rules won’t run. This can’t be undone."
        layout="compact"
      >
        <div className="flex justify-end gap-2">
          <Button touch onClick={() => setConfirmDiscard(false)}>
            Cancel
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
            Discard and apply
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

/** The draft's decision as a page shows it: a strip under the title. */
export function DraftStrip({ decision }: { decision: ReturnType<typeof useDraftDecision> }) {
  return (
    <>
      {decision.done ?? (
        <Strip title={decision.title} text={decision.text} details={decision.details}>
          {decision.secondary}
          {decision.primary}
        </Strip>
      )}
      {decision.notices}
    </>
  );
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
  const { work } = draft.routing ?? {};
  const waiting = work ? work.captured + work.sweeps + work.lateCalls : 0;
  return (
    <div className="flex flex-col gap-1 text-muted-foreground">
      <p className="font-medium text-foreground">Replaces</p>
      <ul className="list-disc ps-5">
        {draft.triggers
          .filter(({ status }) => status !== 'disabled')
          .map((rule) => (
            <li key={rule.id}>{triggerText(rule.source, objects, rule.mode, rule.keyMode)}</li>
          ))}
      </ul>
      <p>
        Earlier events aren’t replayed.
        {waiting || work?.unread
          ? ` ${waiting ? count(waiting, 'start') : 'Some starts'} may still be waiting.`
          : ''}
      </p>
      {children}
    </div>
  );
}

export function PendingStarts({
  draftId,
  value,
  onChange,
}: {
  draftId: string;
  value: PendingWork | undefined;
  onChange: (choice: PendingWork) => void;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="pb-1">Starts already waiting</legend>
      <Radio
        variant="card"
        label="Let them run"
        name={draftId}
        checked={value === 'drain'}
        onChange={() => onChange('drain')}
      />
      <Radio
        variant="card"
        label="Discard them"
        name={draftId}
        checked={value === 'discard'}
        onChange={() => onChange('discard')}
      />
    </fieldset>
  );
}
