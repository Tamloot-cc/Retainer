import { type PreparedRoutineRun, RetainerApiError } from '@retainer/sdk';
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { ManualCutoverNotice } from './manual-cutover-notice.js';

function acknowledgedRuns(key: string): string[] | undefined {
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? 'null');
    if (Array.isArray(stored) && stored.length > 0 && stored.every((id) => typeof id === 'string'))
      return stored;
  } catch {
    // Storage can be unavailable in this browser.
  }
}

export function ManualRunCard({ action }: { action: PreparedRoutineRun }) {
  const { session } = useWorkspace();
  const heading = useId();
  const receiptKey = `retainer:run:${JSON.stringify([
    session.workspace.id,
    session.actor.type,
    session.actor.id,
    action.actionId,
  ])}`;
  const deadline = Date.parse(action.expiresAt);
  const [expired, setExpired] = useState(() => deadline <= Date.now());
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const run = useMutation({
    mutationFn: () =>
      api.runRoutine(
        action.routineId,
        action.records.map(({ id }) => id),
        {
          expectedVersionId: action.versionId,
          actionId: action.actionId,
        },
      ),
    onSuccess: ({ runs }) => {
      try {
        window.sessionStorage.setItem(receiptKey, JSON.stringify(runs));
      } catch {
        // The mutation still shows the receipt when storage is unavailable.
      }
    },
  });
  const stale =
    run.error instanceof RetainerApiError && run.error.code === 'routine_version_changed';
  const movedToJobs =
    run.error instanceof RetainerApiError && run.error.code === 'routine_manual_cutover';
  const canRun = canMutate(session) && session.actor.type === 'user';
  const runs = run.data?.runs ?? acknowledgedRuns(receiptKey);
  return (
    <DraftCard
      notice={run.error && !movedToJobs && <Notice error>{run.error.message}</Notice>}
      actions={
        runs ? (
          runs.length === 1 && runs[0] ? (
            <Link to="/routines/$id/runs/$run" params={{ id: action.routineId, run: runs[0] }}>
              Open run
            </Link>
          ) : (
            <Link to="/routines/$id" params={{ id: action.routineId }} hash="runs">
              Open runs
            </Link>
          )
        ) : canRun && !expired && !stale && !movedToJobs ? (
          <Button
            variant="primary"
            size="small"
            disabled={run.isPending}
            aria-describedby={heading}
            onClick={() => run.mutate()}
          >
            Run routine
          </Button>
        ) : undefined
      }
    >
      <h2 id={heading} className="text-sm font-medium">
        {action.name} · Version {action.versionNumber}
      </h2>
      <p className="text-sm">{action.summary}</p>
      <ul aria-label="Target records" className="space-y-1 text-sm">
        {action.records.map((record) => (
          <li key={record.id}>
            <Link to="/r/$id" params={{ id: record.id }}>
              {record.label ?? record.id}
            </Link>
          </li>
        ))}
      </ul>
      {!runs && movedToJobs && <ManualCutoverNotice />}
      {!runs && !movedToJobs && expired && (
        <Notice>This action expired. Ask the agent to prepare the run again.</Notice>
      )}
      {!runs && !expired && !canRun && (
        <Notice>Write access is required to run this routine.</Notice>
      )}
      <span role="status" className={runs ? 'text-sm' : 'sr-only'}>
        {runs && (runs.length === 1 ? 'Queued 1 run.' : `Queued ${runs.length} runs.`)}
      </span>
    </DraftCard>
  );
}
