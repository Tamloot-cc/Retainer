import type { CustomerConversationItem, CustomerWebLink, VoiceAgentItem } from '@retainer/sdk';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { Pause, Play } from 'lucide-react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import {
  Badge,
  Button,
  CopyButton,
  Empty,
  EntryTime,
  Loading,
  Muted,
  Notice,
  Page,
  Stack,
} from '../../ui/index.js';
import { AutomationRow, EditWithAgent, NewAutomation } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { canStart } from '../agent/chats-search.js';
import { DraftCard } from '../agent/draft-card.js';
import { BuildProblems } from '../builds/preview.js';
import { useRoutineChat } from '../routines/agent-chat.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { ConversationTrace } from './conversation-trace.js';
import { CustomerPreview, VoiceDefinition, voiceAgentsKey } from './preview.js';

function Status({ agent }: { agent: VoiceAgentItem }) {
  if (agent.pause_reason) return <Badge tone="pending">Paused</Badge>;
  return agent.active_version_id ? <Badge tone="success">Published</Badge> : <Badge>Draft</Badge>;
}

export function VoiceAgentsPage() {
  const { session } = useWorkspace();
  const inChat = canStart('voice_agent', session);
  const agents = useQuery({
    queryKey: voiceAgentsKey(session.workspace.id),
    queryFn: (context) => readWithStaleData(context, () => api.voiceAgents(context.signal)),
  });
  const data = !agents.error || isTransientReadError(agents.error) ? agents.data : undefined;
  return (
    <Page title="Voice agents" actions={inChat && <NewAutomation kind="voice_agent" />}>
      <Stack>
        {agents.error ? (
          <QueryError
            error={agents.error}
            title={data ? 'Couldn’t refresh voice agents' : 'Couldn’t load voice agents'}
            stale={data ? 'Showing the last loaded agent statuses.' : undefined}
            retry={() => void agents.refetch()}
            retrying={agents.isFetching}
          />
        ) : null}
        {agents.isPending ? (
          <Loading>Loading voice agents…</Loading>
        ) : data?.agents.length ? (
          <ul
            aria-label="Voice agents"
            className="divide-y divide-border rounded-xl border border-border"
          >
            {data.agents.map((agent) => (
              <li key={agent.id}>
                <AutomationRow
                  name={agent.name}
                  target={{ to: '/voice-agents/$id', params: { id: agent.id } }}
                >
                  <Status agent={agent} />
                </AutomationRow>
              </li>
            ))}
          </ul>
        ) : agents.isSuccess ? (
          <Empty
            title="No voice agents yet"
            description={
              inChat
                ? 'Start in chat. Describe how the agent should help your customers.'
                : undefined
            }
          />
        ) : null}
      </Stack>
    </Page>
  );
}

const reasonText: Readonly<Record<string, string>> = {
  admin: 'New calls and messages are paused.',
  account_owner_unavailable:
    'The account owner needs to reconnect before an admin publishes a new version.',
  tool_changed: 'An extension tool changed. Review the proposal and publish a new version.',
  schema_changed: 'The workspace schema changed. Review the proposal and publish a new version.',
};

