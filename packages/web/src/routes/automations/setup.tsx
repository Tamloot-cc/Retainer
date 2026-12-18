import type { AutomationStatus } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Loading, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { BuildPreview } from '../builds/preview.js';
import { buttonLinkClass, Decide, DecisionCard, DoneStrip, linkClass } from '../jobs/decision.js';
import { StoredJobDraftCard } from '../jobs/draft-review.js';
import { useJobWords, useRefreshJobs } from '../jobs/model.js';
import { count, dryRunText } from '../jobs/plain.js';
import { VoiceDecisionCard } from '../voice-agents/decision-card.js';
import { missingVoiceOwners } from '../voice-agents/preview.js';
import { AutomationChangeCard } from './change.js';
import { AutomationLink, ContinueAutomation } from './page.js';

export function AutomationDecisionPage() {
  const { requestId } = useParams({ from: '/automations/decide/$requestId' });
  return (
    // The title sits in the card's own column, so the page shows none of its own.
    <Page title="Decision" titleInHeader breadcrumbs={<AutomationBreadcrumbs current="Decision" />}>
      <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5">
        <h1 className="text-xl font-semibold tracking-tight">Automation decision</h1>
        <AutomationSetup key={requestId} requestId={requestId} standalone />
      </div>
    </Page>
  );
}

export function AutomationSetup({
  requestId,
  inline = false,
  standalone = false,
  redirectDecision = false,
}: {
  requestId: string;
  /** In the automation's own chat. */
  inline?: boolean;
  /** On the decision page, away from the automation itself. */
  standalone?: boolean;
  redirectDecision?: boolean;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const query = useQuery({
    queryKey: [session.workspace.id, 'automations', 'decision', requestId],
    queryFn: ({ signal }) => api.getAutomationStatus(requestId, signal),
    refetchInterval: ({ state }) => (state.data && !state.data.complete ? 1500 : false),
    retry: false,
  });
  const refresh = useRefreshJobs();
  useEffect(() => {
    if (query.data?.applied) {
      void refresh();
      void client.invalidateQueries({ queryKey: [session.workspace.id, 'voice-agents'] });
    }
  }, [query.data?.applied, refresh, client, session.workspace.id]);
  useEffect(() => {
    if (redirectDecision && query.data?.needsDecision)
      void navigate({ to: '/automations/decide/$requestId', params: { requestId } });
  }, [redirectDecision, query.data?.needsDecision, navigate, requestId]);
  const undo = useMutation({
    mutationFn: () => api.undoAutomationChange(requestId),
    onSuccess: () =>
      Promise.all([
        refresh(),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'voice-agents'] }),
      ]),
  });
  const [deciding, setDeciding] = useState<string>();
  const decidable = redirectDecision ? undefined : jobDecision(query.data);
  if (decidable && decidable !== deciding) setDeciding(decidable);
  if (query.error) return <Notice error>{query.error.message}</Notice>;
  if (!query.data) return <Loading>Checking automation…</Loading>;
  const result = query.data;
  if (redirectDecision && result.needsDecision) return <Loading>Opening decision…</Loading>;
  // A draft's card stays through the decision made on it, with what it did and its Undo.
  if (deciding) return <JobDecision result={result} draftId={deciding} inline={inline} />;
  if (
    result.change &&
    (result.change.action === 'delete' ||
      (result.change.action === 'remove_follow_up' && !result.undo))
  )
    return <AutomationChangeCard key={result.revision} setup={result} review={result.change} />;
  const ref = result.steps.find((step) => step.ref)?.ref ?? result.target;
  const onward =
    (inline || standalone) && ref ? (
      <AutomationLink target={ref} className={linkClass}>
        {ref.kind === 'voice_agent' ? 'Open phone agent' : 'Open automation'}
      </AutomationLink>
    ) : null;
  if (result.applied || undo.isSuccess) {
    const undone = undo.isSuccess || result.undone;
    return (
      <section aria-label="Automation change applied">
        <DoneStrip
          after={onward}
          undo={
            result.undo && !undone
              ? { run: () => undo.mutate(), pending: undo.isPending, error: undo.error }
              : undefined
          }
        >
          <strong className="font-semibold">{undone ? 'Undone' : 'Applied'}</strong> ·{' '}
          <bdi>{result.note ?? result.title}</bdi>
        </DoneStrip>
      </section>
    );
  }
  if (result.change)
    return <AutomationChangeCard key={result.revision} setup={result} review={result.change} />;
  const voice = result.steps.find(
    (step) => step.kind === 'voice_agent' && step.state === 'waiting_for_review',
  );
  if (voice?.draftId)
    return (
      <BuildPreview
        draftId={voice.draftId}
        feature="voice_agent"
        title={result.title}
        journey
        onPublished={
          result.jobSetup
            ? undefined
            : (id) =>
                void navigate({
                  to: '/voice-agents/$id',
                  params: { id },
                  state: { automationChatId: result.chatId },
                })
        }
      />
    );
  const voiceProposal = result.steps.find(
    (step) => step.kind === 'voice_agent' && step.state === 'waiting_for_publication',
  );
  if (voiceProposal?.ref && voiceProposal.proposalId)
    return <VoiceAccessDecision id={voiceProposal.ref.id} proposalId={voiceProposal.proposalId} />;
  return <SetupProgress result={result} requestId={requestId} inline={inline} onward={onward} />;
}

