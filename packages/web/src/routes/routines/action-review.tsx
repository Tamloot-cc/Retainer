import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Notice, Page } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { QueryError } from '../state.js';
import { isManualCutover, ManualCutoverNotice } from './manual-cutover-notice.js';
import { routinesKey } from './model.js';

export function RoutineActionCard({ actionId }: { actionId: string }) {
  const { session } = useWorkspace();
  const cache = useQueryClient();
  const workspaceId = session.workspace.id;
  const key = ['routine-action', workspaceId, session.actor.id, actionId];
  const review = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.routineAction(actionId, signal),
  });
  const expiry = review.data?.expiresAt;
  const [elapsed, setElapsed] = useState<string>();
  useEffect(() => {
    if (!expiry) return;
    const timer = window.setTimeout(
      () => setElapsed(expiry),
      Math.max(0, Date.parse(expiry) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [expiry]);
  const confirm = useMutation({
    mutationFn: () => api.confirmRoutineAction(actionId),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: key });
      void cache.invalidateQueries({ queryKey: routinesKey(workspaceId) });
    },
  });
  if (review.isPending) return <Notice>Loading routine action…</Notice>;
  if (review.isError)
    return (
      <QueryError
        error={review.error}
        title="Couldn’t load the routine review"
        retry={() => void review.refetch()}
        retrying={review.isFetching}
      />
    );
  const action = review.data;
  const receipt = confirm.data ?? action.receipt;
  const movedToJobs = action.manualWorkMovedToJobs || isManualCutover(confirm.error);
  const expired =
    action.status === 'expired' ||
    elapsed === action.expiresAt ||
    Date.parse(action.expiresAt) <= Date.now();
  const enrollment = action.kind === 'enrollment' ? action : undefined;
  const runId =
    receipt && 'runs' in receipt && receipt.runs.length === 1 ? receipt.runs[0] : undefined;
  const inputLabels = new Map(
    enrollment?.inputFields.map(({ key, description }) => [key, description ?? key]),
  );
  return (
    <DraftCard
      notice={confirm.error && !movedToJobs && <Notice error>{confirm.error.message}</Notice>}
      actions={
        receipt ? (
          runId ? (
            <Link to="/routines/$id/runs/$run" params={{ id: action.routineId, run: runId }}>
              Open run
            </Link>
          ) : (
            <Link
              to="/routines/$id"
              params={{ id: action.routineId }}
              hash={enrollment ? 'enrollments' : 'runs'}
            >
              {enrollment ? 'Open enrollments' : 'Open runs'}
            </Link>
          )
        ) : action.canConfirm && !expired && !movedToJobs ? (
          <Button
            variant="primary"
            size="small"
            disabled={confirm.isPending}
            onClick={() => confirm.mutate()}
          >
            {enrollment ? 'Start' : 'Run routine'}
          </Button>
        ) : undefined
      }
    >
      <h2 className="text-sm font-medium wrap-anywhere">
        {action.name} · Version {action.versionNumber}
      </h2>
      <p className="text-sm">{action.summary}</p>
      <ul aria-label="Target records" className="space-y-1 text-sm">
        {action.records.map(({ id, label }) => (
          <li key={id}>
            <Link className="wrap-anywhere" to="/r/$id" params={{ id }}>
              {label ?? id}
            </Link>
          </li>
        ))}
      </ul>
      {enrollment && (
        <>
          <dl className="space-y-2 text-sm">
            {Object.entries(enrollment.input).map(([key, value]) => (
              <div key={key}>
                <dt className="font-medium">{inputLabels.get(key) ?? key}</dt>
                <dd className="whitespace-pre-wrap break-words">
                  {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
                </dd>
              </div>
            ))}
          </dl>
          <p className="text-sm">
            Each record can run up to {enrollment.limits.runs} times over {enrollment.limits.days}{' '}
            days.
          </p>
        </>
      )}
      {action.tools.length > 0 && (
        <ul aria-label="Declared tool effects" className="space-y-1 text-sm">
          {action.tools.map(({ name, effect, connection, accountOwner }) => {
            const limit = enrollment?.limits.tools[name];
            return (
              <li key={name}>
                {name} · {effect}
                {accountOwner
                  ? ` · Uses ${accountOwner.name}’s connected account`
                  : connection === 'member'
                    ? ` · Uses ${action.reviewer}’s connected account`
                    : ''}
                {limit?.max !== undefined ? ` · Up to ${limit.max} calls` : ''}
                {limit?.gapHours !== undefined
                  ? ` · At least ${limit.gapHours} hours between calls`
                  : ''}
              </li>
            );
          })}
        </ul>
      )}
      {!receipt && movedToJobs && <ManualCutoverNotice />}
      {!receipt && !movedToJobs && expired && (
        <Notice>This action expired. Prepare a new action to continue.</Notice>
      )}
      {!receipt && !movedToJobs && !expired && !action.canConfirm && (
        <Notice>
          {action.runtimeUnavailable
            ? 'The routine runner is unavailable.'
            : 'Write access is required to confirm this action.'}
        </Notice>
      )}
      <p role="status" className={receipt ? 'text-sm' : 'sr-only'}>
        {receipt &&
          ('enrollments' in receipt
            ? 'Started'
            : `Queued ${receipt.runs.length} ${receipt.runs.length === 1 ? 'run' : 'runs'}.`)}
      </p>
    </DraftCard>
  );
}

export function RoutineActionReviewPage() {
  const { workspaceId, actionId } = useParams({ strict: false }) as {
    workspaceId: string;
    actionId: string;
  };
  const { session } = useWorkspace();
  return (
    <Page title="Review routine action">
      {workspaceId === session.workspace.id ? (
        <RoutineActionCard actionId={actionId} />
      ) : (
        <Notice error>This routine action is unavailable in the current workspace.</Notice>
      )}
    </Page>
  );
}
