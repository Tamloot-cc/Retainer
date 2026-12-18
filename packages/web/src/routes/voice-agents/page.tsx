import type { CustomerConversationItem, CustomerWebLink, VoiceAgentItem } from '@retainer/sdk';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Pause, Play } from 'lucide-react';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import {
  Badge,
  Button,
  CopyButton,
  Dialog,
  EntryTime,
  Loading,
  Muted,
  Notice,
  Page,
  Stack,
} from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { ChatThread } from '../agent/chat.js';
import { DraftCard } from '../agent/draft-card.js';
import { automationCopy } from '../automations/copy.js';
import { AutomationManagement } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { BuildProblems } from '../builds/preview.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { ConversationTrace } from './conversation-trace.js';
import { CustomerPreview, missingVoiceOwners, VoiceDefinition, voiceAgentsKey } from './preview.js';

function Status({ agent }: { agent: VoiceAgentItem }) {
  if (agent.pause_reason === 'archived') return <Badge>Archived</Badge>;
  if (agent.pause_reason) return <Badge tone="pending">Paused</Badge>;
  return agent.active_version_id ? <Badge tone="success">Active</Badge> : <Badge>Draft</Badge>;
}

const reasonText: Readonly<Record<string, string>> = {
  admin:
    'New inbound and outbound calls and messages are paused. Follow-up from accepted calls can continue.',
  account_owner_unavailable:
    'The account owner needs to reconnect before publishing a new version.',
  tool_changed: 'An extension tool changed. Review the proposal and publish a new version.',
  schema_changed: 'The workspace schema changed. Review the proposal and publish a new version.',
};

