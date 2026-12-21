import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import {
  type AutomationControlOption,
  inputSchema,
  type JobHeldResult,
  type JobPlanDetail,
  type JobPlanVersion,
  type JobRunNowInput,
} from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Ellipsis, Pause, Play } from 'lucide-react';
import { useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Menu, MenuAction, MenuSeparator, Notice } from '../../ui/index.js';
import { useAutomationCopy } from '../automations/copy.js';
import { OperationFailure } from '../automations/failure.js';
import { AutomationEffectDialog } from '../automations/manage.js';
import { AutomationSetup } from '../automations/setup.js';
import { useSimple } from '../developer.js';
import { JobDialog } from './dialog.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey, requestPlanChange, useVersionWords } from './model.js';
import { countFocus, type FocusWords } from './plain.js';

/**
 * The plan page's controls beside its title: Run now where a plain schedule
 * allows it, Pause or Resume at a fixed width so nothing moves when it toggles,
 * and the ⋯ menu. `feedback` is what they report, for the page body.
 */
export function usePlanControls({
  plan,
  live,
  focus,
  onDryRun,
  onPastVersions,
  allowedControls,
}: {
  plan: JobPlanDetail;
  live: number;
  focus: FocusWords;
  onDryRun?: () => void;
  onPastVersions?: () => void;
  /** The changes this person may request; every change the plan permits when absent. */
  allowedControls?: AutomationControlOption[];
}) {
  const { t, i18n } = useLingui();
  const copy = useAutomationCopy();
  const simple = useSimple();
  const { session, accounts } = useWorkspace();
  const editable = plan.canEdit === true && canMutate(session);
  const followUp = plan.triggers.some(({ source }) => source.kind === 'inbound_call');
  const version = plan.versions.find(({ id }) => id === plan.activeVersionId);
  const control = plan.kind === 'shared' && editable && version;
  const client = useQueryClient();
  const queryKey = jobsKey(session.workspace.id);
  const [message, setMessage] = useState<MessageDescriptor>();
  const [reviewId, setReviewId] = useState<string>();
  const review = useMutation({
    mutationFn: (action: 'pause' | 'resume' | 'archive' | 'restore_archive') =>
      requestPlanChange(plan.id, action),
    onSuccess: ({ requestId }) => {
      setReviewId(requestId);
      void client.invalidateQueries({ queryKey });
    },
  });
  const revoke = useMutation({
    mutationFn: (versionId: string) => api.withdrawJobPlanConsent(plan.id, versionId),
    onSuccess: () => client.invalidateQueries({ queryKey }),
  });
  const canRevoke = !!version?.consent?.canGrant && version.consent.granted && canMutate(session);
  const [selection, setSelection] = useState<'discard' | 'archive' | 'stop'>();
  const [togglePause, setTogglePause] = useState<boolean>();
  const menu = useRef<HTMLButtonElement>(null);
  const setActive = useMutation({
    mutationFn: ({ versionId, pause }: { versionId: string; pause: boolean }) =>
      pause ? api.pauseJobPlan(plan.id, versionId) : api.resumeJobPlan(plan.id, versionId),
    onSuccess: () => {
      setMessage(undefined);
      return client.invalidateQueries({ queryKey });
    },
  });
  async function discard(expectedVersionId: string) {
    const result = await api.releaseHeldJobs(plan.id, { expectedVersionId, action: 'discard' });
    setMessage(heldResult(result));
    await client.invalidateQueries({ queryKey });
  }
  const canArchive =
    editable &&
    plan.status !== 'archived' &&
    (plan.kind === 'one_off' || canMutate(session, 'admin'));
  const allowed = (action: AutomationControlOption['action']) =>
    !allowedControls ||
    allowedControls.some((option) => option.component.kind === 'plan' && option.action === action);
  const canStop = plan.actions.stop.ok && !!plan.activeVersionId && live > 0 && allowed('stop');
  const canRestore =
    !!accounts &&
    editable &&
    plan.status === 'archived' &&
    !!plan.activeVersionId &&
    allowed('restore_archive') &&
    (plan.kind === 'one_off' || canMutate(session, 'admin'));
  const paused = control && plan.status === 'paused';
  const active = control && plan.status === 'active';
  const stopLabel = t`Stop all ${countFocus(focus, live)}`;
  const confirmation: Confirmation | undefined =
    selection === 'discard' && paused
      ? {
          label: t`Discard held work`,
          description: followUp
            ? t`Discard queued calls and stop jobs held with work queued. New calls after this decision can still queue while follow-up is paused.`
            : t`Stop the jobs held with work queued. Their history stays available and the plan stays paused.`,
          decide: () => discard(version.id),
        }
      : selection === 'archive' && canArchive
        ? {
            label: t`Archive plan`,
            description:
              plan.status === 'paused'
                ? t`Archiving turns off the plan’s triggers, stops its live jobs, and discards held work. Job history stays available.`
                : t`This turns off the plan’s triggers and closes it to new starts. Jobs that already started can continue.`,
            decide: async () => {
              await api.archiveJobPlan(plan.id);
              await client.invalidateQueries({ queryKey });
            },
          }
        : selection === 'stop' && canStop && plan.activeVersionId
          ? {
              label: stopLabel,
              description: t`All ${focus.many} in progress stop. Their history stays available. Triggers can still start new ones.`,
              decide: async () => {
                const stopped = accounts
                  ? await stopAll(plan.id, live)
                  : (await api.stopJobPlanJobs(plan.id, plan.activeVersionId ?? '')).affectedJobs;
                if (typeof stopped === 'number')
                  setMessage(msg`${countFocus(focus, stopped)} stopped`);
                else setReviewId(stopped.requestId);
                await Promise.all([
                  client.invalidateQueries({ queryKey }),
                  // Stopping a job closes its open questions.
                  client.invalidateQueries({ queryKey: [session.workspace.id, 'review'] }),
                ]);
              },
            }
          : undefined;
  if (selection && !confirmation) setSelection(undefined);
  const toggle = (pause: boolean) => {
    if (!version) return;
    if (accounts) review.mutate(pause ? 'pause' : 'resume');
    else setActive.mutate({ versionId: version.id, pause });
  };
  const showArchive = !simple && canArchive;
  const hasMenu = !!onDryRun || !!onPastVersions || canStop || !!paused || showArchive || canRevoke;

  const controls = (
    <fieldset className="flex min-w-0 flex-wrap items-center justify-end gap-1">
      <legend className="sr-only">
        <Trans>Plan actions</Trans>
      </legend>
      {active &&
      plan.triggers.some(
        ({ source, status }) =>
          source.kind === 'schedule' && !source.records && status === 'enabled',
      ) ? (
        <RunSchedule key={version.id} version={version} />
      ) : null}
      {(paused && allowed('resume')) || (active && allowed('pause')) ? (
        <Button
          touch
          className="min-w-[6.5rem]"
          disabled={setActive.isPending || review.isPending}
          onClick={() => (simple ? setTogglePause(!!active) : toggle(!!active))}
        >
          {active ? <Pause size={15} aria-hidden /> : <Play size={15} aria-hidden />}
          {active
            ? followUp
              ? copy.pauseFollowUp
              : t`Pause`
            : followUp
              ? copy.resumeFollowUp
              : t`Resume`}
        </Button>
      ) : null}
      {canRestore && (
        <Button touch disabled={review.isPending} onClick={() => review.mutate('restore_archive')}>
          <Trans>Restore</Trans>
        </Button>
      )}
      {hasMenu ? (
        <Menu
          label={t`More plan actions`}
          align="end"
          trigger={
            <Button ref={menu} size="icon" variant="ghost" aria-label={t`More plan actions`} touch>
              <Ellipsis size={18} aria-hidden />
            </Button>
          }
        >
          {onDryRun ? (
            <MenuAction onSelect={onDryRun}>
              <Trans>Dry run</Trans>
            </MenuAction>
          ) : null}
          {onPastVersions ? (
            <MenuAction onSelect={onPastVersions}>
              <Trans>Past versions</Trans>
            </MenuAction>
          ) : null}
          {(onDryRun || onPastVersions) && (canStop || paused || showArchive) ? (
            <MenuSeparator />
          ) : null}
          {canStop ? (
            <MenuAction destructive onSelect={() => setSelection('stop')}>
              {stopLabel}…
            </MenuAction>
          ) : null}
          {paused ? (
            <MenuAction destructive onSelect={() => setSelection('discard')}>
              <Trans>Discard held work…</Trans>
            </MenuAction>
          ) : null}
          {canRevoke && version ? (
            <MenuAction disabled={revoke.isPending} onSelect={() => revoke.mutate(version.id)}>
              <Trans>Revoke account consent</Trans>
            </MenuAction>
          ) : null}
          {showArchive ? (
            <MenuAction
              destructive
              onSelect={() => (accounts ? review.mutate('archive') : setSelection('archive'))}
            >
              {accounts ? t`Archive` : t`Archive…`}
            </MenuAction>
          ) : null}
        </Menu>
      ) : null}
    </fieldset>
  );
  const feedback = (
    <>
      {togglePause !== undefined && (
        <AutomationEffectDialog
          pause={togglePause}
          component={followUp ? 'follow_up' : 'plan'}
          onClose={() => setTogglePause(undefined)}
          onConfirm={() => toggle(togglePause)}
        />
      )}
      {confirmation ? (
        <PlanConfirmationDialog
          {...confirmation}
          returnFocus={menu.current}
          onClose={() => setSelection(undefined)}
        />
      ) : null}
      {reviewId && <AutomationSetup requestId={reviewId} />}
      {review.error && <Notice error>{<OperationFailure error={review.error} />}</Notice>}
      {revoke.error && <Notice error>{<OperationFailure error={revoke.error} />}</Notice>}
      {revoke.isSuccess && (
        <Notice>
          <Trans>Account consent revoked.</Trans>
        </Notice>
      )}
      {setActive.error ? (
        <Notice error>{<OperationFailure error={setActive.error} />}</Notice>
      ) : null}
      {message ? <Notice>{i18n._(message)}</Notice> : null}
    </>
  );
  return { controls, feedback };
}

