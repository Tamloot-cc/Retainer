import { type PreparedRoutineRun, RetainerApiError } from '@retainer/sdk';
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';

export function ManualRunCard({ action }: { action: PreparedRoutineRun }) {
  const { session } = useWorkspace();
  const heading = useId();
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
  });
  const stale =
    run.error instanceof RetainerApiError && run.error.code === 'routine_version_changed';
  const canRun = canMutate(session) && session.actor.type === 'user';
  const runs = run.data?.runs;
  return (
    <DraftCard
      notice={run.error && <Notice error>{run.error.message}</Notice>}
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
        ) : canRun && !expired && !stale ? (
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
      {!runs && expired && (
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
