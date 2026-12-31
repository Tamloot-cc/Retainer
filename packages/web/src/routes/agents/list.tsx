import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentSummary } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { useEffect } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Empty, Loading, Page } from '../../ui/index.js';
import { NewAgent } from '../agent/automation.js';
import { canStart } from '../agent/chats-search.js';
import { linkClass } from '../jobs/decision.js';
import { ReadMore } from '../state.js';
import { AgentLine } from '../view.js';
import { AgentStateBadge, PagesError } from './parts.js';
import { LIST_POLL_MS, useAgentPages } from './state.js';
import { needText, workingText } from './words.js';

const columns =
  '@[44rem]/agent-list:grid @[44rem]/agent-list:grid-cols-[minmax(0,1fr)_6rem_11rem] @[44rem]/agent-list:items-center @[44rem]/agent-list:gap-4';

/** Every agent that is not archived (agents-rebuild-step-4 §7.2). */
export function AgentsPage() {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const { query, loaded, items } = useAgentPages<AgentSummary>({
    key: ['list'],
    read: (page) => api.agents(page),
    poll: LIST_POLL_MS,
    enabled: session.agentsAvailable === true,
  });
  const agents = items.filter(({ state }) => state !== 'archived');
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  // A page of archived agents shows nothing, so the next one is read by itself.
  const onlyArchived = loaded && !agents.length && hasNextPage;
  useEffect(() => {
    if (onlyArchived && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [onlyArchived, isFetching, isFetchNextPageError, fetchNextPage]);
  const inChat = canStart('agent', session);
  return (
    <Page title={t`Agents`} actions={inChat ? <NewAgent /> : null}>
      <div className="flex flex-col gap-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <AgentLine read={['list_agents']} write={['create_agent']} />
          <Link to="/automations" className={linkClass}>
            <Trans>Automations</Trans>
          </Link>
        </div>
        <PagesError
          query={query}
          loaded={loaded}
          title={loaded ? t`Couldn’t refresh the agents` : t`Couldn’t load the agents`}
        />
        {query.isPending || (onlyArchived && !isFetchNextPageError) ? (
          <Loading>
            <Trans>Loading agents…</Trans>
          </Loading>
        ) : null}
        {loaded && !agents.length && !hasNextPage ? (
          <Empty
            title={t`No agents yet`}
            description={
              !inChat && canMutate(session)
                ? t`Ask your own agent to build one, through MCP or the CLI.`
                : undefined
            }
          />
        ) : null}
        {agents.length ? (
          <div className="@container/agent-list">
            <ul
              aria-label={t`Agents`}
              className="divide-y divide-border rounded-xl border border-border"
            >
              {agents.map((agent) => (
                <AgentRow key={agent.id} agent={agent} />
              ))}
            </ul>
          </div>
        ) : null}
        {onlyArchived && !isFetchNextPageError ? null : (
          <ReadMore query={query} label={t`More agents`} failure={t`Couldn’t load more agents`} />
        )}
        {agents.length && !inChat && canMutate(session) ? (
          <p className="text-muted-foreground">
            <Trans>For a new one, ask your own agent, through MCP or the CLI.</Trans>
          </p>
        ) : null}
      </div>
    </Page>
  );
}

function AgentRow({ agent }: { agent: AgentSummary }) {
  const { t, i18n } = useLingui();
  const working = agent.live.work + agent.live.routines;
  const need = agent.questionsForYou + agent.unknownResults;
  return (
    <li className="relative px-4 py-3 hover:bg-hover/50 focus-within:bg-hover/50">
      <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${columns}`}>
        <div className="min-w-0 basis-full">
          <Link
            to="/agents/$id"
            params={{ id: agent.id }}
            className="font-medium wrap-anywhere after:absolute after:inset-0 focus-visible:underline"
          >
            <bdi>{agent.name}</bdi>
          </Link>
          {agent.description ? (
            <p dir="auto" className="w-fit max-w-full truncate text-muted-foreground">
              {agent.description}
            </p>
          ) : null}
        </div>
        <div>
          <AgentStateBadge state={agent.state} />
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
          {working ? <span className="tabular-nums">{workingText(working, i18n)}</span> : null}
          {need ? <Badge tone="pending">{needText(need, i18n)}</Badge> : null}
          {agent.failing ? <Badge tone="error">{t`Failing`}</Badge> : null}
          {agent.blockedTriggers || agent.pausedReason === 'failures' ? (
            <Badge tone="error">{t`Blocked`}</Badge>
          ) : null}
          {agent.pendingCheck === 'failed' ? <Badge tone="error">{t`Change failed`}</Badge> : null}
        </div>
      </div>
    </li>
  );
}
