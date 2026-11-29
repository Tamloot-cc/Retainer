import { RetainerApiError } from '@retainer/sdk';
import type { PreparedEnrollment } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { routinesKey } from './model.js';

export function EnrollmentStartCard({ action }: { action: PreparedEnrollment }) {
  const { session } = useWorkspace();
  const cache = useQueryClient();
  const heading = useId();
  const workspace = session.workspace.id;
  const receiptKey = `retainer:enrollment:${JSON.stringify([workspace, session.actor.id, action.actionId])}`;
  const deadline = Date.parse(action.expiresAt);
  const [expired, setExpired] = useState(() => deadline <= Date.now());
  const [started, setStarted] = useState(() => {
    try {
      return window.sessionStorage.getItem(receiptKey) === 'started';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const start = useMutation({
    mutationFn: () =>
      api.startEnrollment(
        action.routineId,
        {
          recordIds: action.records.map(({ id }) => id),
          input: action.input,
          expectedVersionId: action.versionId,
        },
        action.actionId,
      ),
    onSuccess: () => {
      setStarted(true);
      try {
        window.sessionStorage.setItem(receiptKey, 'started');
      } catch {
        /* Receipt remains visible. */
      }
      void cache.invalidateQueries({ queryKey: routinesKey(workspace) });
    },
  });
  const stale = start.error instanceof RetainerApiError && [409, 422].includes(start.error.status);
  const writable = canMutate(session) && session.actor.type === 'user';
  const labels = new Map(
    action.inputFields.map(({ key, description }) => [key, description ?? key]),
  );
  return (
    <DraftCard
      notice={start.error && <Notice error>{start.error.message}</Notice>}
      actions={
        started ? (
          <Link to="/routines/$id" params={{ id: action.routineId }} hash="enrollments">
            Open
          </Link>
        ) : !expired && !stale && writable ? (
          <Button
            variant="primary"
            size="small"
            disabled={start.isPending}
            aria-describedby={heading}
            onClick={() => start.mutate()}
          >
            {start.isPending ? 'Starting…' : 'Start'}
          </Button>
        ) : undefined
      }
    >
      <h2 id={heading} className="text-sm font-medium">
        {action.name} · Version {action.versionNumber}
      </h2>
      <p className="text-sm">{action.summary}</p>
      <ul aria-label="Target records" className="space-y-1 text-sm">
        {action.records.map(({ id, label }) => (
          <li key={id}>
            <Link to="/r/$id" params={{ id }}>
              {label ?? id}
            </Link>
          </li>
        ))}
      </ul>
      <dl className="space-y-2 text-sm">
        {Object.entries(action.input).map(([key, value]) => (
          <div key={key}>
            <dt className="font-medium">{labels.get(key) ?? key}</dt>
            <dd className="whitespace-pre-wrap break-words">
              {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-sm">
        Each record can run up to {action.limits.runs} times over {action.limits.days} days.
      </p>
      {action.tools.length > 0 && (
        <ul aria-label="Available tools" className="space-y-1 text-sm">
          {action.tools.map(({ name, effect, connection }) => {
            const limit = action.limits.tools[name];
            return (
              <li key={name}>
                {name} · {effect}
                {connection === 'member' ? ' · Uses the starter’s account' : ''}
                {limit?.max !== undefined ? ` · Up to ${limit.max} calls` : ''}
                {limit?.gapHours !== undefined
                  ? ` · At least ${limit.gapHours} hours between calls`
                  : ''}
              </li>
            );
          })}
        </ul>
      )}
      {!started && (expired || stale) && <Notice>Ask the agent to prepare the start again.</Notice>}
      {!started && !expired && !writable && <Notice>Write access is required to start.</Notice>}
      <span role="status" className={started ? 'text-sm' : 'sr-only'}>
        {started ? 'Started' : ''}
      </span>
    </DraftCard>
  );
}
