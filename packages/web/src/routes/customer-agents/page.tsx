import type { CustomerAgentItem, CustomerConversationItem, CustomerWebLink } from '@retainer/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { AudioLines, MessageSquarePlus, Pause, Play, Sparkles } from 'lucide-react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import {
  ActionGroup,
  Badge,
  Button,
  CopyButton,
  Empty,
  EntryTime,
  ItemCard,
  ItemCards,
  Loading,
  Muted,
  Notice,
  Page,
  Stack,
} from '../../ui/index.js';
import { BuildProblems } from '../builds/preview.js';
import { useRoutineChat } from '../routines/agent-chat.js';
import { QueryError } from '../state.js';
import { CustomerDisclosurePanel, CustomerPreview } from './preview.js';

const key = (workspace: string) => [workspace, 'customer-agents'];
const eyebrow = { eyebrow: 'Customer agents', eyebrowLink: { to: '/customer-agents' } } as const;

function Status({ agent }: { agent: CustomerAgentItem }) {
  if (agent.pause_reason) return <Badge tone="pending">Paused</Badge>;
  return agent.active_version_id ? (
    <Badge tone="success">Published</Badge>
  ) : (
    <Badge tone="pending">Proposal</Badge>
  );
}

export function CustomerAgentsPage() {
  const { session } = useWorkspace();
  const agents = useQuery({
    queryKey: key(session.workspace.id),
    queryFn: (context) => readWithStaleData(context, () => api.customerAgents(context.signal)),
  });
  const data = !agents.error || isTransientReadError(agents.error) ? agents.data : undefined;
  return (
    <Page
      title="Customer agents"
      description="Build, try and publish an agent that answers your customers."
      actions={
        session.agentAvailable &&
        canMutate(session) && (
          <Button asChild>
            <Link to="/chat" search={{ new: 'customer_agent' }}>
              <MessageSquarePlus size={14} /> New customer agent
            </Link>
          </Button>
        )
      }
    >
      <Stack>
        {agents.error ? (
          <QueryError
            error={agents.error}
            title={data ? 'Couldn’t refresh customer agents' : 'Couldn’t load customer agents'}
            stale={data ? 'Showing the last loaded agent statuses.' : undefined}
            retry={() => void agents.refetch()}
            retrying={agents.isFetching}
          />
        ) : null}
        {agents.isPending ? (
          <Loading>Loading customer agents…</Loading>
        ) : data ? (
          <>
            {(!data.availability.voice || !data.availability.text) && (
              <Muted>
                {!data.availability.voice &&
                  'Test calls need a configured voice runtime and model. '}
                {!data.availability.text && 'Typed previews need a configured agent runtime.'}
              </Muted>
            )}
            {data.agents.length ? (
              <ItemCards label="Customer agents">
                {data.agents.map((agent) => (
                  <ItemCard
                    key={agent.id}
                    icon={<AudioLines size={18} />}
                    title={agent.name}
                    status={<Status agent={agent} />}
                    link={{ to: '/customer-agents/$id', params: { id: agent.id } }}
                  />
                ))}
              </ItemCards>
            ) : !agents.error ? (
              <Empty
                title="No customer agents yet"
                description="Describe what the agent should do in chat."
              />
            ) : null}
          </>
        ) : null}
      </Stack>
    </Page>
  );
}

const reasonText: Readonly<Record<string, string>> = {
  admin: 'A workspace admin paused this agent.',
  account_owner_unavailable:
    'The account owner needs to reconnect before an admin publishes a new version.',
  tool_changed: 'An extension tool changed. Review the proposal and publish a new version.',
  schema_changed: 'The workspace schema changed. Review the proposal and publish a new version.',
};

