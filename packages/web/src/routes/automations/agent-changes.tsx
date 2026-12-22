import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentChange } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, EntryTime, Notice } from '../../ui/index.js';
import { dashboardKey } from '../dashboards/keys.js';
import { useRefreshJobs } from '../jobs/model.js';
import { voiceAgentsKey } from '../voice-agents/preview.js';
import { OperationFailure } from './failure.js';

const FIRST = 3;

/**
 * What the person's agents did for them this week, each with Undo
 * (docs/specs/agent-trust.md 9). Nothing here waits for an answer, so it shows
 * nothing while it loads, when it is empty and when it cannot be read.
 */
export function AgentChangesSection() {
  const { t } = useLingui();
  const { session, accounts, staff } = useWorkspace();
  const [all, setAll] = useState(false);
  const query = useQuery({
    queryKey: [session.workspace.id, 'automations', 'agent-changes'],
    queryFn: ({ signal }) => api.agentChanges(signal),
    enabled: !!accounts && !staff,
  });
  const changes = query.data?.changes ?? [];
  if (!changes.length) return null;
  return (
    <section aria-label={t`Changed by your agents`} className="space-y-2">
      <h2 className="text-sm font-medium">
        <Trans>Changed by your agents</Trans>
      </h2>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {(all ? changes : changes.slice(0, FIRST)).map((change) => (
          <ChangeRow key={change.id} change={change} />
        ))}
      </ul>
      {!all && changes.length > FIRST ? (
        <Button size="small" variant="ghost" touch onClick={() => setAll(true)}>
          <Trans>Show all {changes.length}</Trans>
        </Button>
      ) : null}
    </section>
  );
}

function ChangeRow({ change }: { change: AgentChange }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const refresh = useRefreshJobs();
  const undo = useMutation({
    mutationFn: () => api.undo(change.undo?.id ?? change.id),
    onSuccess: () =>
      Promise.all([
        refresh(),
        change.kind === 'dashboard' &&
          client.invalidateQueries({ queryKey: dashboardKey(session.workspace.id) }),
        change.kind === 'view' &&
          client.invalidateQueries({ queryKey: [session.workspace.id, 'views'] }),
        client.invalidateQueries({ queryKey: voiceAgentsKey(session.workspace.id) }),
      ]),
  });
  const undone = change.undone || undo.isSuccess;
  const agent = <bdi>{change.agent}</bdi>;
  return (
    <li className="space-y-2 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1 basis-48 wrap-anywhere">
          {change.kind === 'automation' ? (
            <Link
              to="/automations/decide/$requestId"
              params={{ requestId: change.id }}
              className="font-medium hover:underline"
            >
              <bdi>{change.title}</bdi>
            </Link>
          ) : (
            <span className="font-medium">
              <bdi>{change.title}</bdi>
            </span>
          )}
          <p className="text-muted-foreground">
            {change.kind === 'view' ? (
              <>
                <Trans>View</Trans> ·{' '}
              </>
            ) : change.kind === 'dashboard' ? (
              <>
                <Trans>Dashboard</Trans> ·{' '}
              </>
            ) : null}
            {undone ? (
              <Trans>Undone</Trans>
            ) : change.live ? (
              <Trans>Turned on by {agent}</Trans>
            ) : change.change === 'created' ? (
              <Trans>Created by {agent}</Trans>
            ) : change.change === 'deleted' ? (
              <Trans>Deleted by {agent}</Trans>
            ) : (
              <Trans>Changed by {agent}</Trans>
            )}{' '}
            · <EntryTime at={change.at} />
          </p>
          {change.summary && change.summary !== change.title ? (
            <p className="text-muted-foreground">
              <bdi>{change.summary}</bdi>
            </p>
          ) : null}
        </div>
        {change.undo && !undone ? (
          <Button
            size="small"
            touch
            disabled={undo.isPending}
            aria-label={t`Undo: ${change.title}`}
            onClick={() => undo.mutate()}
          >
            <Trans>Undo</Trans>
          </Button>
        ) : null}
      </div>
      {undo.error ? (
        <Notice error>
          <OperationFailure error={undo.error} />
        </Notice>
      ) : null}
    </li>
  );
}
