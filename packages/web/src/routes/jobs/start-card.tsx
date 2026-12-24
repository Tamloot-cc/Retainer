import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JobDraftCard, JobPlanDetail } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { Decide, DecisionCard, JobStarted, linkClass, ProblemList } from './decision.js';
import { inputRows } from './input-fields.js';
import { jobsKey, useVersionWords } from './model.js';
import { shortLimitsText } from './plain.js';
import { JobPreview } from './preview.js';

function waitingMessage({
  unavailable,
  validation,
  writable,
}: {
  unavailable: boolean;
  validation: JobPlanDetail['versions'][number]['validation']['status'] | undefined;
  writable: boolean;
}) {
  if (unavailable) return msg`This is no longer available. Ask the agent to prepare it again.`;
  if (validation === 'invalid') return msg`The check found a problem. Ask the agent to fix it.`;
  if (!writable) return msg`A workspace member with write access can start it.`;
  if (validation === 'pending') return msg`Checking it…`;
  return msg`Preparing it…`;
}

export function JobDraftReview({ draft }: { draft: Extract<JobDraftCard, { kind: 'job_start' }> }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = jobsKey(session.workspace.id);
  const writable = canMutate(session);
  const receipt = useQuery({
    queryKey: [...key, 'start', draft.planId, draft.requestId],
    queryFn: ({ signal }) => api.jobStartReceipt(draft.planId, draft.requestId, signal),
    enabled: writable,
  });
  const versionId = draft.start.expectedVersionId;
  const pinned = (detail?: JobPlanDetail) => detail?.versions.find(({ id }) => id === versionId);
  const awaitingStart = writable && receipt.isSuccess && !receipt.data;
  const plan = useQuery({
    queryKey: [...key, 'plan', draft.planId],
    queryFn: ({ signal }) => api.jobPlan(draft.planId, signal),
    enabled: awaitingStart,
    refetchInterval: ({ state }) => {
      const version = pinned(state.data);
      return !state.error &&
        state.data?.status === 'draft' &&
        !version?.withdrawnAt &&
        version?.validation.status === 'pending'
        ? 1500
        : false;
    },
  });
  const version = pinned(plan.data);
  const validation = version?.validation.status;
  const unavailable =
    plan.data && (!version || version.withdrawnAt || plan.data.status === 'archived');
  const review = useQuery({
    queryKey: [...key, 'prepare', draft.planId, draft.requestId],
    queryFn: ({ signal }) => api.prepareJob(draft.planId, draft.start, signal),
    enabled: awaitingStart && !unavailable && validation === 'valid',
    retry: false,
  });
  const start = useMutation({
    mutationFn: (approvalProof: string) =>
      api.startJob(draft.planId, { ...draft.start, approvalProof }, draft.requestId),
    onSuccess: (data) => {
      client.setQueryData([...key, 'start', draft.planId, draft.requestId], data);
      void client.invalidateQueries({ queryKey: key });
    },
  });
  const [dryRun, setDryRun] = useState(false);
  const prepared = unavailable ? undefined : review.data;
  const words = useVersionWords(
    version,
    prepared && {
      member: prepared.member.name,
      accounts: prepared.accounts.map(({ label }) => label),
    },
  );
  const started = start.data ?? receipt.data;
  if (started) return <JobStarted jobId={started.jobId} undoable={!!start.data} />;
  const invalid = validation === 'invalid';
  const error = receipt.error ?? plan.error ?? review.error ?? start.error;
  const problems = invalid ? version?.validation.problems : undefined;
  const oneOff = plan.data?.kind !== 'shared';
  const acts = words.rows.find(({ key }) => key === 'acts')?.lines[0];
  return (
    <DecisionCard
      eyebrow={
        <>
          {oneOff ? t`One-off automation` : t`Automation`}
          {prepared?.focus ? (
            <>
              {t` for `}
              <bdi>{prepared.focus.label ?? t`Untitled record`}</bdi>
            </>
          ) : null}
        </>
      }
      title={version?.name ?? t`Automation`}
      text={
        prepared
          ? `${t`Runs once, now.`} ${prepared.description ?? prepared.goal}`
          : error
            ? null
            : i18n._(waitingMessage({ unavailable: !!unavailable, validation, writable }))
      }
      rows={
        prepared
          ? [
              ...inputRows(prepared.input, i18n),
              ...(acts ? [{ label: t`Uses`, value: acts }] : []),
              { label: t`Can do`, value: words.abilities.join(' ') },
              { label: t`Limits`, value: shortLimitsText(prepared.limits, words.send, i18n) },
            ]
          : []
      }
      actions={
        <>
          {prepared ? (
            <Decide
              disabled={!writable || start.isPending || review.isFetching}
              onClick={() => start.mutate(prepared.approvalProof)}
            >
              <Trans>Start</Trans>
            </Decide>
          ) : null}
          {prepared && version && !dryRun && (!oneOff || plan.data?.canEdit) ? (
            <Button touch onClick={() => setDryRun(true)}>
              <Trans>Dry run</Trans>
            </Button>
          ) : null}
          {version ? (
            <Link
              className={linkClass}
              to="/jobs/plans/$planId"
              params={{ planId: draft.planId }}
              search={{ version: versionId }}
            >
              <Trans>Details</Trans>
            </Link>
          ) : null}
        </>
      }
    >
      {error ? <Notice error>{<OperationFailure error={error} />}</Notice> : null}
      <ProblemList problems={problems} />
      {dryRun && version ? <JobPreview version={version} onClose={() => setDryRun(false)} /> : null}
    </DecisionCard>
  );
}