export function CustomerAgentPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { session } = useWorkspace();
  const client = useQueryClient();
  const agentKey = key(session.workspace.id);
  const query = useQuery({
    queryKey: [...agentKey, id],
    queryFn: (context) => readWithStaleData(context, () => api.customerAgent(id, context.signal)),
  });
  const refresh = () => client.invalidateQueries({ queryKey: agentKey });
  const publish = useMutation({
    mutationFn: (proposal: string) => api.publishCustomerAgent(id, proposal),
    onSuccess: refresh,
  });
  const pause = useMutation({
    mutationFn: (paused: boolean) => api.pauseCustomerAgent(id, paused),
    onSuccess: refresh,
  });
  const edit = useRoutineChat();
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const failure = query.error ? (
    <QueryError
      error={query.error}
      title={data ? 'Couldn’t refresh this customer agent' : 'Couldn’t load this customer agent'}
      stale={data ? 'Showing the last loaded agent details.' : undefined}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : null;
  if (!data)
    return (
      <Page title="Customer agent" {...eyebrow}>
        {failure ?? <Loading>Loading customer agent…</Loading>}
      </Page>
    );
  const { agent, proposals, versions, phoneNumbers, whatsappNumbers, webLinks } = data;
  const active = versions.find((version) => version.id === agent.active_version_id);
  const admin = !failure && canMutate(session, 'admin');
  return (
    <Page
      title={agent.name}
      {...eyebrow}
      actions={
        !failure && session.agentAvailable && canMutate(session) ? (
          <Button
            touch
            disabled={edit.isPending}
            onClick={() =>
              edit.mutate(
                `I want to edit customer agent ${id}. Read it with get_customer_agent, then ask me what to change.`,
              )
            }
          >
            <Sparkles size={15} aria-hidden /> Edit with agent
          </Button>
        ) : null
      }
    >
      <Stack>
        <div>
          <Status agent={agent} />
        </div>
        {failure}
        {agent.pause_reason && <Notice>{reasonText[agent.pause_reason]}</Notice>}
        {(publish.error || pause.error || edit.error) && (
          <Notice error>{(publish.error ?? pause.error ?? edit.error)?.message}</Notice>
        )}
        {admin && active && (!agent.pause_reason || agent.pause_reason === 'admin') && (
          <ActionGroup>
            <Button
              variant="outline"
              disabled={pause.isPending}
              onClick={() => pause.mutate(!agent.pause_reason)}
            >
              {agent.pause_reason ? (
                <Play size={15} aria-hidden />
              ) : (
                <Pause size={15} aria-hidden />
              )}
              {agent.pause_reason ? 'Resume agent' : 'Pause agent'}
            </Button>
          </ActionGroup>
        )}
        {active && (
          <section className="space-y-2 rounded-lg border border-border p-4">
            <h2 className="font-semibold">Published version</h2>
            <p className="whitespace-pre-wrap text-sm">{active.definition.instructions}</p>
          </section>
        )}
        {active && (
          <section className="space-y-2 rounded-lg border border-border p-4">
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
        )}
        {active && (
          <WebLinks
            id={id}
            links={webLinks}
            admin={admin}
            available={data.webLinksAvailable}
            onChange={refresh}
          />
        )}
        <Conversations id={id} />
        {proposals.map((proposal) => (
          <section key={proposal.id} className="space-y-3 rounded-lg border border-border p-4">
            <h2 className="font-semibold">Proposal · {proposal.definition.name}</h2>
            <p className="whitespace-pre-wrap text-sm">{proposal.definition.instructions}</p>
            <CustomerDisclosurePanel disclosure={proposal.check.disclosure} />
            <BuildProblems problems={proposal.check.problems} />
            <BuildProblems warning problems={proposal.check.warnings} />
            {!proposal.check.problems.length && canMutate(session) && (
              <CustomerPreview id={id} proposalId={proposal.id} definition={proposal.definition} />
            )}
            {admin && (
              <ActionGroup>
                <Button
                  variant="primary"
                  disabled={publish.isPending || proposal.check.problems.length > 0}
                  onClick={() => publish.mutate(proposal.id)}
                >
                  Publish proposal
                </Button>
              </ActionGroup>
            )}
          </section>
        ))}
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
    <section className="space-y-2 rounded-lg border border-border p-4">
      <h2 className="font-semibold">Web links</h2>
      <p className="text-sm text-muted-foreground">
        Anyone with a link can open a page and talk to this agent in their browser.
      </p>
      {links.length > 0 && (
        <ul className="space-y-2">
          {links.map((link) => (
            <li key={link.id} className="flex flex-wrap items-center gap-2 text-sm">
              <a className="underline [overflow-wrap:anywhere]" href={callUrl(link.slug)}>
                {callUrl(link.slug)}
              </a>
              <CopyButton value={callUrl(link.slug)} label="Copy link" />
              {admin && (
                <Button
                  size="small"
                  variant="outline"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(link.id)}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!available ? (
        <Muted small>Web links need a voice runtime and Cloudflare Turnstile keys.</Muted>
      ) : (
        admin && (
          <Button
            size="small"
            variant="outline"
            disabled={add.isPending}
            onClick={() => add.mutate()}
          >
            Add web link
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
  const query = useQuery({
    queryKey: [...key(session.workspace.id), id, 'conversations'],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.customerConversations({ agentId: id, limit: 20 }, context.signal),
      ),
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  return (
    <section className="space-y-2 rounded-lg border border-border p-4">
      <h2 className="font-semibold">Conversations</h2>
      {query.error ? (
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
      ) : data?.conversations.length ? (
        <ul className="divide-y divide-border text-sm">
          {data.conversations.map((conversation) => (
            <ConversationRow key={conversation.id} conversation={conversation} />
          ))}
        </ul>
      ) : query.isSuccess ? (
        <Muted small>No calls or messages yet.</Muted>
      ) : null}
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
      <span>{conversation.caller_number ?? 'Unknown caller'}</span>
      {conversation.outcome && <Badge>{conversation.outcome.replaceAll('_', ' ')}</Badge>}
      {conversation.channel === 'text' && <Muted small>{sent} sent</Muted>}
      {uncertain > 0 && (
        <Badge tone="pending">{uncertain} uncertain: an action or reply may have happened</Badge>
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
      {conversation.event_id && (
        <Link className="underline" to="/e/$id" params={{ id: conversation.event_id }}>
          Open conversation
        </Link>
      )}
    </li>
  );
}
