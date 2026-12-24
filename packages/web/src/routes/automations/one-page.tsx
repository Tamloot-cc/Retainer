import { Trans, useLingui } from '@lingui/react/macro';
import type { VoiceAgentDetail } from '@retainer/sdk';
import type { AutomationOverview, JobPlanDetail } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Ellipsis, Pause, Play } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { formatFor } from '../../locales/format.js';
import { Badge, Button, Loading, Menu, MenuAction, Notice, Page, Tabs } from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { ChatThread } from '../agent/chat.js';
import { useSimple } from '../developer.js';
import { buttonLinkClass, Strip } from '../jobs/decision.js';
import { notAllowed, useJobPlan, useJobPlanStats, useJobWords } from '../jobs/model.js';
import {
  blockedText,
  countFocus,
  focusWords,
  planFocus,
  sendNoun,
  versionChangeText,
} from '../jobs/plain.js';
import { usePlanControls } from '../jobs/plan-controls.js';
import { JobPreview } from '../jobs/preview.js';
import { liveTotal } from '../jobs/state.js';
import { QueryError } from '../state.js';
import { MemberWarnings } from '../voice-agents/listed-members.js';
import { voiceAgentsKey } from '../voice-agents/preview.js';
import { ProposalLink } from '../voice-agents/proposal-link.js';
import { AutomationConversations } from './conversations.js';
import { useAutomationCopy } from './copy.js';
import { OperationFailure } from './failure.js';
import { useAutomationChanges, useChangeLabel } from './manage.js';
import { type AutomationSearch, useAutomationOverview } from './one.js';
import { PauseDialog } from './pause-dialog.js';
import { AutomationMap, AutomationPeople } from './people.js';
import { Redirect } from './redirect.js';
import { AutomationSetupTab } from './setup-tab.js';

/**
 * One automation on one page (docs/specs/automations.md §3): the people it
 * works with, everything said in every channel, and how it is set up. An agent
 * and its own plan are the same automation, so either ID opens it.
 */
export function AutomationPage() {
  const { t } = useLingui();
  const { id } = useParams({ from: '/automations/$id' });
  const { session } = useWorkspace();
  const { query, overview } = useAutomationOverview(id);
  const { agentId = null, planId = null } = overview ?? {};
  const agent = useQuery({
    queryKey: [...voiceAgentsKey(session.workspace.id), agentId],
    queryFn: (context) =>
      readWithStaleData(context, () => api.voiceAgent(agentId ?? '', context.signal)),
    enabled: !!agentId,
  });
  const agentData = !agent.error || isTransientReadError(agent.error) ? agent.data : undefined;
  const { query: planQuery, plan } = useJobPlan(planId);
  // Nothing was ever turned on: what there is to see is the draft and its decision.
  if (agentId && agentData && !agentData.agent.active_version_id)
    return <Redirect to="/voice-agents/$id" id={agentId} />;
  if (!agentId && planId && plan && !plan.activeVersionId)
    return <Redirect to="/jobs/plans/$planId" id={planId} />;
  const error = query.error ?? agent.error ?? planQuery.error;
  const failure = error ? (
    <QueryError
      error={error}
      title={overview ? t`Couldn’t load all of this automation` : t`Couldn’t load this automation`}
      stale={overview ? t`Showing what was last loaded.` : undefined}
      retry={() =>
        void Promise.all([query, agent, planQuery].map((part) => part.error && part.refetch()))
      }
      retrying={query.isFetching || agent.isFetching || planQuery.isFetching}
    />
  ) : null;
  if (!overview || (agentId && !agentData && !agent.error) || (planId && !plan && !planQuery.error))
    return (
      <Page
        title={overview?.name ?? t`Automation`}
        breadcrumbs={<AutomationBreadcrumbs current={overview?.name ?? t`Automation`} />}
      >
        {failure ?? (
          <Loading>
            <Trans>Loading automation…</Trans>
          </Loading>
        )}
      </Page>
    );
  return (
    <AutomationView
      key={overview.id}
      overview={overview}
      agent={agentData}
      plan={plan}
      failure={failure}
    />
  );
}