/** A setup with nothing to decide yet: what it waits for, in words, and where to continue. */
function SetupProgress({
  result,
  requestId,
  inline,
  onward,
}: {
  result: AutomationStatus;
  requestId: string;
  inline: boolean;
  onward: ReactNode;
}) {
  const { session } = useWorkspace();
  const has = (state: string) => result.steps.some((step) => step.state === state);
  const own = result.ownerId === session.actor.id;
  const name = result.title;
  const problems = [...new Set(result.steps.flatMap((step) => step.problems ?? []))];
  const start = result.decisions.find(({ kind }) => kind === 'start');
  const [title, text, resume] = has('cancelled')
    ? [`${name} was declined`, 'Nothing changed.', false]
    : result.complete
      ? [`${name} is set up`, 'There is nothing left to decide.', false]
      : result.waitingFor
        ? [
            `Waiting for ${result.waitingFor.name}`,
            `${result.waitingFor.name} must allow it to use their account.`,
            false,
          ]
        : start
          ? [`${name} is ready to start`, 'Check who it starts for, then start it.', false]
          : has('checking')
            ? [`Checking ${name}`, 'This takes a few seconds.', false]
            : has('expired')
              ? [`${name} is out of date`, 'Ask the agent to prepare it again.', true]
              : has('waiting_for_line')
                ? [
                    `${name} isn’t ready yet`,
                    'It needs a phone number or web link before it can start after calls.',
                    true,
                  ]
                : [
                    `${name} isn’t ready yet`,
                    inline
                      ? 'The agent hasn’t finished setting it up. Tell it here what is missing.'
                      : own
                        ? 'The agent stopped before it finished setting it up. Its chat has what was said so far; continue there.'
                        : 'The person who started it can finish it in its chat.',
                    true,
                  ];
  const decision = start?.url ?? start?.path;
  return (
    <DecisionCard
      title={title}
      text={
        <p role="status" className="text-muted-foreground">
          {text}
        </p>
      }
      actions={
        resume && own && !inline ? (
          <ContinueAutomation requestId={requestId} variant="primary">
            Continue in its chat
          </ContinueAutomation>
        ) : decision ? (
          <a href={decision} className={buttonLinkClass}>
            Review
          </a>
        ) : result.complete ? (
          onward
        ) : null
      }
    >
      {problems.length ? (
        <Notice error>
          <ul className="list-disc space-y-1 ps-5 wrap-anywhere">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
    </DecisionCard>
  );
}

function JobDecision({
  result,
  draftId,
  inline,
}: {
  result: AutomationStatus;
  draftId: string;
  inline: boolean;
}) {
  const navigate = useNavigate();
  const { tools } = useJobWords();
  const { preview } = result;
  const planId = result.steps.find(({ kind }) => kind === 'job')?.ref?.id;
  const reports = preview?.reports ?? (preview?.report ? [preview.report] : []);
  const running =
    preview?.state === 'queued' ||
    reports.some(({ status }) => status === 'queued' || status === 'running');
  const tried = !preview ? null : running ? (
    'Trying it now…'
  ) : reports.length ? (
    <>
      On {count(reports.length, 'sample')}:{' '}
      {[...new Set(reports.map((report) => dryRunText(report, tools)))].join(' ')}
    </>
  ) : preview.state === 'skipped' ? (
    'Nothing here to try it on yet.'
  ) : (
    'The dry run didn’t finish.'
  );
  return (
    <StoredJobDraftCard
      draftId={draftId}
      newTab={inline}
      blocked={running}
      // A chat that made an automation goes on beside the live automation.
      onTurnedOn={
        inline && planId
          ? () =>
              void navigate({
                to: '/jobs/plans/$planId',
                params: { planId },
                search: {},
                state: { automationChatId: result.chatId },
              })
          : undefined
      }
      {...(tried && { tried: <span role="status">{tried}</span> })}
    />
  );
}

/** The job draft a setup asks about now: its access, turning it on, or starting it. */
function jobDecision(result: AutomationStatus | undefined) {
  if (!result || result.change || result.applied) return undefined;
  const voiceFirst = result.steps.some(
    ({ kind, state }) =>
      kind === 'voice_agent' &&
      (state === 'waiting_for_review' || state === 'waiting_for_publication'),
  );
  const step = result.steps.find(({ kind }) => kind === 'job');
  if (!step?.draftId) return undefined;
  if (step.state === 'needs_approval' || step.state === 'needs_consent') return step.draftId;
  return step.state === 'needs_start' && !voiceFirst ? step.draftId : undefined;
}

function VoiceAccessDecision({ id, proposalId }: { id: string; proposalId: string }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [session.workspace.id, 'voice-agents', id],
    queryFn: ({ signal }) => api.voiceAgent(id, signal),
  });
  const proposal = query.data?.proposals.find((p) => p.id === proposalId);
  const review = proposal?.review;
  const decide = useMutation({
    mutationFn: (action: 'allow' | 'decline' | 'request' | 'publish') =>
      action === 'publish'
        ? api.publishVoiceAgent(
            id,
            proposalId,
            review?.accessDigest ?? undefined,
            review?.impactDigest ?? undefined,
          )
        : api.decideVoiceAccess(id, proposalId, action, review?.accessDigest ?? undefined),
    onSuccess: () => client.invalidateQueries({ queryKey: [session.workspace.id] }),
  });
  if (query.error) return <Notice error>{query.error.message}</Notice>;
  if (!query.data) return <Loading>Loading the decision…</Loading>;
  if (!proposal || !review)
    return <DoneStrip>This change is no longer open. Ask the agent to prepare it again.</DoneStrip>;
  const own = review.canDecideAccess;
  const { otherOwners, ownAccess } = missingVoiceOwners(review, session.actor);
  const others = otherOwners.map((owner) => owner.name).join(', ');
  return (
    <VoiceDecisionCard
      definition={proposal.definition}
      review={review}
      edit={!!proposal.base_version_id}
      access={own ? 'own' : review.requested ? 'waiting' : others ? 'ask' : null}
      others={others}
      uses={ownAccess && !own ? 'Your connected account' : undefined}
      error={decide.error}
      primary={
        own ? (
          <Decide disabled={decide.isPending} onClick={() => decide.mutate('allow')}>
            Allow
          </Decide>
        ) : review.canPublish && !review.declinedOwners.length && !(others && review.requested) ? (
          <Decide
            disabled={decide.isPending}
            onClick={() => decide.mutate(others ? 'request' : 'publish')}
          >
            {others
              ? `Ask ${others} for access`
              : proposal.base_version_id
                ? 'Apply changes'
                : 'Turn on'}
          </Decide>
        ) : null
      }
      secondary={
        own ? (
          <Button touch disabled={decide.isPending} onClick={() => decide.mutate('decline')}>
            Decline
          </Button>
        ) : null
      }
      details={
        <Link
          className={linkClass}
          to="/voice-agents/$id"
          params={{ id }}
          search={{ proposal: proposalId }}
        >
          Details
        </Link>
      }
    />
  );
}
