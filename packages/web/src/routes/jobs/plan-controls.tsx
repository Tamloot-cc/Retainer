import {
  inputSchema,
  type JobHeldResult,
  type JobPlanDetail,
  type JobPlanVersion,
  type JobRunNowInput,
  objectInput,
} from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Archive, Ellipsis, Pause, Play, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Menu, MenuAction, Notice } from '../../ui/index.js';
import { JobApproval } from './approval.js';
import { JobDialog } from './dialog.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey } from './model.js';
import { sendNoun } from './plain.js';
import { PlanStatusBadge } from './state.js';

export function JobPlanControls({ plan }: { plan: JobPlanDetail }) {
  const { session } = useWorkspace();
  const admin = canMutate(session, 'admin');
  const editable = plan.canEdit === true && canMutate(session);
  const version = plan.versions.find(({ id }) => id === plan.activeVersionId);
  const control = plan.kind === 'shared' && admin && version;
  const client = useQueryClient();
  const queryKey = jobsKey(session.workspace.id);
  const [message, setMessage] = useState<string>();
  const [selection, setSelection] = useState<'discard' | 'archive'>();
  const menu = useRef<HTMLButtonElement>(null);
  const setActive = useMutation({
    mutationFn: ({ versionId, pause }: { versionId: string; pause: boolean }) =>
      pause ? api.pauseJobPlan(plan.id, versionId) : api.resumeJobPlan(plan.id, versionId),
    onSuccess: (plan) => {
      setMessage(plan.status === 'paused' ? 'Plan paused' : 'Plan resumed');
      void client.invalidateQueries({ queryKey });
    },
  });
  async function discard(expectedVersionId: string) {
    const result = await api.releaseHeldJobs(plan.id, { expectedVersionId, action: 'discard' });
    setMessage(heldResult(result));
    await client.invalidateQueries({ queryKey });
  }
  const canArchive = editable && plan.status !== 'archived';
  const paused = control && plan.status === 'paused';
  const active = control && plan.status === 'active';
  const confirmation: Confirmation | undefined =
    selection === 'discard' && paused
      ? {
          label: 'Discard held work',
          description:
            'Stop the jobs held with work queued. Their history stays available and the plan stays paused.',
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
        : undefined;
  if (selection && !confirmation) setSelection(undefined);

  return (
    <div className="space-y-3">
      <fieldset className="flex min-w-0 flex-wrap items-center gap-2">
        <legend className="sr-only">Plan actions</legend>
        <div className="me-auto">
          <PlanStatusBadge plan={plan} />
        </div>
        {paused ? (
          <Button
            variant="primary"
            className="pointer-coarse:min-h-11"
            disabled={setActive.isPending}
            onClick={() => setActive.mutate({ versionId: version.id, pause: false })}
          >
            <Play size={15} aria-hidden />
            Resume
          </Button>
        ) : null}
        {active &&
        plan.triggers.some(
          ({ source, status }) => source.kind === 'schedule' && status === 'enabled',
        ) ? (
          <RunSchedule version={version} />
        ) : null}
        {active || paused || canArchive ? (
          <Menu
            label="More plan actions"
            align="end"
            trigger={
              <Button
                ref={menu}
                size="icon"
                variant="ghost"
                aria-label="More plan actions"
                className="pointer-coarse:size-11"
              >
                <Ellipsis size={18} aria-hidden />
              </Button>
            }
          >
            {active ? (
              <MenuAction
                disabled={setActive.isPending}
                onSelect={() => setActive.mutate({ versionId: version.id, pause: true })}
              >
                <Pause size={15} aria-hidden />
                Pause plan
              </MenuAction>
            ) : null}
            {paused ? (
              <MenuAction destructive onSelect={() => setSelection('discard')}>
                <Trash2 size={15} aria-hidden />
                Discard held work…
              </MenuAction>
            ) : null}
            {canArchive ? (
              <MenuAction destructive onSelect={() => setSelection('archive')}>
                <Archive size={15} aria-hidden />
                Archive plan…
              </MenuAction>
            ) : null}
          </Menu>
        ) : null}
      </fieldset>
      {confirmation ? (
        <PlanConfirmationDialog
          {...confirmation}
          returnFocus={menu.current}
          onClose={() => setSelection(undefined)}
        />
      ) : null}
      {setActive.error ? <Notice error>{setActive.error.message}</Notice> : null}
      {message ? <Notice>{message}</Notice> : null}
    </div>
  );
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
  const [key, setKey] = useState(() => crypto.randomUUID());
  const schema = inputSchema.safeParse(version.inputSchema);
  const canSupplyInputs = version.consent?.canGrant && version.consent.granted;
  const start = useMutation({
    mutationFn: (input: JobRunNowInput['input']) =>
      api.runJobScheduleNow(version.planId, { expectedVersionId: version.id, input }, key),
    onSuccess: () => void client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
  });
  const close = () => {
    start.reset();
    setKey(crypto.randomUUID());
    setOpen(false);
  };
  if (!schema.success) return null;
  const hasInputs = Object.keys(schema.data.properties ?? {}).length > 0;
  return (
    <>
      <Button type="button" className="pointer-coarse:min-h-11" onClick={() => setOpen(true)}>
        <Play size={15} aria-hidden />
        Run now
      </Button>
      {open ? (
        <JobDialog title="Run schedule now" pending={start.isPending} onClose={close}>
          {start.data ? (
            <>
              <Notice>Job started</Notice>
              <Link to="/jobs/$jobId" params={{ jobId: start.data.jobId }} className="underline">
                Open job
              </Link>
              <Button type="button" className="mt-3 w-fit" onClick={close}>
                Done
              </Button>
            </>
          ) : (
            <>
              <JobApproval
                details={{
                  title: 'Start one job using the active schedule’s approval.',
                  name: version.name,
                  description: version.description,
                  goal: version.goal,
                  completion: version.completionCriteria,
                  source: version.source,
                  member: version.consent?.member ?? 'The schedule’s consenting member',
                  accounts: version.consent?.accounts,
                  access: version.access,
                  limits: version.limits,
                  sendNoun: sendNoun(version.grantCeiling),
                }}
              />
              {hasInputs ? (
                <p className="text-sm text-muted-foreground">
                  {canSupplyInputs
                    ? 'Add optional starting inputs for this run.'
                    : `Run the schedule as approved. Only ${version.consent?.member ?? 'the consenting member'} can add starting inputs.`}
                </p>
              ) : null}
              <JobInputForm
                schema={canSupplyInputs ? schema.data : objectInput({})}
                onSubmit={(input) => start.mutate(input)}
              >
                {start.error ? <Notice error>{start.error.message}</Notice> : null}
                <Button type="submit" disabled={start.isPending}>
                  {start.isPending ? 'Starting…' : 'Run schedule'}
                </Button>
              </JobInputForm>
              <Button
                type="button"
                className="w-fit"
                variant="outline"
                autoFocus
                disabled={start.isPending}
                onClick={close}
              >
                Cancel
              </Button>
            </>
          )}
        </JobDialog>
      ) : null}
    </>
  );
}

type Confirmation = {
  label: string;
  description: string;
  decide: () => Promise<void>;
  /** Primary for a step that undoes nothing, such as retrying Stuck jobs. */
  variant?: 'destructive' | 'primary';
};

export function PlanConfirmation(props: Confirmation) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  return (
    <>
      <Button onClick={(event) => setTrigger(event.currentTarget)}>{props.label}</Button>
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
  variant = 'destructive',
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
        <Button variant={variant} disabled={mutation.isPending} onClick={() => mutation.mutate()}>
          {mutation.isPending ? 'Saving…' : label}
        </Button>
      </ActionGroup>
    </JobDialog>
  );
}
