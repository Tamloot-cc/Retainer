import { Trans, useLingui } from '@lingui/react/macro';
import type { VoiceAgentDetail } from '@retainer/sdk';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, Navigate, useLocation, useParams, useSearch } from '@tanstack/react-router';
import { Ellipsis } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Badge, Button, Loading, Menu, MenuAction, Muted, Notice, Page } from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { ChatThread } from '../agent/chat.js';
import { decisionLink } from '../automations/decision-link.js';
import { OperationFailure } from '../automations/failure.js';
import { useAutomationChanges, useChangeLabel } from '../automations/manage.js';
import { BuildProblems } from '../builds/preview.js';
import { useSimple } from '../developer.js';
import { buttonLinkClass, DoneStrip, linkClass, Strip } from '../jobs/decision.js';
import { Group } from '../jobs/how.js';
import { QueryError } from '../state.js';
import { ListedMembers } from './listed-members.js';
import { CustomerPreview, VoiceDefinition, voiceAgentsKey, voiceBlockerText } from './preview.js';

type Proposal = VoiceAgentDetail['proposals'][number];

/**
 * An agent that was never turned on, or one proposed change to it. Once it is
 * on it is an automation like any other, and opens on the automation's page.
 */
export function VoiceAgentPage() {
  const { t } = useLingui();
  const { id } = useParams({ from: '/voice-agents/$id' });
  const { proposal: selected } = useSearch({ from: '/voice-agents/$id' });
  const { session } = useWorkspace();
  const state = useLocation({ select: (location) => location.state });
  const query = useQuery({
    queryKey: [...voiceAgentsKey(session.workspace.id), id],
    queryFn: (context) => readWithStaleData(context, () => api.voiceAgent(id, context.signal)),
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const failure = query.error ? (
    <QueryError
      error={query.error}
      title={data ? t`Couldn’t refresh this automation` : t`Couldn’t load this automation`}
      stale={data ? t`Showing what was last loaded.` : undefined}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : null;
  if (!data)
    return (
      <Page title={t`Automation`} breadcrumbs={<AutomationBreadcrumbs current={t`Automation`} />}>
        {failure ?? (
          <Loading>
            <Trans>Loading automation…</Trans>
          </Loading>
        )}
      </Page>
    );
  if (data.agent.active_version_id && !selected)
    return <Navigate to="/automations/$id" params={{ id }} state={state} replace />;
  return <DraftAgent id={id} data={data} selected={selected} failure={failure} />;
}

function DraftAgent({
  id,
  data,
  selected,
  failure,
}: {
  id: string;
  data: VoiceAgentDetail;
  selected: string | undefined;
  failure: ReactNode;
}) {
  const { t } = useLingui();
  const simple = useSimple();
  const { session } = useWorkspace();
  const changeLabel = useChangeLabel();
  const changes = useAutomationChanges({ kind: 'voice_agent', id });
  const initialChat = useLocation({ select: (location) => location.state.automationChatId });
  const [chatId, setChatId] = useState(initialChat);
  const edit = useMutation({
    mutationFn: () => api.voiceAutomationChat(id),
    onSuccess: (chat) => setChatId(chat.id),
  });
  const { agent, proposals } = data;
  const { name } = agent;
  const active = !!agent.active_version_id;
  const archived = agent.pause_reason === 'archived';
  const current = proposals.filter(
    (p) => p.base_version_id === undefined || p.base_version_id === agent.active_version_id,
  );
  const shown = selected ? current.filter((proposal) => proposal.id === selected) : current;
  const menu = failure
    ? []
    : changes.controls.filter(
        ({ component, action }) =>
          component.kind === 'voice_agent' &&
          ['archive', 'delete', 'restore_archive'].includes(action),
      );
  return (
    <div className="flex min-w-0">
      <div className="min-w-0 flex-1">
        <Page
          title={<bdi>{name}</bdi>}
          breadcrumbs={<AutomationBreadcrumbs current={name} />}
          description={
            archived ? (
              <Badge>{simple ? t`Off` : t`Archived`}</Badge>
            ) : active ? undefined : (
              <Badge>
                <Trans>Draft</Trans>
              </Badge>
            )
          }
          titleActions={
            menu.length ? (
              <Menu
                label={t`More actions`}
                align="end"
                trigger={
                  <Button size="icon" variant="ghost" aria-label={t`More actions`} touch>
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
          {changes.feedback}
          {edit.error ? <Notice error>{<OperationFailure error={edit.error} />}</Notice> : null}
          {selected && !shown.length ? (
            <DoneStrip>
              <Trans>This change is already decided, or is out of date.</Trans>{' '}
              <Link className={linkClass} to="/automations/$id" params={{ id }}>
                <Trans>Open the automation</Trans>
              </Link>
            </DoneStrip>
          ) : null}
          {!selected && !shown.length ? (
            <Muted>
              <Trans>Nothing is set up yet. Ask the agent to continue.</Trans>
            </Muted>
          ) : null}
          {shown.map((proposal) => (
            <ProposalReview
              key={proposal.id}
              id={id}
              data={data}
              proposal={proposal}
              edit={active}
              changeable={!failure && !archived && !proposal.automationRequestId}
            />
          ))}
        </Page>
      </div>
      {chatId ? (
        <aside
          aria-label={t`${name} chat`}
          className="fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:sticky md:top-0 md:h-screen md:w-[420px] md:shrink-0"
        >
          <div className="flex justify-end border-b border-border p-2">
            <Button touch onClick={() => setChatId(undefined)}>
              <Trans>Close chat</Trans>
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden [--page-height:100%]">
            <ChatThread id={chatId} panelTitle={name} />
          </div>
        </aside>
      ) : null}
    </div>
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
