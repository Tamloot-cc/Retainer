import type {
  CustomerConversationItem,
  CustomerWebLink,
  VoiceAgentDetail,
  VoiceAgentItem,
} from '@retainer/sdk';
import type { AutomationControlOption } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Ellipsis, Pause, Play } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import {
  Badge,
  Button,
  CopyButton,
  Loading,
  Menu,
  MenuAction,
  Muted,
  Notice,
  Page,
  Tabs,
} from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { ChatThread } from '../agent/chat.js';
import { automationCopy } from '../automations/copy.js';
import { changeLabel, useAutomationChanges } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { BuildProblems } from '../builds/preview.js';
import {
  buttonLinkClass,
  Decide,
  DoneStrip,
  linkClass,
  StatusLine,
  Strip,
} from '../jobs/decision.js';
import { Fact, Group } from '../jobs/how.js';
import { dayText, whenText } from '../jobs/plain.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { LoadedTrace } from './conversation-trace.js';
import {
  CustomerPreview,
  missingVoiceOwners,
  VoiceDefinition,
  VoiceSays,
  voiceAgentsKey,
} from './preview.js';
import { conversationText, recentText } from './words.js';

function Status({ agent }: { agent: VoiceAgentItem }) {
  if (agent.pause_reason === 'archived') return <Badge>Archived</Badge>;
  if (agent.pause_reason) return <Badge tone="pending">Not answering</Badge>;
  return agent.active_version_id ? <Badge tone="success">Answering</Badge> : <Badge>Draft</Badge>;
}

const reasonText: Readonly<Record<string, string>> = {
  admin:
    'New calls and messages wait until you resume. Work after calls it already took continues.',
  account_owner_unavailable: 'The owner of the account it uses must connect it again.',
  tool_changed: 'A tool it uses changed. Review the proposed change and turn it on.',
  schema_changed: 'The workspace’s records changed. Review the proposed change and turn it on.',
};

type Proposal = VoiceAgentDetail['proposals'][number];

