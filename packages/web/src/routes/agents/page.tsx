import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentDetail, AgentState } from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Ellipsis, Pause, Play } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import {
  Button,
  Loading,
  Menu,
  MenuAction,
  Notice,
  Page,
  SidePanelLayout,
  Tabs,
} from '../../ui/index.js';
import { EditChatPanel, EditChatToggle, useEditChat } from '../agent/edit-chat.js';
import { OperationFailure } from '../automations/failure.js';
import { Strip } from '../jobs/decision.js';
import { QueryError } from '../state.js';
import { AgentLine } from '../view.js';
import { OpenAssignment } from './assignment.js';
import { AgentAssignments } from './assignments.js';
import { AgentConversations, OpenConversation } from './conversations.js';
import { AgentMap } from './map.js';
import { AgentBreadcrumbs, AgentStateBadge, ConfirmDialog } from './parts.js';
import { SendBox } from './send-box.js';
import { AgentSetup } from './setup.js';
import {
  AGENT_TABS,
  type AgentSearch,
  agentsKey,
  LIST_POLL_MS,
  LIVE_POLL_MS,
  useRefreshAgents,
} from './state.js';
import { AgentUpdates } from './updates.js';
import { blockedTriggerText } from './words.js';

/** One agent on one page: its work, what was said, and how it is set up (agents-rebuild-step-4 §7.3). */
export function AgentPage() {
  const { t } = useLingui();
  const { id } = useParams({ from: '/agents/$id' });
  const { session } = useWorkspace();
  const query = useQuery({
    queryKey: [...agentsKey(session.workspace.id), 'one', id],
    queryFn: (context) => readWithStaleData(context, () => api.agent(id, context.signal)),
    enabled: session.agentsAvailable === true,
    // The check of a saved version ends by itself, and so does work in progress.
    refetchInterval: ({ state }) =>
      state.data?.pendingCheck === 'checking' ? LIVE_POLL_MS : LIST_POLL_MS,
  });
  const failure = query.error ? (
    <QueryError
      error={query.error}
      title={query.data ? t`Couldn’t refresh this agent` : t`Couldn’t load this agent`}
      stale={query.data ? t`Showing what was last loaded.` : undefined}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : null;
  if (!query.data || (query.error && !isTransientReadError(query.error)))
    return (
      <Page title={t`Agent`} breadcrumbs={<AgentBreadcrumbs />}>
        {failure ?? (
          <Loading>
            <Trans>Loading agent…</Trans>
          </Loading>
        )}
      </Page>
    );
  return <AgentView key={query.data.id} agent={query.data} failure={failure} />;
}

function AgentView({ agent, failure }: { agent: AgentDetail; failure: ReactNode }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const navigate = useNavigate();
  const search: AgentSearch = useSearch({ from: '/agents/$id' });
  const refresh = useRefreshAgents();
  const [archiving, setArchiving] = useState(false);
  const turn = useMutation({
    mutationFn: (state: Exclude<AgentState, 'draft'>) => api.setAgentState(agent.id, state),
    onSettled: refresh,
  });
  // One chat for as long as the page is open: closing its panel does not start another.
  const chatId = useRef<{ id: string }>(undefined);
  const chat = useEditChat(async () => {
    chatId.current ??= await api.chatAboutAgent(agent.id);
    return chatId.current;
  });
  const can = (action: AgentDetail['actions'][number]) => agent.actions.includes(action);
  const canChat = session.agentAvailable && canMutate(session) && can('save_version');
  const chatLabel = t`Change with chat`;

  const go = (next: AgentSearch, replace = false) =>
    void navigate({
      to: '/agents/$id',
      params: { id: agent.id },
      search: next,
      replace,
      resetScroll: false,
    });
  const tab =
    search.tab ?? (search.conversation && !search.assignment ? 'conversations' : 'assignments');
  const labels = {
    assignments: t`Assignments`,
    conversations: t`Conversations`,
    setup: t`Setup`,
  };
  const { assignment, conversation, ...list } = search;
  const blocked = agent.triggers.filter(({ state }) => state === 'blocked');
  const fix = canChat ? (
    <Button touch variant="primary" disabled={chat.pending} onClick={chat.open}>
      {chat.pending ? t`Opening chat…` : chatLabel}
    </Button>
  ) : null;
  return (
    <SidePanelLayout panel={<EditChatPanel chat={chat} name={agent.name} label={chatLabel} />}>
      <Page
        title={<bdi>{agent.name}</bdi>}
        breadcrumbs={<AgentBreadcrumbs />}
        titleActions={
          <fieldset className="flex items-center justify-end gap-1">
            <legend className="sr-only">
              <Trans>Agent actions</Trans>
            </legend>
            {can('turn_on') ? (
              <Button
                touch
                variant={agent.state === 'draft' ? 'primary' : 'outline'}
                disabled={turn.isPending}
                onClick={() => turn.mutate('on')}
              >
                <Play size={15} aria-hidden />
                {agent.state === 'draft' ? t`Turn on` : t`Resume`}
              </Button>
            ) : null}
            {can('pause') ? (
              <Button touch disabled={turn.isPending} onClick={() => turn.mutate('paused')}>
                <Pause size={15} aria-hidden />
                <Trans>Pause</Trans>
              </Button>
            ) : null}
            {can('archive') ? (
              <Menu
                label={t`More actions`}
                align="end"
                trigger={
                  <Button size="icon" variant="ghost" aria-label={t`More actions`} touch>
                    <Ellipsis size={18} aria-hidden />
                  </Button>
                }
              >
                <MenuAction
                  destructive
                  disabled={turn.isPending}
                  onSelect={() => setArchiving(true)}
                >
                  <Trans>Archive</Trans>
                </MenuAction>
              </Menu>
            ) : null}
          </fieldset>
        }
        actions={<EditChatToggle chat={chat} canStart={canChat} label={chatLabel} />}
      >
        {/* Below the title and its buttons, so the text has the page's full width on a phone. */}
        <div className="-mt-4 flex flex-wrap items-start gap-x-3 gap-y-1 text-sm text-muted-foreground sm:flex-nowrap">
          <AgentStateBadge state={agent.state} />
          {agent.description ? (
            <p dir="auto" className="min-w-0 max-w-[720px] whitespace-pre-line wrap-anywhere">
              {agent.description}
            </p>
          ) : null}
        </div>
        <AgentLine
          id={agent.id}
          read={['get_agent', 'list_assignments', 'list_agent_updates']}
          write={['save_agent_version', 'set_agent_state']}
        />
        {failure}
        {archiving ? (
          <ArchiveDialog
            name={agent.name}
            onClose={() => setArchiving(false)}
            onConfirm={() => turn.mutate('archived')}
          />
        ) : null}
        {turn.error ? (
          <Notice error>
            {turn.variables === 'on' ? (
              <Trans>Couldn’t turn it on. Check that its mailbox and numbers are still here.</Trans>
            ) : (
              <OperationFailure error={turn.error} />
            )}
          </Notice>
        ) : null}
        {chat.error ? (
          <Notice error>
            <OperationFailure error={chat.error} />
          </Notice>
        ) : null}
        {agent.state !== 'paused' ? null : agent.pausedReason === 'failures' ? (
          <Strip
            title={t`It failed several times in a row, so it paused itself`}
            text={t`It does nothing until you resume. What arrives meanwhile waits.`}
          >
            {fix}
          </Strip>
        ) : (
          <Strip
            title={t`Paused`}
            text={t`It does nothing until you resume. What arrives meanwhile waits.`}
          />
        )}
        {blocked.length ? (
          <Strip
            title={t`One of the ways it starts is blocked`}
            text={blockedTriggerText(blocked[0]?.blocked?.code, i18n)}
          >
            {fix}
          </Strip>
        ) : null}
        <Tabs
          label={t`Show`}
          value={tab}
          onChange={(value) => go({ tab: AGENT_TABS.find((entry) => entry === value) ?? tab })}
          items={AGENT_TABS.map((value) => ({
            value,
            label: labels[value],
            ...(value === 'assignments' && { count: agent.live.work }),
          }))}
        />
        {tab === 'setup' ? (
          <AgentSetup
            agent={agent}
            section={search.section}
            onSection={(section) => go({ tab, ...(section && { section }) })}
          />
        ) : tab === 'conversations' && conversation ? (
          <OpenConversation
            key={conversation}
            agentId={agent.id}
            conversation={conversation}
            onBack={() => go(list)}
          />
        ) : tab === 'conversations' ? (
          <AgentConversations
            agentId={agent.id}
            channel={search.channel}
            onChannel={(channel) => go({ tab, ...(channel && { channel }) }, true)}
          />
        ) : assignment ? (
          <OpenAssignment key={assignment} agent={agent} id={assignment} onBack={() => go(list)} />
        ) : (
          <>
            <AgentMap agent={agent} onOpen={(section) => go({ tab: 'setup', section })} />
            {can('start_assignment') && agent.state === 'on' ? (
              <GiveTask agentId={agent.id} />
            ) : null}
            <AgentUpdates agent={agent.id} />
            <AgentAssignments
              agent={agent}
              show={search.show}
              onShow={(show) => go({ ...(show && { show }) }, true)}
            />
          </>
        )}
      </Page>
    </SidePanelLayout>
  );
}

function ArchiveDialog({
  name,
  onClose,
  onConfirm,
}: {
  name: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useLingui();
  return (
    <ConfirmDialog
      title={t`Archive ${name}?`}
      description={t`Its open work stops, and it can’t be turned on again. What it did stays.`}
      action={t`Archive`}
      onClose={onClose}
      onConfirm={onConfirm}
    />
  );
}

/** A message to the agent starts work with the message as its goal. */
function GiveTask({ agentId }: { agentId: string }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const refresh = useRefreshAgents();
  return (
    <SendBox
      label={t`Give it a task`}
      action={t`Start`}
      send={(input) => api.messageAgent(agentId, input)}
      onSent={({ assignment }) => {
        void refresh();
        void navigate({
          to: '/agents/$id',
          params: { id: agentId },
          search: { assignment: assignment.id },
          resetScroll: false,
        });
      }}
    />
  );
}