export function VoiceAgentPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { session } = useWorkspace();
  const client = useQueryClient();
  const agentKey = voiceAgentsKey(session.workspace.id);
  const query = useQuery({
    queryKey: [...agentKey, id],
    queryFn: (context) => readWithStaleData(context, () => api.voiceAgent(id, context.signal)),
  });
  const refresh = () => client.invalidateQueries({ queryKey: agentKey });
  const publish = useMutation({
    mutationFn: (proposal: string) => api.publishVoiceAgent(id, proposal),
    onSuccess: refresh,
  });
  const pause = useMutation({
    mutationFn: (paused: boolean) => api.pauseVoiceAgent(id, paused),
    onSuccess: refresh,
  });
  const edit = useRoutineChat();
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const failure = query.error ? (
    <QueryError
      error={query.error}
      title={data ? 'Couldn’t refresh this voice agent' : 'Couldn’t load this voice agent'}
      stale={data ? 'Showing the last loaded agent details.' : undefined}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : null;
  if (!data)
    return (
      <Page
        title="Voice agent"
        breadcrumbs={<AutomationBreadcrumbs kind="voice_agent" current="Voice agent" />}
      >
        {failure ?? <Loading>Loading voice agent…</Loading>}
      </Page>
    );
  const { agent, proposals, versions, phoneNumbers, whatsappNumbers, webLinks } = data;
  const active = versions.find((version) => version.id === agent.active_version_id);
  const admin = !failure && canMutate(session, 'admin');
  const current = proposals.filter(
    (p) => p.base_version_id === undefined || p.base_version_id === agent.active_version_id,
  );
  const previous = proposals.filter((p) => !current.includes(p));
  return (
    <Page
      title={agent.name}
      breadcrumbs={<AutomationBreadcrumbs kind="voice_agent" current={agent.name} />}
      actions={
        !failure && session.agentAvailable && canMutate(session) ? (
          <EditWithAgent
            pending={edit.isPending}
            onEdit={() =>
              edit.mutate(
                `I want to edit voice agent ${id}. Read it with get_voice_agent, then ask me what to change.`,
              )
            }
          />
        ) : null
      }
    >
      <Stack>
        <div className="flex items-center justify-between gap-2">
          <Status agent={agent} />
          {admin && active && (!agent.pause_reason || agent.pause_reason === 'admin') && (
            <Button
              touch
              variant={agent.pause_reason ? 'primary' : 'outline'}
              disabled={pause.isPending || publish.isPending}
              onClick={() => pause.mutate(!agent.pause_reason)}
            >
              {agent.pause_reason ? (
                <Play size={15} aria-hidden />
              ) : (
                <Pause size={15} aria-hidden />
              )}
              {agent.pause_reason ? 'Resume' : 'Pause'}
            </Button>
          )}
        </div>
        {failure}
        {agent.pause_reason && (
          <Muted>{reasonText[agent.pause_reason] ?? 'Review the agent before resuming.'}</Muted>
        )}
        {(pause.error || edit.error) && (
          <Notice error>{(pause.error ?? edit.error)?.message}</Notice>
        )}
        {current.map((proposal, index) => (
          <DraftCard
            key={proposal.id}
            notice={
              publish.error &&
              publish.variables === proposal.id && <Notice error>{publish.error.message}</Notice>
            }
            actions={
              admin &&
              !proposal.check.problems.length && (
                <Button
                  variant="primary"
                  disabled={publish.isPending || pause.isPending}
                  onClick={() => publish.mutate(proposal.id)}
                >
                  {publish.isPending && publish.variables === proposal.id
                    ? 'Publishing…'
                    : agent.pause_reason
                      ? 'Publish and resume'
                      : 'Publish proposal'}
                </Button>
              )
            }
          >
            <h2 className="font-semibold wrap-anywhere">
              {current.length > 1 && index === 0 ? 'Latest proposal' : 'Proposal'}
              {proposal.definition.name !== agent.name && (
                <>
                  {' '}
                  · <bdi>{proposal.definition.name}</bdi>
                </>
              )}
            </h2>
            <VoiceDefinition
              definition={proposal.definition}
              disclosure={proposal.check.disclosure}
              warnings={proposal.check.warnings}
            />
            <BuildProblems problems={proposal.check.problems} />
            {!proposal.check.problems.length && canMutate(session) && (
              <CustomerPreview id={id} proposalId={proposal.id} definition={proposal.definition} />
            )}
          </DraftCard>
        ))}
        {previous.length > 0 && (
          <details className="text-sm space-y-3">
            <summary className="cursor-pointer pointer-coarse:min-h-11">
              Outdated proposals ({previous.length})
            </summary>
            <Muted small>
              These were based on a previous version. Edit the current version to publish changes.
            </Muted>
            {previous.map((p) => (
              <DraftCard key={p.id}>
                <h3 dir="auto" className="font-semibold wrap-anywhere">
                  {p.definition.name}
                </h3>
                <VoiceDefinition definition={p.definition} disclosure={p.check.disclosure} />
              </DraftCard>
            ))}
          </details>
        )}
        {active && (
          <section className="space-y-3 border-t border-border pt-4">
            <h2 className="font-semibold">Published version</h2>
            <VoiceDefinition definition={active.definition} />
          </section>
        )}
        {active && (
          <div className="grid gap-4 border-y border-border py-4 sm:grid-cols-2">
            <section className="min-w-0 space-y-3">
              <h2 className="font-semibold">Phone numbers</h2>
              {phoneNumbers.length ? (
                <ul className="space-y-1">
                  {phoneNumbers.map((number) => (
                    <li key={number} className="flex flex-wrap items-center gap-2">
                      <a className="text-sm underline" href={`tel:${number}`}>
                        {number}
                      </a>
                      {whatsappNumbers.includes(number) && <Badge>WhatsApp</Badge>}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  An operator can assign a phone number to this agent.
                </p>
              )}
            </section>
            <WebLinks
              key={id}
              id={id}
              links={webLinks}
              admin={admin}
              available={data.webLinksAvailable}
              onChange={refresh}
            />
          </div>
        )}
        {active && <Conversations id={id} />}
      </Stack>
    </Page>
  );
}

const callUrl = (slug: string) => `${window.location.origin}/app/call/${slug}`;

function WebLinks({
  id,
  links,
  admin,
  available,
  onChange,
}: {
  id: string;
  links: CustomerWebLink[];
  admin: boolean;
  available: boolean;
  onChange: () => void;
}) {
  const add = useMutation({ mutationFn: () => api.addCustomerWebLink(id), onSuccess: onChange });
  const remove = useMutation({
    mutationFn: (lineId: string) => api.removeCustomerWebLink(id, lineId),
    onSuccess: onChange,
  });
  return (
    <section className="min-w-0 space-y-3">
      <h2 className="font-semibold">Web links</h2>
      <p className="text-sm text-muted-foreground">Anyone with the link can call this agent.</p>
      {links.length > 0 && (
        <ul className="space-y-2">
          {links.map((link) => (
            <li key={link.id} className="flex flex-wrap items-center gap-2 text-sm">
              <a className="underline [overflow-wrap:anywhere]" href={callUrl(link.slug)}>
                {callUrl(link.slug)}
              </a>
              <CopyButton
                className="pointer-coarse:size-11"
                value={callUrl(link.slug)}
                label="Copy link"
              />
              {admin && (
                <Button
                  touch
                  size="small"
                  variant="outline"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(link.id)}
                >
                  Remove link
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!available ? (
        <details className="text-sm">
          <summary className="cursor-pointer pointer-coarse:min-h-11">
            Web links unavailable
          </summary>
          <Muted small>Set up voice and Cloudflare Turnstile to add web links.</Muted>
        </details>
      ) : (
        admin && (
          <Button
            touch
            size="small"
            variant="outline"
            disabled={add.isPending}
            onClick={() => add.mutate()}
          >
            {add.isPending ? 'Adding…' : 'Add web link'}
          </Button>
        )
      )}
      {(add.error || remove.error) && <Notice error>{(add.error ?? remove.error)?.message}</Notice>}
    </section>
  );
}

const lineLabel = { number: 'Phone or WhatsApp', web: 'Web link' } as const;

function Conversations({ id }: { id: string }) {
  const { session } = useWorkspace();
  const query = useInfiniteQuery({
    ...byCursor,
    queryKey: [...voiceAgentsKey(session.workspace.id), id, 'conversations'],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.customerConversations(
          { agentId: id, limit: 20, cursor: context.pageParam },
          context.signal,
        ),
      ),
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const conversations = data?.pages.flatMap((page) => page.conversations) ?? [];
  return (
    <section className="min-w-0 space-y-3">
      <h2 className="font-semibold">Conversations</h2>
      {query.error && !query.isFetchNextPageError ? (
        <QueryError
          error={query.error}
          title={data ? 'Couldn’t refresh conversations' : 'Couldn’t load conversations'}
          stale={data ? 'Showing the last loaded conversations.' : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.isPending ? (
        <Loading>Loading conversations…</Loading>
      ) : conversations.length ? (
        <ul className="divide-y divide-border text-sm">
          {conversations.map((conversation) => (
            <ConversationRow key={conversation.id} conversation={conversation} />
          ))}
        </ul>
      ) : query.isSuccess ? (
        <Muted small>No calls or messages yet.</Muted>
      ) : null}
      <ReadMore
        query={query}
        label="Earlier conversations"
        failure="Couldn’t load earlier conversations"
      />
    </section>
  );
}

function ConversationRow({ conversation }: { conversation: CustomerConversationItem }) {
  const uncertain = conversation.messages?.uncertain ?? 0;
  const failed = conversation.messages?.failed ?? 0;
  const sent = conversation.messages?.sent ?? 0;
  const {
    done = 0,
    refused = 0,
    unknown = 0,
    pending = 0,
    pending_review: review = 0,
  } = conversation.actions ?? {};
  return (
    <li className="flex flex-wrap items-center gap-2 py-2">
      <EntryTime at={conversation.started_at ?? conversation.created_at} />
      <span>
        {conversation.channel !== 'voice'
          ? 'Messages'
          : conversation.direction === 'outbound'
            ? 'Call to'
            : 'Call'}
      </span>
      {conversation.line && <Muted small>{lineLabel[conversation.line]}</Muted>}
      <bdi>{conversation.caller_number ?? 'Unknown caller'}</bdi>
      {conversation.outcome && <Badge>{conversation.outcome.replaceAll('_', ' ')}</Badge>}
      {conversation.channel === 'text' && <Muted small>{sent} sent</Muted>}
      {uncertain > 0 && (
        <Badge tone="pending">
          {uncertain} uncertain {uncertain === 1 ? 'reply' : 'replies'}
        </Badge>
      )}
      {failed > 0 && <Badge tone="error">{failed} unanswered</Badge>}
      {done > 0 && (
        <Muted small>
          {done} {done === 1 ? 'action' : 'actions'} completed
        </Muted>
      )}
      {refused > 0 && (
        <Muted small>
          {refused} {refused === 1 ? 'action' : 'actions'} refused
        </Muted>
      )}
      {pending > 0 && (
        <Muted small>
          {pending} {pending === 1 ? 'action' : 'actions'} pending
        </Muted>
      )}
      {review > 0 && (
        <Badge tone="pending">
          {review} {review === 1 ? 'action' : 'actions'} awaiting review
        </Badge>
      )}
      {unknown > 0 && (
        <Badge tone="pending">
          {unknown} action {unknown === 1 ? 'outcome' : 'outcomes'} to check
        </Badge>
      )}
      {conversation.event_id ? (
        <Link className="underline" to="/e/$id" params={{ id: conversation.event_id }}>
          Open conversation
        </Link>
      ) : (
        // Its event would show this. Without one, the row is the only place to look.
        <ConversationTrace id={conversation.id} />
      )}
    </li>
  );
}