/**
 * The dialog is the person's decision, so this requests the change and approves
 * it. When more jobs started than the dialog showed, it leaves the request to review.
 */
async function stopAll(planId: string, confirmed: number) {
  const { requestId, revision, change } = await requestPlanChange(planId, 'stop');
  if (!change) throw new Error('The stop request returned no change to confirm.');
  if (change.receipt) return change.receipt.stopped;
  if (change.impact.live > confirmed) return { requestId };
  const receipt = await api.decideAutomationChange(requestId, {
    decision: 'approve',
    expectedRevision: revision,
    impact: change.digest,
    idempotencyKey: crypto.randomUUID(),
  });
  return receipt.stopped;
}

function heldResult(result: JobHeldResult): MessageDescriptor {
  const count = result.affectedJobs;
  return count === 0
    ? msg`Discarded held work`
    : count === 1
      ? msg`Discarded 1 held job`
      : msg`Discarded ${count} held jobs`;
}

function RunSchedule({ version }: { version: JobPlanVersion }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const schema = inputSchema.safeParse(version.inputSchema);
  const words = useVersionWords(version);
  const canSupplyInputs = version.consent?.canGrant && version.consent.granted;
  const start = useMutation({
    mutationFn: ({ input, key }: { input: JobRunNowInput['input']; key: string }) =>
      api.runJobScheduleNow(version.planId, { expectedVersionId: version.id, input }, key),
    onError: (error) => {
      if (!(error instanceof RetainerApiError) || error.status >= 500 || error.status === 408)
        setUncertain(true);
    },
    onSuccess: async () => {
      setUncertain(false);
      setOpen(false);
      await client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) });
    },
  });
  if (!schema.success) return null;
  const hasInputs = canSupplyInputs && Object.keys(schema.data.properties ?? {}).length > 0;
  function run(input: JobRunNowInput['input']) {
    if (!start.isPending) start.mutate({ input, key: crypto.randomUUID() });
  }
  function retry() {
    if (!start.isPending && start.variables) start.mutate(start.variables);
  }
  return (
    <>
      {start.data && (
        <Link
          className="inline-flex items-center min-h-8 text-sm underline pointer-coarse:min-h-11"
          to="/jobs/$jobId"
          params={{ jobId: start.data.jobId }}
        >
          <Trans>Open job</Trans>
        </Link>
      )}
      <Button
        variant="primary"
        touch
        disabled={start.isPending}
        onClick={() => {
          if (hasInputs) setOpen(true);
          else if (uncertain) retry();
          else run({});
        }}
      >
        <Play size={15} aria-hidden />
        {start.isPending
          ? t`Starting…`
          : uncertain
            ? hasInputs
              ? t`Check previous run`
              : t`Try again`
            : t`Run now`}
      </Button>
      {start.error && !open && <Notice error>{<OperationFailure error={start.error} />}</Notice>}
      {open && (
        <JobDialog title={version.name} pending={start.isPending} onClose={() => setOpen(false)}>
          <p className="text-sm">
            <Trans>Runs once, now, from</Trans> <bdi>{version.consent?.member}</bdi>
            <Trans>’s account.</Trans>
          </p>
          <p className="text-sm text-muted-foreground">{words.abilities.join(' ')}</p>
          {start.error && <Notice error>{<OperationFailure error={start.error} />}</Notice>}
          {uncertain ? (
            <>
              <p className="text-sm">
                <Trans>Try again to recover the run with the same inputs.</Trans>
              </p>
              <ActionGroup className="justify-end">
                <Button disabled={start.isPending} onClick={() => setOpen(false)}>
                  <Trans>Close for now</Trans>
                </Button>
                <Button variant="primary" disabled={start.isPending} onClick={retry}>
                  {start.isPending ? t`Starting…` : t`Try again`}
                </Button>
              </ActionGroup>
            </>
          ) : (
            <JobInputForm schema={schema.data} disabled={start.isPending} onSubmit={run}>
              <ActionGroup className="justify-end">
                <Button disabled={start.isPending} onClick={() => setOpen(false)}>
                  <Trans>Cancel</Trans>
                </Button>
                <Button variant="primary" type="submit" disabled={start.isPending}>
                  {start.isPending ? t`Starting…` : t`Run now`}
                </Button>
              </ActionGroup>
            </JobInputForm>
          )}
        </JobDialog>
      )}
    </>
  );
}

type Confirmation = {
  label: string;
  description: string;
  decide: () => Promise<void>;
};

function PlanConfirmationDialog({
  label,
  description,
  decide,
  returnFocus,
  onClose,
}: Confirmation & { returnFocus: HTMLElement | null; onClose: () => void }) {
  const { t } = useLingui();
  const mutation = useMutation({ mutationFn: decide, onSuccess: onClose });
  return (
    <JobDialog
      title={label}
      pending={mutation.isPending}
      onClose={onClose}
      returnFocus={returnFocus}
    >
      <p className="text-sm">{description}</p>
      {mutation.error ? <Notice error>{<OperationFailure error={mutation.error} />}</Notice> : null}
      <ActionGroup className="justify-end">
        <Button autoFocus disabled={mutation.isPending} onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          variant="destructive"
          disabled={mutation.isPending}
          onClick={() => mutation.mutate()}
        >
          {mutation.isPending ? t`Saving…` : label}
        </Button>
      </ActionGroup>
    </JobDialog>
  );
}
