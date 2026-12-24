import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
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
import { useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { useDisplay } from '../../locales/format.js';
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
import { useAutomationCopy } from '../automations/copy.js';
import { decisionLink } from '../automations/decision-link.js';
import {
  AutomationEffectDialog,
  useAutomationChanges,
  useChangeLabel,
} from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { BuildProblems } from '../builds/preview.js';
import { useSimple } from '../developer.js';
import { buttonLinkClass, DoneStrip, linkClass, StatusLine, Strip } from '../jobs/decision.js';
import { Fact, Group } from '../jobs/how.js';
import { dayText, whenText } from '../jobs/plain.js';
import { AgentAssignments } from '../jobs/plan-overview.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { LoadedTrace } from './conversation-trace.js';
import { ListedMembers, MemberWarnings } from './listed-members.js';
import { VoiceNumbers } from './numbers.js';
import {
  CustomerPreview,
  VoiceDefinition,
  VoiceSays,
  voiceAgentsKey,
  voiceBlockerText,
} from './preview.js';
import { conversationText, recentText } from './words.js';

function Status({ agent, works }: { agent: VoiceAgentItem; works: boolean }) {
  const { t } = useLingui();
  const simple = useSimple();
  if (agent.pause_reason === 'archived') return <Badge>{simple ? t`Off` : t`Archived`}</Badge>;
  if (agent.pause_reason)
    return (
      <Badge tone="pending">
        {simple || works
          ? agent.pause_reason === 'admin'
            ? t`Paused`
            : t`Blocked`
          : t`Not answering`}
      </Badge>
    );
  return agent.active_version_id ? (
    <Badge tone="success">{works ? t`On` : t`Answering`}</Badge>
  ) : (
    <Badge>
      <Trans>Draft</Trans>
    </Badge>
  );
}

const reasonText: Readonly<Record<string, MessageDescriptor>> = {
  admin: msg`New calls and messages wait until you resume. Work after calls it already took continues.`,
  account_owner_unavailable: msg`The owner of the account it uses must connect it again.`,
  tool_changed: msg`A tool it uses changed. Review the proposed change and turn it on.`,
  schema_changed: msg`The workspace’s records changed. Review the proposed change and turn it on.`,
};

type Proposal = VoiceAgentDetail['proposals'][number];

/** An agent: whether it answers, its calls, and how it works. */
export function VoiceAgentPage() {
  const display = useDisplay();
  const { t, i18n } = useLingui();
  const { id } = useParams({ strict: false }) as { id: string };
  const { proposal: selected, tab } = useSearch({ from: '/voice-agents/$id' });
  const simple = useSimple();
  const { session, accounts } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const copy = useAutomationCopy();
  const changeLabel = useChangeLabel();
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
  const [confirmDirect, setConfirmDirect] = useState(false);
  const edit = useMutation({
    mutationFn: () => api.voiceAutomationChat(id),
    onSuccess: (chat) => setChatId(chat.id),
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const failure = query.error ? (
    <QueryError
      error={query.error}
      title={data ? t`Couldn’t refresh this agent` : t`Couldn’t load this agent`}
      stale={data ? t`Showing what was last loaded.` : undefined}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : null;
  if (!data)
    return (
      <Page title={t`Agent`} breadcrumbs={<AutomationBreadcrumbs current={t`Agent`} />}>
        {failure ?? (
          <Loading>
            <Trans>Loading agent…</Trans>
          </Loading>
        )}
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
  const toggleDisabled = pause.isPending || changes.pending || (!direct && !toggle);
  const toggleAnswering = () => {
    if (toggle) changes.run(toggle);
    else if (direct) {
      if (simple) setConfirmDirect(true);
      else pause.mutate(!paused);
    }
  };
  const menu = failure
    ? []
    : changes.controls.filter(
        (option) =>
          !isAnswering(option) &&
          option.component.kind !== 'follow_up' &&
          option.component.kind !== 'rule',
      );
  // The plan that belongs to this agent: its work between conversations.
  const work = failure ? undefined : changes.details?.voice?.work;
  const setTab = (next: string) =>
    void navigate({
      to: '/voice-agents/$id',
      params: { id },
      search: next === 'how' || next === 'assignments' ? { tab: next } : {},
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
              <Status agent={agent} works={!!work} />
              {active && phoneNumbers.length > 0 ? (
                <span>
                  <Trans>
                    Answers{' '}
                    {phoneNumbers.map((number, index) => (
                      <span key={number}>
                        {index ? ', ' : ''}
                        <bdi dir="ltr">{number}</bdi>
                      </span>
                    ))}
                  </Trans>
                </span>
              ) : null}
              {active ? <span>{recentText(calls.last30Days, messages, i18n)}</span> : null}
            </StatusLine>
          }
          titleActions={
            canToggle || direct || menu.length ? (
              <fieldset className="flex items-center justify-end gap-1">
                <legend className="sr-only">
                  <Trans>Agent actions</Trans>
                </legend>
                {canToggle || direct ? (
                  <Button
                    touch
                    className="min-w-[10rem]"
                    disabled={toggleDisabled}
                    onClick={toggleAnswering}
                  >
                    {paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
                    {work
                      ? paused
                        ? t`Resume agent`
                        : t`Pause agent`
                      : paused
                        ? copy.resumeAnswering
                        : copy.pauseAnswering}
                  </Button>
                ) : null}
                {menu.length ? (
                  <Menu
                    label={t`More agent actions`}
                    align="end"
                    trigger={
                      <Button size="icon" variant="ghost" aria-label={t`More agent actions`} touch>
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
                        {changeLabel(option, simple)}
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
          {changes.confirmation}
          {confirmDirect && (
            <AutomationEffectDialog
              pause={!paused}
              component="voice_agent"
              onClose={() => setConfirmDirect(false)}
              onConfirm={() => pause.mutate(!paused)}
            />
          )}
          {paused && !archived ? (
            <Strip
              title={work ? t`Paused` : t`Not answering`}
              text={i18n._(
                work && agent.pause_reason === 'admin'
                  ? msg`It answers nobody and contacts nobody until you resume. Its assignments wait.`
                  : (reasonText[agent.pause_reason ?? ''] ??
                      msg`Check how it works before you resume.`),
              )}
            >
              {canToggle || direct ? (
                <Button touch disabled={toggleDisabled} onClick={toggleAnswering}>
                  <Trans>Undo</Trans>
                </Button>
              ) : null}
            </Strip>
          ) : null}
          {changes.applied && !isAnswering(changes.applied) ? changes.feedback : changes.failure}
          {pause.error && (
            <Notice
              error
            >{t`Couldn’t confirm the answering status. Reload and check whether the agent is answering.`}</Notice>
          )}
          {edit.error && (
            <Notice
              error
            >{t`Couldn’t open the edit chat. Check your connection and try again.`}</Notice>
          )}
          {active && !archived ? <MemberWarnings data={data} active={active.definition} /> : null}
          {selected && !shown.length ? (
            <DoneStrip>
              <Trans>This change is already decided, or is out of date.</Trans>
            </DoneStrip>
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
              data={data}
              proposal={proposal}
              edit={!!active}
              changeable={!failure && !archived && !proposal.automationRequestId}
            />
          ))}
          {active && !shown.length ? (
            <div className="flex flex-col gap-4">
              <Tabs
                label={t`Show`}
                value={tab === 'how' || (tab === 'assignments' && work) ? tab : 'calls'}
                onChange={setTab}
                items={[
                  {
                    value: 'calls',
                    label: messages ? t`Conversations` : t`Calls`,
                    count: calls.total,
                  },
                  ...(work
                    ? [{ value: 'assignments', label: t`Assignments`, count: work.live }]
                    : []),
                  ...(!simple || tab === 'how' ? [{ value: 'how', label: t`How it works` }] : []),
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
              ) : tab === 'assignments' && work ? (
                <AgentAssignments key={work.planId} planId={work.planId} />
              ) : (
                <>
                  <Conversations id={id} />
                  {simple && <AfterCalls id={id} changes={changes} />}
                </>
              )}
            </div>
          ) : null}
        </Page>
      </div>
      {chatId && (
        <aside
          aria-label={t`${display(agent.name)} chat`}
          className="fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:sticky md:top-0 md:h-screen md:w-[420px] md:shrink-0"
        >
          <div className="flex justify-end p-2">
            <Button touch onClick={() => setChatId(undefined)}>
              <Trans>Close chat</Trans>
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
  const { t } = useLingui();
  return (
    <Strip
      title={t`Changes to approve`}
      text={
        proposal.review?.actions.review.ok
          ? t`They change how it answers from the next call.`
          : t`They change how it answers from the next call. Check and test them first.`
      }
    >
      <Link
        className={buttonLinkClass}
        {...decisionLink(
          proposal.review?.actions.review.ok ? proposal.review.requestId : undefined,
          {
            id,
            kind: 'voice',
            proposal: proposal.id,
          },
        )}
      >
        <Trans>Review changes</Trans>
      </Link>
    </Strip>
  );
}

/** One proposal: its decision, then what it says, what callers can reach, and a test. */
function ProposalReview({
  id,
  data,
  proposal,
  edit,
  changeable,
}: {
  id: string;
  data: VoiceAgentDetail;
  proposal: Proposal;
  edit: boolean;
  changeable: boolean;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { review, definition, check } = proposal;
  const setup = useQuery({
    queryKey: [session.workspace.id, 'automations', 'decision', review?.requestId],
    queryFn: ({ signal }) => api.getAutomationStatus(review?.requestId ?? '', signal),
    enabled: !!review?.requestId,
  });
  const job = setup.data?.jobSetup?.combined
    ? setup.data.steps.find((step) => step.kind === 'job')
    : undefined;
  const title = edit ? t`Apply changes to ${definition.name}?` : t`Turn on ${definition.name}?`;
  return (
    <section aria-label={definition.name} className="flex flex-col gap-5">
      <Strip title={title} text={t`Review the exact proposed changes on the decision card.`}>
        <Link
          className={buttonLinkClass}
          {...decisionLink(review?.requestId, {
            id,
            kind: 'voice',
            proposal: proposal.id,
          })}
        >
          <Trans>Open decision</Trans>
        </Link>
      </Strip>
      {review?.blocker && <Notice error>{voiceBlockerText(review.blocker, i18n)}</Notice>}
      {!!review?.declinedOwners.length && (
        <Notice>
          <Trans>{review.declinedOwners.join(', ')} declined access.</Trans>
        </Notice>
      )}
      <BuildProblems problems={check.problems} />
      <div className="flex max-w-[860px] flex-col gap-8">
        <VoiceDefinition
          definition={definition}
          disclosure={check.disclosure}
          warnings={check.warnings}
        />
        <ListedMembers
          id={id}
          definition={definition}
          data={data}
          editable={changeable && canMutate(session)}
        />
        {job?.draftId && (
          <Group title={t`After-call automation`}>
            <Link
              className={linkClass}
              to="/jobs/drafts/$draftId"
              params={{ draftId: job.draftId }}
            >
              <Trans>After-call details and dry run</Trans>
            </Link>
          </Group>
        )}
        {!check.problems.length && canMutate(session) && (
          <Group title={t`Try it`}>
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
  const { t, i18n } = useLingui();
  const display = useDisplay();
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
  const versionText = (version: VoiceAgentDetail['versions'][number]) => {
    const number = ordered.length - ordered.indexOf(version);
    const date = version.created_at && dayText(version.created_at, now, undefined, i18n);
    const name = version.published_by?.name && display(version.published_by.name);
    if (date && name) return t`Version ${number}, published ${date} by ${name}`;
    if (date) return t`Version ${number}, published ${date}`;
    if (name) return t`Version ${number} by ${name}`;
    return t`Version ${number}`;
  };
  const outdated = proposals.filter(
    (p) => p.base_version_id !== undefined && p.base_version_id !== agent.active_version_id,
  );
  return (
    <div className="flex max-w-[860px] flex-col gap-8">
      <VoiceSays definition={active.definition} />
      <ListedMembers id={id} definition={active.definition} data={data} editable={restorable} />
      <Group title={t`Where it answers`}>
        <Fact label={t`Phone`}>
          <VoiceNumbers
            id={id}
            numbers={phoneNumbers}
            whatsapp={whatsappNumbers}
            admin={admin}
            onChange={refresh}
          />
        </Fact>
        <Fact label={t`Web link`}>
          <WebLinks
            id={id}
            links={webLinks}
            admin={admin}
            available={data.webLinksAvailable}
            onChange={refresh}
          />
        </Fact>
      </Group>
      {changes.details?.voice?.work ? (
        <Group title={t`Between conversations`}>
          <Fact label={t`Assignments`}>
            <AutomationLink
              target={{ kind: 'plan', id: changes.details.voice.work.planId }}
              className={linkClass}
            >
              <Trans>How it follows up, and what it may do</Trans>
            </AutomationLink>
          </Fact>
        </Group>
      ) : null}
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
              <Trans>Past versions</Trans>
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
                      <Trans>Restore version</Trans>
                    </Button>
                  )}
                </li>
              ))}
          </ul>
        ) : null}
        {restore.error && (
          <Notice
            error
          >{t`Couldn’t confirm the version restore. Reload and check the active version.`}</Notice>
        )}
        {outdated.length > 0 && (
          <details>
            <summary className="w-fit cursor-pointer font-medium pointer-coarse:min-h-11">
              <Trans>Out-of-date changes ({outdated.length})</Trans>
            </summary>
            <p className="pt-2 text-muted-foreground">
              <Trans>
                They were made for an earlier version. Ask the agent to prepare them again.
              </Trans>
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
  const { t } = useLingui();
  const add = useMutation({ mutationFn: () => api.addCustomerWebLink(id), onSuccess: onChange });
  const remove = useMutation({
    mutationFn: (lineId: string) => api.removeCustomerWebLink(id, lineId),
    onSuccess: onChange,
  });
  return (
    <div className="flex flex-col items-start gap-2">
      {links.length > 0 ? (
        <>
          <p>
            <Trans>Anyone with the link can call it.</Trans>
          </p>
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
                  label={t`Copy link`}
                />
                {admin && (
                  <button
                    type="button"
                    className={linkClass}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(link.id)}
                  >
                    <Trans>Remove link</Trans>
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>
          <Trans>Off. </Trans>
          {available
            ? t`With a link, anyone can call it from a browser.`
            : t`An operator must set up voice and bot protection first.`}
        </p>
      )}
      {available && admin ? (
        <Button touch disabled={add.isPending} onClick={() => add.mutate()}>
          <Trans>Add web link</Trans>
        </Button>
      ) : null}
      {(add.error || remove.error) && (
        <Notice
          error
        >{t`Couldn’t confirm the web link update. Reload to check the current link.`}</Notice>
      )}
    </div>
  );
}

function Conversations({ id }: { id: string }) {
  const { t } = useLingui();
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
    <section aria-label={t`Conversations`} className="flex min-w-0 flex-col gap-3">
      {query.error && !query.isFetchNextPageError ? (
        <QueryError
          error={query.error}
          title={data ? t`Couldn’t refresh the calls` : t`Couldn’t load the calls`}
          stale={data ? t`Showing the last loaded calls.` : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.isPending ? (
        <Loading>
          <Trans>Loading calls…</Trans>
        </Loading>
      ) : conversations.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border text-sm">
          {conversations.map((conversation) => (
            <ConversationRow key={conversation.id} conversation={conversation} />
          ))}
        </ul>
      ) : query.isSuccess ? (
        <p className="text-sm text-muted-foreground">
          <Trans>No calls or messages yet.</Trans>
        </p>
      ) : null}
      <ReadMore query={query} label={t`Earlier calls`} failure={t`Couldn’t load earlier calls`} />
    </section>
  );
}

/** One call or message thread: who, a sentence, when, and what the agent did in it. */
function ConversationRow({ conversation }: { conversation: CustomerConversationItem }) {
  const { t, i18n } = useLingui();
  const simple = useSimple();
  const [open, setOpen] = useState(false);
  const trace = useId();
  const { uncertain = 0, failed = 0 } = conversation.messages ?? {};
  const { unknown = 0, pending_review: review = 0 } = conversation.actions ?? {};
  const badges = [
    uncertain
      ? uncertain === 1
        ? t`1 reply may not have arrived`
        : t`${uncertain} replies may not have arrived`
      : null,
    review ? t`${review} awaiting review` : null,
    unknown ? t`${unknown} to check` : null,
  ].filter((text): text is string => !!text);
  const at = conversation.started_at ?? conversation.created_at;
  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-col gap-x-6 gap-y-1 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <bdi dir={conversation.caller_number ? 'ltr' : undefined} className="font-medium">
              {conversation.caller_number ?? t`Unknown caller`}
            </bdi>
            {failed > 0 && (
              <Badge tone="error">
                <Trans>{failed} unanswered</Trans>
              </Badge>
            )}
            {badges.map((text) => (
              <Badge key={text} tone="pending">
                {text}
              </Badge>
            ))}
          </p>
          <p className="text-muted-foreground">{conversationText(conversation, i18n)}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 sm:flex-col sm:items-end">
          <time dateTime={at} className="text-muted-foreground">
            {whenText(at, new Date(), undefined, i18n)}
          </time>
          <span className="flex flex-wrap items-center gap-x-4">
            {conversation.event_id ? (
              <Link className={linkClass} to="/e/$id" params={{ id: conversation.event_id }}>
                <Trans>Open conversation</Trans>
              </Link>
            ) : null}
            {(!simple || open || uncertain > 0 || review > 0 || unknown > 0 || failed > 0) && (
              <button
                type="button"
                aria-expanded={open}
                aria-controls={trace}
                className={linkClass}
                onClick={() => setOpen(!open)}
              >
                <Trans>What the agent did</Trans>
              </button>
            )}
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
  const { t } = useLingui();
  const simple = useSimple();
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
      items
        .flatMap(({ followUps }) => followUps ?? [])
        .filter(({ owned }) => !owned)
        .map((item) => [item.planId, item]),
    ).values(),
  ];
  const uses = items.filter(({ followUps }) => !followUps?.length);
  const copy = useAutomationCopy();
  const changeLabel = useChangeLabel();
  if (!session.jobsAvailable) return null;
  const controlsOf = (planId: string) => {
    const triggers = changes.details?.voice?.followUps
      .filter((binding) => binding.planId === planId)
      .map(({ triggerId }) => triggerId);
    return changes.controls.filter(
      ({ component, action }) =>
        (!simple || ['pause', 'resume'].includes(action)) &&
        component.kind === 'follow_up' &&
        triggers?.includes(component.triggerId),
    );
  };
  return (
    <>
      <section aria-label={t`After each call`} className="flex flex-col gap-3">
        <h2 className="border-b border-border pb-2 text-base font-semibold">
          <Trans>After each call</Trans>
        </h2>
        {query.error && !query.isFetchNextPageError && (
          <QueryError
            error={query.error}
            title={t`Couldn’t load what happens after calls`}
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        )}
        {query.isPending && (
          <Loading>
            <Trans>Loading automations…</Trans>
          </Loading>
        )}
        {query.isSuccess && !followUps.length ? (
          <Muted>
            <Trans>Nothing starts after a call.</Trans>
          </Muted>
        ) : null}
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
                      {option.action === 'remove_follow_up'
                        ? copy.remove
                        : changeLabel(option, simple)}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {uses.length > 0 && (
        <section aria-label={t`Calls people for`} className="flex flex-col gap-3">
          <h2 className="border-b border-border pb-2 text-base font-semibold">
            <Trans>Calls people for</Trans>
          </h2>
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
      <ReadMore
        query={query}
        label={t`More automations`}
        failure={t`Couldn’t load more automations`}
      />
    </>
  );
}
