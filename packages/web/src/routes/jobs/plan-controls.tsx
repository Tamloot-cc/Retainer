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
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Notice } from '../../ui/index.js';
import { JobApproval } from './approval.js';
import { JobDialog } from './dialog.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey } from './model.js';
import { sendNoun } from './plain.js';

const statusLabels = { draft: 'Draft', active: 'Active', paused: 'Paused', archived: 'Archived' };

export function JobPlanControls({ plan }: { plan: JobPlanDetail }) {
  const { session } = useWorkspace();
  const admin = canMutate(session, 'admin');
  const editable = plan.canEdit === true && canMutate(session);
  const version = plan.versions.find(({ id }) => id === plan.activeVersionId);
  const control = plan.kind === 'shared' && admin && version;
  const client = useQueryClient();
  const queryKey = jobsKey(session.workspace.id);
  const [message, setMessage] = useState<string>();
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
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge>{statusLabels[plan.status]}</Badge>
        {control && plan.status === 'active' ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={setActive.isPending}
              onClick={() => setActive.mutate({ versionId: version.id, pause: true })}
            >
              Pause plan
            </Button>
            {plan.triggers.some(
              ({ source, status }) => source.kind === 'schedule' && status === 'enabled',
            ) ? (
              <RunSchedule version={version} />
            ) : null}
          </>
        ) : null}
        {control && plan.status === 'paused' ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={setActive.isPending}
              onClick={() => setActive.mutate({ versionId: version.id, pause: false })}
            >
              Resume plan
            </Button>
            <PlanConfirmation
              label="Discard held work"
              description="Stop the jobs held with work queued. Their history stays available and the plan stays paused."
              decide={() => discard(version.id)}
            />
          </>
        ) : null}
        {editable && plan.status !== 'archived' ? (
          <PlanConfirmation
            label="Archive plan"
            description={
              plan.status === 'paused'
                ? 'Archiving turns off the plan’s triggers, stops its live jobs, and discards held work. Job history stays available.'
                : 'This turns off the plan’s triggers and closes it to new starts. Jobs that already started can continue.'
            }
            decide={async () => {
              await api.archiveJobPlan(plan.id);
              await client.invalidateQueries({ queryKey });
            }}
          />
        ) : null}
      </div>
      {plan.status === 'paused' ? (
        <p className="text-sm text-muted-foreground">
          Resume to let held jobs run and accept new starts.
        </p>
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
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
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
                  account: version.consent?.accounts.join(', '),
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

function PlanConfirmation({
  label,
  description,
  decide,
}: {
  label: string;
  description: string;
  decide: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const mutation = useMutation({ mutationFn: decide, onSuccess: () => setOpen(false) });
  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          mutation.reset();
          setOpen(true);
        }}
      >
        {label}
      </Button>
      {open ? (
        <JobDialog title={label} pending={mutation.isPending} onClose={() => setOpen(false)}>
          <p className="text-sm">{description}</p>
          {mutation.error ? <Notice error>{mutation.error.message}</Notice> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              autoFocus
              disabled={mutation.isPending}
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={mutation.isPending}
              onClick={() => mutation.mutate()}
            >
              {mutation.isPending ? 'Saving…' : label}
            </Button>
          </div>
        </JobDialog>
      ) : null}
    </>
  );
}
