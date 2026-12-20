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
import { automationCopy } from '../automations/copy.js';
import { AutomationEffectDialog, automationEffect } from '../automations/manage.js';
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
  allowedControls?: AutomationControlOption[];
}) {
  const simple = useSimple();
  const { session, accounts } = useWorkspace();
  const editable = plan.canEdit === true && canMutate(session);
  const followUp = plan.triggers.some(({ source }) => source.kind === 'inbound_call');
  const version = plan.versions.find(({ id }) => id === plan.activeVersionId);
  const control = plan.kind === 'shared' && editable && version;
  const client = useQueryClient();
  const queryKey = jobsKey(session.workspace.id);
  const [message, setMessage] = useState<string>();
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
    !simple ||
    !accounts ||
    allowedControls === undefined ||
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
  const stopLabel = `Stop all ${countFocus(focus, live)}`;
  const confirmation: Confirmation | undefined =
    selection === 'discard' && paused
      ? {
          label: 'Discard held work',
          description: followUp
            ? 'Discard queued calls and stop jobs held with work queued. New calls after this decision can still queue while follow-up is paused.'
            : 'Stop the jobs held with work queued. Their history stays available and the plan stays paused.',
          decide: () => discard(version.id),
        }
      : selection === 'archive' && canArchive
        ? {
            label: 'Archive plan',
            description:
              plan.status === 'paused'
                ? 'Archiving turns off the plan’s triggers, stops its live jobs, and discards held work. Job history stays available.'
                : 'This turns off the plan’s triggers and closes it to new starts. Jobs that already started can continue.',
            decide: async () => {
              await api.archiveJobPlan(plan.id);
              await client.invalidateQueries({ queryKey });
            },
          }
        : selection === 'stop' && canStop && plan.activeVersionId
          ? {
              label: stopLabel,
              description: `All ${focus.many} in progress stop. Their history stays available. Triggers can still start new ones.`,
              decide: async () => {
                const stopped = accounts
                  ? await stopAll(plan.id, live)
                  : (await api.stopJobPlanJobs(plan.id, plan.activeVersionId ?? '')).affectedJobs;
                if (typeof stopped === 'number')
                  setMessage(`${countFocus(focus, stopped)} stopped`);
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
  const hasMenu =
    (!simple && (!!onDryRun || !!onPastVersions || canArchive)) || canStop || !!paused || canRevoke;

  const controls = (
    <fieldset className="flex min-w-0 flex-wrap items-center justify-end gap-1">
      <legend className="sr-only">Plan actions</legend>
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
              ? automationCopy(simple).pauseFollowUp
              : 'Pause'
            : followUp
              ? automationCopy(simple).resumeFollowUp
              : 'Resume'}
        </Button>
      ) : null}
      {canRestore && (
        <Button touch disabled={review.isPending} onClick={() => review.mutate('restore_archive')}>
          Restore
        </Button>
      )}
      {hasMenu ? (
        <Menu
          label="More plan actions"
          align="end"
          trigger={
            <Button ref={menu} size="icon" variant="ghost" aria-label="More plan actions" touch>
              <Ellipsis size={18} aria-hidden />
            </Button>
          }
        >
          {!simple && onDryRun ? <MenuAction onSelect={onDryRun}>Dry run</MenuAction> : null}
          {!simple && onPastVersions ? (
            <MenuAction onSelect={onPastVersions}>Past versions</MenuAction>
          ) : null}
          {!simple && (onDryRun || onPastVersions) && (canStop || paused || canArchive) ? (
            <MenuSeparator />
          ) : null}
          {canStop ? (
            <MenuAction destructive onSelect={() => setSelection('stop')}>
              {stopLabel}…
            </MenuAction>
          ) : null}
          {paused ? (
            <MenuAction destructive onSelect={() => setSelection('discard')}>
              Discard held work…
            </MenuAction>
          ) : null}
          {canRevoke && version ? (
            <MenuAction disabled={revoke.isPending} onSelect={() => revoke.mutate(version.id)}>
              Revoke account consent
            </MenuAction>
          ) : null}
          {!simple && canArchive ? (
            <MenuAction
              destructive
              onSelect={() => (accounts ? review.mutate('archive') : setSelection('archive'))}
            >
              {accounts ? 'Archive' : 'Archive…'}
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
          label={
            togglePause
              ? followUp
                ? 'Pause follow-up'
                : 'Pause'
              : followUp
                ? 'Resume follow-up'
                : 'Resume'
          }
          description={automationEffect(togglePause, followUp ? 'follow_up' : 'plan')}
          onClose={() => setTogglePause(undefined)}
          onConfirm={() => {
            toggle(togglePause);
            setTogglePause(undefined);
          }}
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
      {review.error && <Notice error>{review.error.message}</Notice>}
      {revoke.error && <Notice error>{revoke.error.message}</Notice>}
      {revoke.isSuccess && <Notice>Account consent revoked.</Notice>}
      {setActive.error ? <Notice error>{setActive.error.message}</Notice> : null}
      {message ? <Notice>{message}</Notice> : null}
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

function heldResult(result: JobHeldResult): string {
  const count = result.affectedJobs;
  return count === 0
    ? 'Discarded held work'
    : count === 1
      ? 'Discarded 1 held job'
      : `Discarded ${count} held jobs`;
}

function RunSchedule({ version }: { version: JobPlanVersion }) {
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
          Open job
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
          ? 'Starting…'
          : uncertain
            ? hasInputs
              ? 'Check previous run'
              : 'Try again'
            : 'Run now'}
      </Button>
      {start.error && !open && <Notice error>{start.error.message}</Notice>}
      {open && (
        <JobDialog title={version.name} pending={start.isPending} onClose={() => setOpen(false)}>
          <p className="text-sm">
            Runs once, now, from <bdi>{version.consent?.member}</bdi>’s account.
          </p>
          <p className="text-sm text-muted-foreground">{words.abilities.join(' ')}</p>
          {start.error && <Notice error>{start.error.message}</Notice>}
          {uncertain ? (
            <>
              <p className="text-sm">Try again to recover the run with the same inputs.</p>
              <ActionGroup className="justify-end">
                <Button disabled={start.isPending} onClick={() => setOpen(false)}>
                  Close for now
                </Button>
                <Button variant="primary" disabled={start.isPending} onClick={retry}>
                  {start.isPending ? 'Starting…' : 'Try again'}
                </Button>
              </ActionGroup>
            </>
          ) : (
            <JobInputForm schema={schema.data} disabled={start.isPending} onSubmit={run}>
              <ActionGroup className="justify-end">
                <Button disabled={start.isPending} onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button variant="primary" type="submit" disabled={start.isPending}>
                  {start.isPending ? 'Starting…' : 'Run now'}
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
  const mutation = useMutation({ mutationFn: decide, onSuccess: onClose });
  return (
    <JobDialog
      title={label}
      pending={mutation.isPending}
      onClose={onClose}
      returnFocus={returnFocus}
    >
      <p className="text-sm">{description}</p>
      {mutation.error ? <Notice error>{mutation.error.message}</Notice> : null}
      <ActionGroup className="justify-end">
        <Button autoFocus disabled={mutation.isPending} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={mutation.isPending}
          onClick={() => mutation.mutate()}
        >
          {mutation.isPending ? 'Saving…' : label}
        </Button>
      </ActionGroup>
    </JobDialog>
  );
}