function AutomationView({
  overview,
  agent,
  plan,
  failure,
}: {
  overview: AutomationOverview;
  agent: VoiceAgentDetail | undefined;
  plan: JobPlanDetail | undefined;
  failure: ReactNode;
}) {
  const { t, i18n } = useLingui();
  const copy = useAutomationCopy();
  const simple = useSimple();
  const changeLabel = useChangeLabel();
  const { session, accounts } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const search: AutomationSearch = useSearch({ from: '/automations/$id' });
  const { objects } = useJobWords(!!plan);
  const stats = useJobPlanStats(plan?.id ?? null);
  const { agentId, state } = overview;
  const active = plan?.versions.find(({ id }) => id === plan.activeVersionId);
  const definition = agent?.versions.find(
    ({ id }) => id === agent.agent.active_version_id,
  )?.definition;
  const focus = focusWords(
    objects,
    overview.follows?.id ?? planFocus(active, plan?.triggers ?? [], objects),
    i18n,
  );
  const live = stats.data ? liveTotal(stats.data) : overview.jobs.active;
  const refresh = () => client.invalidateQueries({ queryKey: [session.workspace.id] });
  const target = {
    kind: agentId ? ('voice_agent' as const) : ('plan' as const),
    id: overview.id,
  };
  const changes = useAutomationChanges(target);
  const archived = state === 'archived';
  const paused = state === 'paused';

  // One Pause for all of it. A key session has no change requests, so it pauses directly.
  const toggle = failure
    ? undefined
    : changes.controls.find(
        ({ component, action }) =>
          (component.kind === 'voice_agent' || component.kind === 'plan') &&
          action === (paused ? 'resume' : 'pause'),
      );
  const version = plan?.activeVersionId;
  const direct =
    !failure &&
    !changes.enabled &&
    !accounts &&
    !archived &&
    overview.pausedBy !== 'problem' &&
    (agentId
      ? canMutate(session, 'admin')
      : !!version && plan?.canEdit === true && canMutate(session));
  const pauseDirectly = useMutation({
    mutationFn: async (pause: boolean) => {
      if (agentId) await api.pauseVoiceAgent(agentId, pause);
      else if (plan && version)
        await (pause ? api.pauseJobPlan(plan.id, version) : api.resumeJobPlan(plan.id, version));
    },
    onSuccess: refresh,
  });
  const [pausing, setPausing] = useState(false);
  const setPaused = () => {
    if (toggle) changes.apply(toggle);
    else if (direct) pauseDirectly.mutate(!paused);
  };

  const [dryRun, setDryRun] = useState(false);
  const work = usePlanControls({ plan, live, focus });
  const canPreview =
    !simple && !archived && active?.validation.status === 'valid' && canMutate(session);
  const menu = failure
    ? []
    : changes.controls.filter(
        ({ component, action }) =>
          (component.kind === 'voice_agent' || component.kind === 'plan') &&
          ['archive', 'delete'].includes(action),
      );
  const restore = failure
    ? undefined
    : changes.controls.find(
        ({ component, action }) =>
          (component.kind === 'voice_agent' || component.kind === 'plan') &&
          action === 'restore_archive',
      );

  const initialChat = useLocation({ select: (location) => location.state.automationChatId });
  const [chatId, setChatId] = useState(initialChat);
  const edit = useMutation({
    mutationFn: () =>
      agentId ? api.voiceAutomationChat(agentId) : api.automationChat(overview.id),
    onSuccess: (chat) => setChatId(chat.id),
  });
  const canAskAgent =
    !failure &&
    !archived &&
    session.agentAvailable &&
    canMutate(session) &&
    (!!agentId || plan?.canEdit === true);
  const fixWithAgent = canAskAgent ? (
    <Button variant="primary" touch disabled={edit.isPending} onClick={() => edit.mutate()}>
      {edit.isPending ? t`Opening chat…` : t`Fix with agent`}
    </Button>
  ) : null;

  const people =
    !!plan && !!active && (!!overview.follows || !agentId || live + overview.jobs.ended > 0);
  const talks =
    overview.channels.length > 0 ||
    Object.values(overview.conversations).some((count) => count > 0);
  const tabs = [
    ...(people
      ? [
          {
            value: 'people' as const,
            label: overview.follows?.many ?? t`Runs`,
            count: overview.jobs.active,
          },
        ]
      : []),
    ...(talks
      ? [
          {
            value: 'conversations' as const,
            label: t`Conversations`,
            count: Object.values(overview.conversations).reduce((sum, count) => sum + count, 0),
          },
        ]
      : []),
    { value: 'setup' as const, label: t`Setup` },
  ];
  // One that follows nobody is about what was said, so it opens there.
  const first = overview.follows || !talks ? tabs[0]?.value : 'conversations';
  const tab = tabs.find(({ value }) => value === search.tab)?.value ?? first ?? 'setup';
  const go = (next: AutomationSearch, resetScroll = false) =>
    void navigate({
      to: '/automations/$id',
      params: { id: overview.id },
      search: next,
      replace: next.tab === search.tab,
      resetScroll,
      state: (previous) => previous,
    });
  const map = (
    <AutomationMap
      overview={overview}
      plan={plan}
      active={active}
      focus={focus}
      onOpen={(section) => go({ tab: 'setup', section }, true)}
    />
  );
  const name = overview.name ?? copy.untitled;
  const versions = [...(plan?.versions ?? [])].sort((a, b) => b.number - a.number);
  // Only the newest waiting version can be published: an older one was refined since, and one
  // still being checked or found invalid has nothing to approve yet.
  const newest = active
    ? versions.find((v) => v.number > active.number && !v.withdrawnAt && !v.approvedAt)
    : undefined;
  const draft = !archived && newest?.validation.status === 'valid' ? newest : undefined;
  const proposals = archived
    ? []
    : (agent?.proposals ?? []).filter(
        ({ base_version_id: base }) =>
          base === undefined || base === agent?.agent.active_version_id,
      );
  const blocked = plan?.triggers.filter(({ status }) => status === 'blocked') ?? [];
  const recentNote = changes.details?.recentChange?.note ?? active?.note;
  return (
    <div className="flex min-w-0">
      <div className="min-w-0 flex-1">
        <Page
          title={<bdi>{name}</bdi>}
          breadcrumbs={<AutomationBreadcrumbs current={name} />}
          titleActions={
            <fieldset className="flex items-center justify-end gap-1">
              <legend className="sr-only">
                <Trans>Automation actions</Trans>
              </legend>
              {failure ? null : work.runNow}
              {toggle || direct ? (
                <Button
                  touch
                  className="min-w-[6.5rem]"
                  disabled={changes.pending || pauseDirectly.isPending}
                  onClick={() => (paused ? setPaused() : setPausing(true))}
                >
                  {paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
                  {paused ? t`Resume` : t`Pause`}
                </Button>
              ) : null}
              {restore ? (
                <Button touch disabled={changes.pending} onClick={() => changes.run(restore)}>
                  {changeLabel(restore, simple)}
                </Button>
              ) : null}
              {menu.length || work.work || canPreview ? (
                <Menu
                  label={t`More actions`}
                  align="end"
                  trigger={
                    <Button
                      ref={work.menu}
                      size="icon"
                      variant="ghost"
                      aria-label={t`More actions`}
                      touch
                    >
                      <Ellipsis size={18} aria-hidden />
                    </Button>
                  }
                >
                  {canPreview ? (
                    <MenuAction onSelect={() => setDryRun(true)}>
                      <Trans>Dry run</Trans>
                    </MenuAction>
                  ) : null}
                  {failure ? null : work.work}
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
          }
          actions={
            canAskAgent ? (
              <EditWithAgent pending={edit.isPending} onEdit={() => edit.mutate()} />
            ) : null
          }
        >
          {/* Below the title and its buttons, so the text has the page's full width on a phone. */}
          <div className="-mt-4 flex flex-wrap items-start gap-x-3 gap-y-1 text-sm text-muted-foreground sm:flex-nowrap">
            <StateBadge state={state} />
            {overview.description ? (
              <p dir="auto" className="min-w-0 max-w-[720px] wrap-anywhere">
                {overview.description}
              </p>
            ) : null}
          </div>
          {failure}
          {pausing ? (
            <PauseDialog
              name={name}
              overview={overview}
              focus={focus}
              onClose={() => setPausing(false)}
              onConfirm={setPaused}
            />
          ) : null}
          {changes.confirmation}
          {changes.feedback}
          {work.feedback}
          {pauseDirectly.error ? (
            <Notice error>{<OperationFailure error={pauseDirectly.error} />}</Notice>
          ) : null}
          {edit.error ? <Notice error>{<OperationFailure error={edit.error} />}</Notice> : null}
          {plan?.operatorPauses?.map((pause) => (
            <Notice key={pause.at} announce={false}>
              <Trans>An operator paused this automation on</Trans>{' '}
              {formatFor(i18n).timestamp(new Date(pause.at))}. {pause.reason}
            </Notice>
          ))}
          {paused ? <PausedStrip overview={overview} focus={focus} fix={fixWithAgent} /> : null}
          {paused && plan?.heldInboundCalls ? (
            <Notice announce={false}>{copy.heldCalls(plan.heldInboundCalls)}</Notice>
          ) : null}
          {blocked.length ? (
            <Strip
              title={
                blocked.length === 1
                  ? t`A start rule is blocked`
                  : t`${blocked.length} start rules are blocked`
              }
              text={blockedText(blocked[0]?.blockedCode, i18n)}
            >
              {overview.pausedBy === 'failures' ? null : fixWithAgent}
            </Strip>
          ) : null}
          {agent && definition && !archived ? (
            <MemberWarnings data={agent} active={definition} />
          ) : null}
          {agentId
            ? proposals.map((proposal) => (
                <ProposalLink key={proposal.id} id={agentId} proposal={proposal} />
              ))
            : null}
          {draft && active ? (
            <Strip
              title={t`Changes to approve`}
              text={versionChangeText(
                active,
                draft,
                { noun: sendNoun(active.grantCeiling), focus, live },
                i18n,
              )}
            >
              {changes.details?.setupRequestId ? (
                <Link
                  className={buttonLinkClass}
                  to="/automations/decide/$requestId"
                  params={{ requestId: changes.details.setupRequestId }}
                  search={{}}
                >
                  <Trans>Review changes</Trans>
                </Link>
              ) : draft.reviewDraftId ? (
                <Link
                  className={buttonLinkClass}
                  to="/automations/decide/$requestId"
                  params={{ requestId: draft.reviewDraftId }}
                  search={{ kind: 'job' }}
                >
                  <Trans>Review changes</Trans>
                </Link>
              ) : (
                <Link
                  className={buttonLinkClass}
                  to="/jobs/plans/$planId"
                  params={{ planId: draft.planId }}
                  search={{ version: draft.id }}
                >
                  <Trans>Review changes</Trans>
                </Link>
              )}
            </Strip>
          ) : null}
          {dryRun && active ? (
            <JobPreview key={active.id} version={active} onClose={() => setDryRun(false)} />
          ) : null}
          {stats.error && !notAllowed(stats.error) ? (
            <QueryError
              error={stats.error}
              title={t`Couldn’t load the counts`}
              retry={() => void stats.refetch()}
              retrying={stats.isFetching}
            />
          ) : null}
          <Tabs
            label={t`Show`}
            value={tab}
            onChange={(next) => go({ tab: tabs.find(({ value }) => value === next)?.value })}
            items={tabs}
          />
          {tab === 'people' && plan && active ? (
            <>
              {map}
              <AutomationPeople
                overview={overview}
                plan={plan}
                active={active}
                stats={stats.data}
                focus={focus}
                show={search.show === 'ended' ? 'ended' : 'live'}
                setShow={(show) => go({ tab, ...(show === 'ended' && { show }) })}
              />
            </>
          ) : tab === 'conversations' ? (
            <>
              {people && overview.follows ? null : map}
              <AutomationConversations
                key={search.channel ?? 'all'}
                overview={overview}
                channel={search.channel}
                onChannel={(channel) => go({ tab, ...(channel && { channel }) })}
              />
            </>
          ) : (
            <AutomationSetupTab
              section={search.section}
              onSection={(section) => go({ tab: 'setup', ...(section && { section }) })}
              overview={overview}
              agent={agent}
              definition={definition}
              plan={plan}
              active={active}
              focus={focus}
              changes={changes}
              editable={!failure && !archived}
              refresh={refresh}
            />
          )}
        </Page>
      </div>
      {chatId ? (
        <aside
          aria-label={t`${name} chat`}
          className="fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:sticky md:top-0 md:h-screen md:w-[420px] md:shrink-0"
        >
          <div className="flex justify-end border-b border-border p-2">
            <Button onClick={() => setChatId(undefined)} touch>
              <Trans>Close chat</Trans>
            </Button>
          </div>
          {recentNote ? (
            <p
              dir="auto"
              className="max-h-24 overflow-auto px-3 py-2 text-sm text-muted-foreground"
            >
              {recentNote}
            </p>
          ) : null}
          <div className="min-h-0 flex-1 overflow-hidden [--page-height:100%]">
            <ChatThread id={chatId} panelTitle={name} />
          </div>
        </aside>
      ) : null}
    </div>
  );
}

function StateBadge({ state }: { state: AutomationOverview['state'] }) {
  const { t } = useLingui();
  const simple = useSimple();
  if (state === 'on') return <Badge tone="success">{t`On`}</Badge>;
  if (state === 'paused') return <Badge tone="pending">{t`Paused`}</Badge>;
  if (state === 'draft') return <Badge>{t`Draft`}</Badge>;
  return <Badge>{simple ? t`Off` : t`Archived`}</Badge>;
}

/** Why it is paused, and what waits. */
function PausedStrip({
  overview,
  focus,
  fix,
}: {
  overview: AutomationOverview;
  focus: ReturnType<typeof focusWords>;
  fix: ReactNode;
}) {
  const { t } = useLingui();
  const answers =
    overview.stillAnswers && overview.channels.some(({ answers, on }) => answers && on);
  if (overview.pausedBy === 'failures')
    return (
      <Strip
        title={t`It failed five times in a row, so it paused itself`}
        text={
          answers
            ? t`It still answers people who get in touch. Everything else waits until this is fixed.`
            : fix
              ? t`The agent can find the cause. When the fix applies, the automation resumes.`
              : t`Ask an editor to fix it. When the fix applies, the automation resumes.`
        }
      >
        {fix}
      </Strip>
    );
  if (overview.pausedBy === 'problem')
    return (
      <Strip
        title={t`Something it needs changed, so it stopped`}
        text={t`An account, a tool or the workspace’s records changed. Review the proposed change, or connect the account again.`}
      >
        {fix}
      </Strip>
    );
  const waiting = overview.jobs.active;
  return (
    <Strip
      title={t`Paused`}
      text={
        answers
          ? t`It still answers people who get in touch. Everything else waits until you resume.`
          : waiting && overview.follows
            ? t`It contacts nobody and answers nobody until you resume. Waiting: ${countFocus(focus, waiting)}.`
            : t`It does nothing until you resume.`
      }
    />
  );
}