/** A phone agent: whether it answers, its calls, and how it works. */
export function VoiceAgentPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { proposal: selected, tab } = useSearch({ from: '/voice-agents/$id' });
  const { session, accounts } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const copy = automationCopy();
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
  const changes = useAutomationChanges({ kind: 'voice_agent', id });
  const pause = useMutation({
    mutationFn: (paused: boolean) => api.pauseVoiceAgent(id, paused),
    onSuccess: refresh,
  });
  const initialChat = useLocation({ select: (location) => location.state.automationChatId });
  const [chatId, setChatId] = useState(initialChat);
  const edit = useMutation({
    mutationFn: () => api.voiceAutomationChat(id),
    onSuccess: (chat) => setChatId(chat.id),
  });
  // What was just published, said until you leave, since its proposal is gone by then.
  const [published, setPublished] = useState<'first' | 'change'>();
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const failure = query.error ? (
    <QueryError
      error={query.error}
      title={data ? 'Couldn’t refresh this phone agent' : 'Couldn’t load this phone agent'}
      stale={data ? 'Showing what was last loaded.' : undefined}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : null;
  if (!data)
    return (
      <Page title="Phone agent" breadcrumbs={<AutomationBreadcrumbs current="Phone agent" />}>
        {failure ?? <Loading>Loading phone agent…</Loading>}
      </Page>
    );
  const { agent, proposals, versions, phoneNumbers, whatsappNumbers, calls } = data;
  const active = versions.find((version) => version.id === agent.active_version_id);
  const admin = !failure && canMutate(session, 'admin');
  const archived = agent.pause_reason === 'archived';
  const current = proposals.filter(
    (p) => p.base_version_id === undefined || p.base_version_id === agent.active_version_id,
  );
  const shown = selected
    ? current.filter((proposal) => proposal.id === selected)
    : active
      ? []
      : current;
  const messages = whatsappNumbers.length > 0;
  const answering = failure ? [] : changes.controls.filter(isAnswering);
  const paused = !!agent.pause_reason;
  // Right after a change the controls can still be the ones from before it, so
  // only the control that fits what the page shows may run.
  const toggle = answering.find(({ action }) => action === (paused ? 'resume' : 'pause'));
  const canToggle = answering.length > 0;
  // A key session has no change requests, so it pauses the agent directly.
  const direct =
    !changes.enabled &&
    !accounts &&
    admin &&
    !!active &&
    (!agent.pause_reason || agent.pause_reason === 'admin');
  const menu = failure
    ? []
    : changes.controls.filter(
        (option) =>
          !isAnswering(option) &&
          option.component.kind !== 'follow_up' &&
          option.component.kind !== 'rule',
      );
  const setTab = (next: string) =>
    void navigate({
      to: '/voice-agents/$id',
      params: { id },
      search: next === 'how' ? { tab: 'how' } : {},
      replace: true,
      resetScroll: false,
    });
  return (
    <div className="flex min-w-0">
      <div className="min-w-0 flex-1">
        <Page
          title={agent.name}
          breadcrumbs={<AutomationBreadcrumbs current={agent.name} />}
          description={
            <StatusLine>
              <Status agent={agent} />
              {active && phoneNumbers.length > 0 ? (
                <span>
                  Answers{' '}
                  {phoneNumbers.map((number, index) => (
                    <span key={number}>
                      {index ? ', ' : ''}
                      <bdi dir="ltr">{number}</bdi>
                    </span>
                  ))}
                </span>
              ) : null}
              {active ? <span>{recentText(calls.last30Days, messages)}</span> : null}
            </StatusLine>
          }
          titleActions={
            canToggle || direct || menu.length ? (
              <fieldset className="flex items-center justify-end gap-1">
                <legend className="sr-only">Phone agent actions</legend>
                {canToggle || direct ? (
                  <Button
                    touch
                    className="min-w-[10rem]"
                    disabled={pause.isPending || changes.pending || (!direct && !toggle)}
                    onClick={() => (toggle ? changes.run(toggle) : pause.mutate(!paused))}
                  >
                    {paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
                    {paused ? copy.resumeAnswering : copy.pauseAnswering}
                  </Button>
                ) : null}
                {menu.length ? (
                  <Menu
                    label="More phone agent actions"
                    align="end"
                    trigger={
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="More phone agent actions"
                        touch
                      >
                        <Ellipsis size={18} aria-hidden />
                      </Button>
                    }
                  >
                    {menu.map((option) => (
                      <MenuAction
                        key={option.action}
                        destructive={option.action === 'delete'}
                        disabled={changes.pending}
                        onSelect={() => changes.run(option)}
                      >
                        {changeLabel(option)}
                      </MenuAction>
                    ))}
                  </Menu>
                ) : null}
              </fieldset>
            ) : null
          }
          actions={
            !failure && !archived && session.agentAvailable && canMutate(session) ? (
              <EditWithAgent pending={edit.isPending} onEdit={() => edit.mutate()} />
            ) : null
          }
        >
          {failure}
          {paused && !archived ? (
            <Strip
              title="Not answering"
              text={reasonText[agent.pause_reason ?? ''] ?? 'Check how it works before you resume.'}
            >
              {canToggle ? (
                <Button
                  touch
                  disabled={changes.pending || !toggle}
                  onClick={() => toggle && changes.run(toggle)}
                >
                  Undo
                </Button>
              ) : direct ? (
                <Button touch disabled={pause.isPending} onClick={() => pause.mutate(false)}>
                  Undo
                </Button>
              ) : null}
            </Strip>
          ) : null}
          {changes.applied && !isAnswering(changes.applied) ? changes.feedback : changes.failure}
          {pause.error && <Notice error>{pause.error.message}</Notice>}
          {edit.error && <Notice error>{edit.error.message}</Notice>}
          {published ? (
            <DoneStrip>
              {published === 'first' ? 'On since just now.' : 'Applied just now.'}
            </DoneStrip>
          ) : null}
          {selected && !shown.length && !published ? (
            <DoneStrip>This change is already decided, or is out of date.</DoneStrip>
          ) : null}
          {active && !selected
            ? current.map((proposal) => (
                <ProposalLink key={proposal.id} id={id} proposal={proposal} />
              ))
            : null}
          {shown.map((proposal) => (
            <ProposalReview
              key={proposal.id}
              id={id}
              proposal={proposal}
              edit={!!active}
              admin={admin}
              writable={!failure && canMutate(session)}
              refresh={refresh}
              onPublished={() => {
                setPublished(active ? 'change' : 'first');
                if (selected)
                  void navigate({
                    to: '/voice-agents/$id',
                    params: { id },
                    search: {},
                    replace: true,
                  });
              }}
            />
          ))}
          {active && !shown.length ? (
            <div className="flex flex-col gap-4">
              <Tabs
                label="Show"
                value={tab === 'how' ? 'how' : 'calls'}
                onChange={setTab}
                items={[
                  {
                    value: 'calls',
                    label: messages ? 'Conversations' : 'Calls',
                    count: calls.total,
                  },
                  { value: 'how', label: 'How it works' },
                ]}
              />
              {tab === 'how' ? (
                <HowItWorks
                  id={id}
                  data={data}
                  active={active}
                  admin={admin}
                  restorable={!failure && canMutate(session) && !archived}
                  changes={changes}
                  refresh={refresh}
                />
              ) : (
                <Conversations id={id} />
              )}
            </div>
          ) : null}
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

/** Pause answering or Resume answering, which the page shows as its own button. */
const isAnswering = ({ component, action }: AutomationControlOption) =>
  component.kind === 'voice_agent' && (action === 'pause' || action === 'resume');

/** A change waiting for an agent that already answers, one line until it is opened. */
function ProposalLink({ id, proposal }: { id: string; proposal: Proposal }) {
  return (
    <Strip
      title="Changes to approve"
      text={
        proposal.automationRequestId
          ? 'They change how it answers from the next call.'
          : 'They change how it answers from the next call. Check and test them first.'
      }
    >
      {proposal.automationRequestId ? (
        <Link
          className={buttonLinkClass}
          to="/automations/decide/$requestId"
          params={{ requestId: proposal.automationRequestId }}
        >
          Review changes
        </Link>
      ) : (
        <Link
          className={buttonLinkClass}
          to="/voice-agents/$id"
          params={{ id }}
          search={{ proposal: proposal.id }}
        >
          Review changes
        </Link>
      )}
    </Strip>
  );
}

/** One proposal: its decision, then what it says, what callers can reach, and a test. */
function ProposalReview({
  id,
  proposal,
  edit,
  admin,
  writable,
  refresh,
  onPublished,
}: {
  id: string;
  proposal: Proposal;
  edit: boolean;
  admin: boolean;
  writable: boolean;
  refresh: () => Promise<unknown>;
  onPublished: () => void;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const { review, definition, check } = proposal;
  const { otherOwners, ownAccess } = missingVoiceOwners(review, session.actor);
  const digest = review?.accessDigest ?? undefined;
  const publish = useMutation({
    mutationFn: () =>
      api.publishVoiceAgent(
        id,
        proposal.id,
        ownAccess ? digest : undefined,
        review?.impactDigest ?? undefined,
      ),
    onSuccess: async () => {
      onPublished();
      await Promise.all([
        refresh(),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'build'] }),
      ]);
    },
  });
  const access = useMutation({
    mutationFn: ({
      action,
      digest,
    }: {
      action: 'allow' | 'decline' | 'request';
      digest?: string | undefined;
    }) => api.decideVoiceAccess(id, proposal.id, action, digest),
    onSettled: refresh,
  });
  const canDecide = writable && !check.problems.length;
  const own = canDecide && !!review?.canDecideAccess && !!digest;
  const canPublish =
    canDecide &&
    (review?.canPublish ?? admin) &&
    !review?.declinedOwners.length &&
    !review?.canDecideAccess;
  const pending = publish.isPending || access.isPending;
  const others = otherOwners.map(({ name }) => name).join(', ');
  const error = publish.error ?? access.error;
  const title = own
    ? `Let ${definition.name} use your account?`
    : edit
      ? `Apply changes to ${definition.name}?`
      : `Turn on ${definition.name}?`;
  const text = own
    ? 'It acts with your connected account whenever it answers.'
    : others
      ? review?.requested
        ? `Waiting for ${others} to allow it to use their account.`
        : `It uses an account of ${others}, who must allow it first.`
      : edit
        ? 'It answers this way from the next call. Calls in progress finish as they are.'
        : review?.lines.length
          ? `It starts answering ${review.lines.join(', ')}.${ownAccess ? ' It uses your connected account.' : ''}`
          : `It answers once a phone number or web link is added.${ownAccess ? ' It uses your connected account.' : ''}`;
  let buttons: ReactNode = null;
  if (proposal.automationRequestId)
    buttons = (
      <Link
        className={buttonLinkClass}
        to="/automations/decide/$requestId"
        params={{ requestId: proposal.automationRequestId }}
      >
        Review
      </Link>
    );
  else if (own)
    buttons = (
      <>
        <Button
          touch
          disabled={pending}
          onClick={() => access.mutate({ action: 'decline', digest })}
        >
          Decline
        </Button>
        <Decide disabled={pending} onClick={() => access.mutate({ action: 'allow', digest })}>
          Allow
        </Decide>
      </>
    );
  else if (canPublish && others && !review?.requested)
    buttons = (
      <Decide
        disabled={pending}
        onClick={() => access.mutate({ action: 'request', digest: ownAccess ? digest : undefined })}
      >
        Ask {others} for access
      </Decide>
    );
  else if (canPublish && !others)
    buttons = (
      <Decide disabled={pending} onClick={() => publish.mutate()}>
        {edit ? 'Apply changes' : 'Turn on'}
      </Decide>
    );
  return (
    <section aria-label={definition.name} className="flex flex-col gap-5">
      <Strip title={title} text={text}>
        {buttons}
      </Strip>
      {error && <Notice error>{error.message}</Notice>}
      {review?.blocker && <Notice error>{review.blocker}</Notice>}
      {!!review?.declinedOwners.length && (
        <Notice>{review.declinedOwners.join(', ')} declined access.</Notice>
      )}
      <BuildProblems problems={check.problems} />
      <div className="flex max-w-[860px] flex-col gap-8">
        <VoiceDefinition
          definition={definition}
          disclosure={check.disclosure}
          warnings={check.warnings}
        />
        {canDecide && (
          <Group title="Try it">
            <CustomerPreview id={id} proposalId={proposal.id} definition={definition} />
          </Group>
        )}
      </div>
    </section>
  );
}

/** What it says, where it answers, what happens after each call, and its versions. */
function HowItWorks({
  id,
  data,
  active,
  admin,
  restorable,
  changes,
  refresh,
}: {
  id: string;
  data: VoiceAgentDetail;
  active: VoiceAgentDetail['versions'][number];
  admin: boolean;
  restorable: boolean;
  changes: ReturnType<typeof useAutomationChanges>;
  refresh: () => Promise<unknown>;
}) {
  const { agent, phoneNumbers, whatsappNumbers, webLinks, versions, proposals } = data;
  const navigate = useNavigate();
  const [past, setPast] = useState(false);
  const list = useId();
  const now = new Date();
  const restore = useMutation({
    mutationFn: (version: string) => api.restoreVoiceVersion(id, version, active.id),
    onSuccess: async ({ proposalId }) => {
      await refresh();
      await navigate({ to: '/voice-agents/$id', params: { id }, search: { proposal: proposalId } });
    },
  });
  const ordered = [...versions].sort(
    (a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''),
  );
  const versionText = (version: VoiceAgentDetail['versions'][number]) =>
    `Version ${ordered.length - ordered.indexOf(version)}${version.created_at ? `, published ${dayText(version.created_at, now)}` : ''}${version.published_by?.name ? ` by ${version.published_by.name}` : ''}`;
  const outdated = proposals.filter(
    (p) => p.base_version_id !== undefined && p.base_version_id !== agent.active_version_id,
  );
  return (
    <div className="flex max-w-[860px] flex-col gap-8">
      <VoiceSays definition={active.definition} />
      <Group title="Where it answers">
        <Fact label="Phone">
          {phoneNumbers.length ? (
            <ul className="flex flex-col gap-1">
              {phoneNumbers.map((number) => (
                <li key={number} className="flex flex-wrap items-center gap-2">
                  <a className="hover:underline focus-visible:underline" href={`tel:${number}`}>
                    <bdi dir="ltr">{number}</bdi>
                  </a>
                  {whatsappNumbers.includes(number) && <Badge>WhatsApp</Badge>}
                </li>
              ))}
            </ul>
          ) : (
            'No number yet. An operator assigns one.'
          )}
        </Fact>
        <Fact label="Web link">
          <WebLinks
            id={id}
            links={webLinks}
            admin={admin}
            available={data.webLinksAvailable}
            onChange={refresh}
          />
        </Fact>
      </Group>
      <AfterCalls id={id} changes={changes} />
      <div className="flex flex-col gap-3 border-t border-border pt-4 text-sm">
        <p className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <span className="text-muted-foreground">{versionText(active)}</span>
          {versions.length > 1 ? (
            <button
              type="button"
              aria-expanded={past}
              aria-controls={list}
              className={linkClass}
              onClick={() => setPast(!past)}
            >
              Past versions
            </button>
          ) : null}
        </p>
        {past ? (
          <ul id={list} className="flex flex-col gap-2">
            {ordered
              .filter((version) => version.id !== active.id)
              .map((version) => (
                <li
                  key={version.id}
                  className="flex min-h-9 flex-wrap items-center justify-between gap-2"
                >
                  <span>{versionText(version)}</span>
                  {restorable && (
                    <Button
                      touch
                      disabled={restore.isPending}
                      onClick={() => restore.mutate(version.id)}
                    >
                      Restore version
                    </Button>
                  )}
                </li>
              ))}
          </ul>
        ) : null}
        {restore.error && <Notice error>{restore.error.message}</Notice>}
        {outdated.length > 0 && (
          <details>
            <summary className="w-fit cursor-pointer font-medium pointer-coarse:min-h-11">
              Out-of-date changes ({outdated.length})
            </summary>
            <p className="pt-2 text-muted-foreground">
              They were made for an earlier version. Ask the agent to prepare them again.
            </p>
            {outdated.map((p) => (
              <div key={p.id} className="flex flex-col gap-8 pt-4">
                <VoiceDefinition definition={p.definition} disclosure={p.check.disclosure} />
              </div>
            ))}
          </details>
        )}
        {changes.history}
      </div>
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
    <div className="flex flex-col items-start gap-2">
      {links.length > 0 ? (
        <>
          <p>Anyone with the link can call it.</p>
          <ul className="flex flex-col gap-2">
            {links.map((link) => (
              <li key={link.id} className="flex flex-wrap items-center gap-2">
                <a
                  dir="ltr"
                  className="text-foreground underline wrap-anywhere"
                  href={callUrl(link.slug)}
                >
                  {callUrl(link.slug)}
                </a>
                <CopyButton
                  className="pointer-coarse:size-11"
                  value={callUrl(link.slug)}
                  label="Copy link"
                />
                {admin && (
                  <button
                    type="button"
                    className={linkClass}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(link.id)}
                  >
                    Remove link
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>
          Off.{' '}
          {available
            ? 'With a link, anyone can call it from a browser.'
            : 'An operator must set up voice and bot protection first.'}
        </p>
      )}
      {available && admin ? (
        <Button touch disabled={add.isPending} onClick={() => add.mutate()}>
          Add web link
        </Button>
      ) : null}
      {(add.error || remove.error) && <Notice error>{(add.error ?? remove.error)?.message}</Notice>}
    </div>
  );
}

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
    <section aria-label="Conversations" className="flex min-w-0 flex-col gap-3">
      {query.error && !query.isFetchNextPageError ? (
        <QueryError
          error={query.error}
          title={data ? 'Couldn’t refresh the calls' : 'Couldn’t load the calls'}
          stale={data ? 'Showing the last loaded calls.' : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.isPending ? (
        <Loading>Loading calls…</Loading>
      ) : conversations.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border text-sm">
          {conversations.map((conversation) => (
            <ConversationRow key={conversation.id} conversation={conversation} />
          ))}
        </ul>
      ) : query.isSuccess ? (
        <p className="text-sm text-muted-foreground">No calls or messages yet.</p>
      ) : null}
      <ReadMore query={query} label="Earlier calls" failure="Couldn’t load earlier calls" />
    </section>
  );
}

/** One call or message thread: who, a sentence, when, and what the agent did in it. */
function ConversationRow({ conversation }: { conversation: CustomerConversationItem }) {
  const [open, setOpen] = useState(false);
  const trace = useId();
  const { uncertain = 0, failed = 0 } = conversation.messages ?? {};
  const { unknown = 0, pending_review: review = 0 } = conversation.actions ?? {};
  const badges = [
    uncertain ? `${uncertain} ${uncertain === 1 ? 'reply' : 'replies'} may not have arrived` : null,
    review ? `${review} awaiting review` : null,
    unknown ? `${unknown} to check` : null,
  ].filter((text): text is string => !!text);
  const at = conversation.started_at ?? conversation.created_at;
  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-col gap-x-6 gap-y-1 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <bdi dir={conversation.caller_number ? 'ltr' : undefined} className="font-medium">
              {conversation.caller_number ?? 'Unknown caller'}
            </bdi>
            {failed > 0 && <Badge tone="error">{failed} unanswered</Badge>}
            {badges.map((text) => (
              <Badge key={text} tone="pending">
                {text}
              </Badge>
            ))}
          </p>
          <p className="text-muted-foreground">{conversationText(conversation)}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 sm:flex-col sm:items-end">
          <time dateTime={at} className="text-muted-foreground">
            {whenText(at, new Date())}
          </time>
          <span className="flex flex-wrap items-center gap-x-4">
            {conversation.event_id ? (
              <Link className={linkClass} to="/e/$id" params={{ id: conversation.event_id }}>
                Open conversation
              </Link>
            ) : null}
            <button
              type="button"
              aria-expanded={open}
              aria-controls={trace}
              className={linkClass}
              onClick={() => setOpen(!open)}
            >
              What the agent did
            </button>
          </span>
        </div>
      </div>
      {open ? (
        <div id={trace} className="border-t border-border pt-3">
          <LoadedTrace id={conversation.id} />
        </div>
      ) : null}
    </li>
  );
}

/** The automations after each call, each once with its controls, then those that call people. */
function AfterCalls({
  id,
  changes,
}: {
  id: string;
  changes: ReturnType<typeof useAutomationChanges>;
}) {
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
  const followUps = [
    ...new Map(
      items.flatMap(({ followUps }) => followUps ?? []).map((item) => [item.planId, item]),
    ).values(),
  ];
  const uses = items.filter(({ followUps }) => !followUps?.length);
  const copy = automationCopy();
  if (!session.jobsAvailable) return null;
  const controlsOf = (planId: string) => {
    const triggers = changes.details?.voice?.followUps
      .filter((binding) => binding.planId === planId)
      .map(({ triggerId }) => triggerId);
    return changes.controls.filter(
      ({ component }) => component.kind === 'follow_up' && triggers?.includes(component.triggerId),
    );
  };
  return (
    <>
      <section aria-label="After each call" className="flex flex-col gap-3">
        <h2 className="border-b border-border pb-2 text-base font-semibold">After each call</h2>
        {query.error && !query.isFetchNextPageError && (
          <QueryError
            error={query.error}
            title="Couldn’t load what happens after calls"
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        )}
        {query.isPending && <Loading>Loading automations…</Loading>}
        {query.isSuccess && !followUps.length ? <Muted>Nothing starts after a call.</Muted> : null}
        {followUps.length > 0 && (
          <ul className="flex flex-col gap-5 text-sm">
            {followUps.map((followUp) => (
              <li
                key={followUp.planId}
                className="flex flex-col gap-x-6 gap-y-2 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2">
                    <AutomationLink
                      target={{ kind: 'plan', id: followUp.planId }}
                      className={linkClass}
                    >
                      <bdi>{followUp.name ?? copy.untitled}</bdi>
                    </AutomationLink>
                    <Badge tone={followUp.state === 'active' ? 'success' : 'neutral'}>
                      {copy.followUpState[followUp.state]}
                    </Badge>
                  </p>
                  <p dir="auto" className="text-muted-foreground wrap-anywhere">
                    {[
                      followUp.goal,
                      followUp.member &&
                        `${copy.actingFor} ${followUp.member}${followUp.accounts.length ? ` (${followUp.accounts.join(', ')})` : ''}`,
                      followUp.lastJobOutcome &&
                        `${copy.lastJobOutcome}: ${followUp.lastJobOutcome}`,
                    ]
                      .filter((part): part is string => !!part)
                      .map((part) => (/[.!?]$/.test(part) ? part : `${part}.`))
                      .join(' ')}
                  </p>
                  {followUp.attention.length > 0 && (
                    <p className="text-warning">
                      {followUp.attention.map((reason) => copy.reasons[reason]).join(' · ')}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap gap-4">
                  {controlsOf(followUp.planId).map((option) => (
                    <button
                      key={JSON.stringify([option.component, option.action])}
                      type="button"
                      className={linkClass}
                      disabled={changes.pending}
                      onClick={() => changes.run(option)}
                    >
                      {option.action === 'remove_follow_up' ? copy.remove : changeLabel(option)}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {uses.length > 0 && (
        <section aria-label="Calls people for" className="flex flex-col gap-3">
          <h2 className="border-b border-border pb-2 text-base font-semibold">Calls people for</h2>
          <ul className="flex flex-col gap-2 text-sm">
            {uses.map(({ ref, name }) => (
              <li key={ref.id}>
                <AutomationLink target={ref} className={linkClass}>
                  <bdi>{name ?? copy.untitled}</bdi>
                </AutomationLink>
              </li>
            ))}
          </ul>
        </section>
      )}
      <ReadMore query={query} label="More automations" failure="Couldn’t load more automations" />
    </>
  );
}