export function VoiceAgentPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { proposal: selected } = useSearch({ from: '/voice-agents/$id' });
  const { session, accounts } = useWorkspace();
  const client = useQueryClient();
  const agentKey = voiceAgentsKey(session.workspace.id);
  const query = useQuery({
    queryKey: [...agentKey, id],
    queryFn: (context) => readWithStaleData(context, () => api.voiceAgent(id, context.signal)),
  });
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: agentKey }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
    ]);
  const [confirmPause, setConfirmPause] = useState(false);
  const publish = useMutation({
    mutationFn: ({
      proposal,
      allowAccess,
      impact,
    }: {
      proposal: string;
      allowAccess?: string | undefined;
      impact?: string | undefined;
    }) => api.publishVoiceAgent(id, proposal, allowAccess, impact),
    onSuccess: () =>
      Promise.all([
        refresh(),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'build'] }),
      ]),
  });
  const access = useMutation({
    mutationFn: ({
      proposal,
      action,
      digest,
    }: {
      proposal: string;
      action: 'allow' | 'decline' | 'request';
      digest?: string | undefined;
    }) => api.decideVoiceAccess(id, proposal, action, digest),
    onSettled: refresh,
  });
  const navigate = useNavigate();
  const restore = useMutation({
    mutationFn: ({ version, base }: { version: string; base: string }) =>
      api.restoreVoiceVersion(id, version, base),
    onSuccess: async ({ proposalId }) => {
      await refresh();
      await navigate({ to: '/voice-agents/$id', params: { id }, search: { proposal: proposalId } });
    },
  });
  const pause = useMutation({
    mutationFn: (paused: boolean) => api.pauseVoiceAgent(id, paused),
    onSuccess: () => {
      setConfirmPause(false);
      return refresh();
    },
  });
  const initialChat = useLocation({ select: (location) => location.state.automationChatId });
  const [chatId, setChatId] = useState(initialChat);
  const edit = useMutation({
    mutationFn: () => api.voiceAutomationChat(id),
    onSuccess: (chat) => setChatId(chat.id),
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const failure = query.error ? (
    <QueryError
      error={query.error}
      title={data ? 'Couldn’t refresh these voice settings' : 'Couldn’t load these voice settings'}
      stale={data ? 'Showing the last loaded voice settings.' : undefined}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : null;
  if (!data)
    return (
      <Page title="Voice settings" breadcrumbs={<AutomationBreadcrumbs current="Voice settings" />}>
        {failure ?? <Loading>Loading voice settings…</Loading>}
      </Page>
    );
  const { agent, proposals, versions, phoneNumbers, whatsappNumbers, webLinks } = data;
  const active = versions.find((version) => version.id === agent.active_version_id);
  const admin = !failure && canMutate(session, 'admin');
  const current = proposals.filter(
    (p) => p.base_version_id === undefined || p.base_version_id === agent.active_version_id,
  );
  const shown = selected ? current.filter((proposal) => proposal.id === selected) : current;
  const previous = selected ? [] : proposals.filter((p) => !current.includes(p));
  return (
    <div className="flex min-w-0">
      <div className="flex-1 min-w-0">
        <Page
          title={agent.name}
          breadcrumbs={<AutomationBreadcrumbs current={agent.name} />}
          actions={
            !failure &&
            agent.pause_reason !== 'archived' &&
            session.agentAvailable &&
            canMutate(session) ? (
              <EditWithAgent pending={edit.isPending} onEdit={() => edit.mutate()} />
            ) : null
          }
        >
          <Stack>
            <div className="flex items-center justify-between gap-2">
              <Status agent={agent} />
              {!accounts &&
                admin &&
                active &&
                (!agent.pause_reason || agent.pause_reason === 'admin') && (
                  <Button
                    touch
                    variant={agent.pause_reason ? 'primary' : 'outline'}
                    disabled={pause.isPending || publish.isPending}
                    onClick={() =>
                      agent.pause_reason ? pause.mutate(false) : setConfirmPause(true)
                    }
                  >
                    {agent.pause_reason ? (
                      <Play size={15} aria-hidden />
                    ) : (
                      <Pause size={15} aria-hidden />
                    )}
                    {agent.pause_reason
                      ? automationCopy().resumeAnswering
                      : automationCopy().pauseAnswering}
                  </Button>
                )}
            </div>
            {failure}
            <Dialog
              open={confirmPause}
              closeDisabled={pause.isPending}
              onOpenChange={setConfirmPause}
              title={`${automationCopy().pauseAnswering}?`}
              description="New calls and messages using this voice are paused, including outbound calls. Follow-up from accepted calls continues. Calls already admitted can connect and conversations in progress can finish."
            >
              {pause.error && <Notice error>{pause.error.message}</Notice>}
              <div className="flex flex-wrap justify-end gap-2">
                <Button touch onClick={() => setConfirmPause(false)} disabled={pause.isPending}>
                  Cancel
                </Button>
                <Button
                  touch
                  variant="primary"
                  onClick={() => pause.mutate(true)}
                  disabled={pause.isPending}
                >
                  {pause.isPending ? 'Pausing…' : automationCopy().pauseAnswering}
                </Button>
              </div>
            </Dialog>
            {!failure && <AutomationManagement key={id} target={{ kind: 'voice_agent', id }} />}
            {agent.pause_reason && agent.pause_reason !== 'archived' && (
              <Muted>
                {reasonText[agent.pause_reason] ?? 'Review the voice settings before resuming.'}
              </Muted>
            )}
            {edit.error && <Notice error>{edit.error.message}</Notice>}
            {current.length > 0 && active && (
              <div className="space-y-3">
                <Muted>
                  Publishing changes how this voice answers its attached lines and places future
                  calls.
                </Muted>
                {(phoneNumbers.length > 0 || webLinks.length > 0) && (
                  <Muted>
                    {phoneNumbers.map((number) => (
                      <bdi key={number} dir="ltr" className="me-2">
                        {number}
                      </bdi>
                    ))}
                    <bdi>{webLinks.length}</bdi> web {webLinks.length === 1 ? 'link' : 'links'}
                  </Muted>
                )}
                <VoiceUsage id={id} />
              </div>
            )}
            {selected && !shown.length && !publish.isSuccess && (
              <Notice>This proposal is already decided or needs a fresh review.</Notice>
            )}
            {shown.map((proposal) => {
              const review = proposal.review;
              const { otherOwners, ownAccess } = missingVoiceOwners(review, session.actor);
              const canDecide = !failure && canMutate(session) && !proposal.check.problems.length;
              const canPublish =
                canDecide &&
                (review?.canPublish ?? admin) &&
                !review?.declinedOwners.length &&
                !review?.canDecideAccess;
              const digest = review?.accessDigest ?? undefined;
              const pending = publish.isPending || access.isPending;
              const error =
                (publish.variables?.proposal === proposal.id && publish.error) ||
                (access.variables?.proposal === proposal.id && access.error);
              return (
                <DraftCard
                  key={proposal.id}
                  notice={error && <Notice error>{error.message}</Notice>}
                  actions={
                    proposal.automationRequestId ? (
                      <Link
                        className="underline"
                        to="/automations/decide/$requestId"
                        params={{ requestId: proposal.automationRequestId }}
                      >
                        Decision
                      </Link>
                    ) : (
                      <>
                        {canDecide && review?.canDecideAccess && digest && (
                          <>
                            <Button
                              touch
                              disabled={pending}
                              onClick={() =>
                                access.mutate({ proposal: proposal.id, action: 'decline', digest })
                              }
                            >
                              Decline
                            </Button>
                            <Button
                              touch
                              variant="primary"
                              disabled={pending}
                              onClick={() =>
                                access.mutate({ proposal: proposal.id, action: 'allow', digest })
                              }
                            >
                              Allow access
                            </Button>
                          </>
                        )}
                        {canPublish && otherOwners.length > 0 && !review?.requested && (
                          <Button
                            touch
                            variant="primary"
                            disabled={pending}
                            onClick={() =>
                              access.mutate({
                                proposal: proposal.id,
                                action: 'request',
                                digest: ownAccess ? digest : undefined,
                              })
                            }
                          >
                            Request access
                          </Button>
                        )}
                        {canPublish && otherOwners.length === 0 && (
                          <Button
                            touch
                            variant="primary"
                            disabled={pending}
                            onClick={() =>
                              publish.mutate({
                                proposal: proposal.id,
                                allowAccess: ownAccess ? digest : undefined,
                                impact: review?.impactDigest ?? undefined,
                              })
                            }
                          >
                            {pending
                              ? 'Publishing…'
                              : ownAccess
                                ? 'Allow access and publish'
                                : active
                                  ? 'Publish changes'
                                  : 'Publish'}
                          </Button>
                        )}
                      </>
                    )
                  }
                >
                  <h2 className="font-semibold wrap-anywhere">
                    {active ? 'Review changes' : 'Review voice'} ·{' '}
                    <bdi>{proposal.definition.name}</bdi>
                  </h2>
                  {review?.blocker && <Notice error>{review.blocker}</Notice>}
                  {!!review?.declinedOwners.length && (
                    <Notice>{review.declinedOwners.join(', ')} declined access.</Notice>
                  )}
                  {otherOwners.length > 0 && (
                    <Muted>
                      {review?.requested ? 'Waiting for access from' : 'Needs access from'}{' '}
                      {otherOwners.map(({ name }) => name).join(', ')}.
                    </Muted>
                  )}
                  <VoiceDefinition
                    definition={proposal.definition}
                    disclosure={proposal.check.disclosure}
                    warnings={proposal.check.warnings}
                  />
                  <BuildProblems problems={proposal.check.problems} />
                  {canDecide && (
                    <CustomerPreview
                      id={id}
                      proposalId={proposal.id}
                      definition={proposal.definition}
                    />
                  )}
                </DraftCard>
              );
            })}
            {previous.length > 0 && (
              <details className="text-sm space-y-3">
                <summary className="cursor-pointer pointer-coarse:min-h-11">
                  Outdated proposals ({previous.length})
                </summary>
                <Muted small>
                  These were based on a previous version. Edit the current version to publish
                  changes.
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
            {active && versions.length > 1 && (
              <details className="space-y-3 text-sm">
                <summary className="cursor-pointer pointer-coarse:min-h-11">
                  Version history
                </summary>
                {restore.error && <Notice error>{restore.error.message}</Notice>}
                {versions
                  .filter((version) => version.id !== active.id)
                  .map((version) => (
                    <div
                      key={version.id}
                      className="flex flex-wrap items-center justify-between gap-2"
                    >
                      <bdi>{version.definition.name}</bdi>
                      {version.created_at && (
                        <time dateTime={version.created_at}>
                          {new Date(version.created_at).toLocaleString()}
                        </time>
                      )}
                      {canMutate(session) && agent.pause_reason !== 'archived' && (
                        <Button
                          touch
                          disabled={restore.isPending}
                          onClick={() => restore.mutate({ version: version.id, base: active.id })}
                        >
                          Restore version
                        </Button>
                      )}
                    </div>
                  ))}
              </details>
            )}
            {active && (
              <div className="grid gap-4 border-y border-border py-4 sm:grid-cols-2">
                <section id="phone-numbers" className="min-w-0 space-y-3">
                  <h2 className="font-semibold">Phone numbers</h2>
                  {phoneNumbers.length ? (
                    <ul className="space-y-1">
                      {phoneNumbers.map((number) => (
                        <li key={number} className="flex flex-wrap items-center gap-2">
                          <a className="text-sm underline" href={`tel:${number}`}>
                            <bdi>{number}</bdi>
                          </a>
                          {whatsappNumbers.includes(number) && <Badge>WhatsApp</Badge>}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      An operator can assign a phone number to this automation.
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
            {active && current.length === 0 && <VoiceUsage id={id} />}
            {active && <Conversations id={id} />}
          </Stack>
        </Page>
      </div>
      {chatId && (
        <aside
          aria-label={`${agent.name} chat`}
          className="fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:sticky md:top-0 md:h-screen md:w-[420px] md:shrink-0"
        >
          <div className="flex justify-end p-2">
            <Button touch onClick={() => setChatId(undefined)}>
              Close chat
            </Button>
          </div>
          {active?.note && <p className="p-3 text-sm text-muted-foreground">{active.note}</p>}
          <div className="min-h-0 flex-1 overflow-hidden [--page-height:calc(100dvh-90px)]">
            <ChatThread id={chatId} panelTitle={agent.name} />
          </div>
        </aside>
      )}
    </div>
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

function VoiceUsage({ id }: { id: string }) {
  const { session } = useWorkspace();
  const query = useInfiniteQuery({
    queryKey: [session.workspace.id, 'automations', 'voice', id, session.actor, session.scopes],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.voiceUsedBy(id, {
          cursor: context.pageParam,
          signal: context.signal,
        }),
      ),
    ...byCursor,
    enabled: !!session.jobsAvailable,
  });
  const items =
    !query.error || isTransientReadError(query.error)
      ? (query.data?.pages.flatMap((page) => page.items) ?? [])
      : [];
  const followUps = items.flatMap(({ followUps }) => followUps ?? []);
  const uses = items.filter(({ followUps }) => !followUps?.length);
  const copy = automationCopy();
  if (!session.jobsAvailable) return null;
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">Used by</h2>
      {query.error && !query.isFetchNextPageError && (
        <QueryError
          error={query.error}
          title="Couldn’t load automations using this voice"
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      )}
      {query.isPending && <Loading>Loading automations…</Loading>}
      {followUps.length > 0 && (
        <section className="space-y-2">
          <h3 className="font-semibold">{copy.afterCall}</h3>
          <ul className="divide-y divide-border">
            {followUps.map((followUp) => (
              <li key={followUp.planId} className="min-w-0 space-y-1 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-x-3">
                  <AutomationLink
                    target={{ kind: 'plan', id: followUp.planId }}
                    className="inline-flex min-h-11 items-center wrap-anywhere underline"
                  >
                    <bdi>{followUp.name ?? copy.untitled}</bdi>
                  </AutomationLink>
                  <Badge>{copy.followUpState[followUp.state]}</Badge>
                  {followUp.line && <bdi dir="ltr">{followUp.line}</bdi>}
                </div>
                {followUp.goal && (
                  <p dir="auto" className="wrap-anywhere">
                    {followUp.goal}
                  </p>
                )}
                {followUp.member && (
                  <p>
                    {copy.actingFor} <bdi>{followUp.member}</bdi>
                  </p>
                )}
                {followUp.accounts.length > 0 && (
                  <p>
                    {copy.usingAccounts} · <bdi>{followUp.accounts.join(' · ')}</bdi>
                  </p>
                )}
                {followUp.lastJobOutcome && (
                  <p>
                    {copy.lastJobOutcome} · <bdi>{followUp.lastJobOutcome}</bdi>
                  </p>
                )}
                {followUp.attention.length > 0 && (
                  <p>{followUp.attention.map((reason) => copy.reasons[reason]).join(' · ')}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {query.isSuccess && items.length === 0 && (
        <Muted>No visible automations use this voice.</Muted>
      )}
      {uses.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {uses.map(({ ref, name }) => (
            <li key={ref.id}>
              <AutomationLink
                target={ref}
                className="flex min-h-11 items-center px-3 text-sm underline hover:bg-hover"
              >
                <bdi>{name ?? 'Untitled automation'}</bdi>
              </AutomationLink>
            </li>
          ))}
        </ul>
      )}
      <ReadMore query={query} label="More automations" failure="Couldn’t load more automations" />
    </section>
  );
}
