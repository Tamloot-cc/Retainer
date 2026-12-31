import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentUpdate } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { api, useWorkspace } from '../../api/client.js';
import { RelativeTime } from '../../ui/index.js';
import { ReadMore } from '../state.js';
import { PagesError } from './parts.js';
import { LIST_POLL_MS, useAgentPages } from './state.js';

export function AgentUpdates({ agent }: { agent?: string }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const { query, loaded, items } = useAgentPages<AgentUpdate>({
    key: ['updates', agent ?? 'home'],
    read: (page) =>
      api.agentUpdates({ ...page, ...(agent ? { agent } : {}), limit: agent ? 10 : 3 }),
    enabled: session.agentsAvailable === true,
    poll: LIST_POLL_MS,
  });
  if (!items.length && !query.error) return null;
  return (
    <section aria-label={t`Agent updates`} className="space-y-2">
      <h2 className="text-sm font-medium">
        <Trans>Agent updates</Trans>
      </h2>
      <PagesError query={query} loaded={loaded} title={t`Couldn’t load updates`} />
      {items.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {items.map((item) => (
            <li key={item.id} className="px-4 py-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <Link
                  className="font-medium wrap-anywhere hover:underline"
                  to="/agents/$id"
                  params={{ id: item.agentId }}
                  search={{ assignment: item.assignmentId }}
                >
                  {agent ? <Trans>View assignment</Trans> : <bdi>{item.agentName}</bdi>}
                </Link>
                <RelativeTime at={item.postedAt} />
              </div>
              <p dir="auto" className="mt-1 whitespace-pre-wrap wrap-anywhere">
                {item.text}
              </p>
            </li>
          ))}
        </ul>
      )}
      {agent && <ReadMore query={query} label={t`Show more`} failure={t`Couldn’t load more`} />}
    </section>
  );
}
