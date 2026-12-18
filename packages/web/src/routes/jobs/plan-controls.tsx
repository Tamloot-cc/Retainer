import { RetainerApiError } from '@retainer/sdk';
import {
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
import { AutomationSetup } from '../automations/setup.js';
import { JobAccess } from './approval.js';
import { JobDialog } from './dialog.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey } from './model.js';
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
}: {
  plan: JobPlanDetail;
  live: number;
  focus: FocusWords;
  onDryRun?: () => void;
  onPastVersions?: () => void;
}) {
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
    mutationFn: async (action: 'pause' | 'resume' | 'archive' | 'restore_archive' | 'stop') => {
      const target = { kind: 'plan', id: plan.id } as const;
      const detail = await api.getAutomation(target);
      return api.requestAutomationChange({
        target,
        component: { kind: 'plan' },
        action,
        expectedRevision: detail.revision,
        idempotencyKey: crypto.randomUUID(),
      });
    },
    onSuccess: ({ requestId }) => {
      setReviewId(requestId);
      void client.invalidateQueries({ queryKey });
    },
  });
  const [selection, setSelection] = useState<'discard' | 'archive' | 'stop'>();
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
  const canStop =
    plan.kind === 'shared' &&
    canMutate(session, 'admin') &&
    !!plan.activeVersionId &&
    plan.status !== 'archived' &&
    live > 0;
  const canRestore =
    !!accounts &&
    editable &&
    plan.status === 'archived' &&
    !!plan.activeVersionId &&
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
                const result = await api.stopJobPlanJobs(plan.id, plan.activeVersionId ?? '');
                setMessage(`${countFocus(focus, result.affectedJobs)} stopped`);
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
  const hasMenu = !!onDryRun || !!onPastVersions || canStop || !!paused || canArchive;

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
      {paused || active ? (
        <Button
          touch
          className="min-w-[6.5rem]"
          disabled={setActive.isPending || review.isPending}
          onClick={() => toggle(!!active)}
        >
          {active ? <Pause size={15} aria-hidden /> : <Play size={15} aria-hidden />}
          {active
            ? followUp
              ? automationCopy().pauseFollowUp
              : 'Pause'
            : followUp
              ? automationCopy().resumeFollowUp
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
          {onDryRun ? <MenuAction onSelect={onDryRun}>Dry run</MenuAction> : null}
          {onPastVersions ? <MenuAction onSelect={onPastVersions}>Past versions</MenuAction> : null}
          {(onDryRun || onPastVersions) && (canStop || paused || canArchive) ? (
            <MenuSeparator />
          ) : null}
          {canStop ? (
            <MenuAction
              destructive
              onSelect={() => (accounts ? review.mutate('stop') : setSelection('stop'))}
            >
              {stopLabel}
              {accounts ? '' : '…'}
            </MenuAction>
          ) : null}
          {paused ? (
            <MenuAction destructive onSelect={() => setSelection('discard')}>
              Discard held work…
            </MenuAction>
          ) : null}
          {canArchive ? (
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
      {confirmation ? (
        <PlanConfirmationDialog
          {...confirmation}
          returnFocus={menu.current}
          onClose={() => setSelection(undefined)}
        />
      ) : null}
      {reviewId && <AutomationSetup requestId={reviewId} />}
      {review.error && <Notice error>{review.error.message}</Notice>}
      {setActive.error ? <Notice error>{setActive.error.message}</Notice> : null}
      {message ? <Notice>{message}</Notice> : null}
    </>
  );
  return { controls, feedback };
}

function heldResult(result: JobHeldResult): string {
  const count = result.affectedJobs;
  return count === 0
    ? 'Discarded held work'
    : count === 1
      ? 'Discarded 1 held job'
      : `Discarded ${count} held jobs`;
}

export function JobVersionControls({
  canEdit,
  activeWhilePaused,
  version,
}: {
  canEdit: boolean;
  activeWhilePaused: boolean;
  version: JobPlanVersion;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) });
  const canWithdrawConsent = version.consent?.canGrant && version.consent.granted;
  if (version.withdrawnAt || !canMutate(session)) return null;
  return (
    <>
      {canWithdrawConsent ? (
        <PlanConfirmation
          label="Revoke account consent"
          description="Jobs using this account authorization will need attention."
          decide={async () => {
            await api.withdrawJobPlanConsent(version.planId, version.id);
            await refresh();
          }}
        />
      ) : null}
      {canEdit ? (
        <PlanConfirmation
          label="Withdraw version"
          description={
            activeWhilePaused
              ? 'Withdrawing the active version stops this plan’s live jobs and discards held work. Job history stays available.'
              : 'Jobs using this version will need attention. The plan history stays available.'
          }
          decide={async () => {
            await api.withdrawJobPlanVersion(version.planId, version.id);
            await refresh();
          }}
        />
      ) : null}
    </>
  );
}

function RunSchedule({ version }: { version: JobPlanVersion }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const schema = inputSchema.safeParse(version.inputSchema);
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
            Run once as <bdi>{version.consent?.member}</bdi>.
          </p>
          {version.access.length > 0 && (
            <div className="text-sm">
              <JobAccess access={version.access} />
            </div>
          )}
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

export function PlanConfirmation(props: Confirmation) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  return (
    <>
      <Button touch onClick={(event) => setTrigger(event.currentTarget)}>
        {props.label}
      </Button>
      {trigger ? (
        <PlanConfirmationDialog {...props} returnFocus={trigger} onClose={() => setTrigger(null)} />
      ) : null}
    </>
  );
}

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
