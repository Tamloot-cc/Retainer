import { Trans, useLingui } from '@lingui/react/macro';
import type { AutomationRef, AutomationStatus } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import { Button, Loading, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { BuildPreview } from '../builds/preview.js';
import {
  buttonLinkClass,
  Decide,
  DecisionCard,
  DoneStrip,
  linkClass,
  ProblemList,
} from '../jobs/decision.js';
import { StoredJobDraftCard, useDraft } from '../jobs/draft-review.js';
import { useJobWords, useRefreshJobs } from '../jobs/model.js';
import { count, dryRunText, versionRows } from '../jobs/plain.js';
import { VoiceDecisionButtons, VoiceDecisionCard } from '../voice-agents/decision-card.js';
import { missingVoiceOwners, voiceAgentsKey } from '../voice-agents/preview.js';
import { AutomationChangeCard } from './change.js';
import { OperationFailure } from './failure.js';
import { useAutomationChanges, useChangeLabel } from './manage.js';
import { AutomationLink, ContinueAutomation } from './page.js';

export function AutomationDecisionPage() {
  const { t } = useLingui();
  const { requestId } = useParams({ from: '/automations/decide/$requestId' });
  const { kind, proposal } = useSearch({ from: '/automations/decide/$requestId' });
  return (
    // The title sits in the card's own column, so the page shows none of its own.
    <Page
      title={t`Decision`}
      titleInHeader
      breadcrumbs={<AutomationBreadcrumbs current="Decision" />}
    >
      <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5">
        <h1 className="text-xl font-semibold tracking-tight">
          <Trans>Automation decision</Trans>
        </h1>
        {kind === 'job' ? (
          <StandaloneJobDecision key={requestId} draftId={requestId} />
        ) : kind === 'voice' && proposal ? (
          <VoiceAccessDecision key={proposal} id={requestId} proposalId={proposal} legacy />
        ) : kind === 'build' ? (
          <BuildPreview key={requestId} draftId={requestId} feature="voice_agent" />
        ) : (
          <AutomationSetup key={requestId} requestId={requestId} standalone />
        )}
      </div>
    </Page>
  );
}

/** Old draft links still reach the same card; a journey draft delegates
 * to its request rather than a second independent decision. */
function StandaloneJobDecision({ draftId }: { draftId: string }) {
  const query = useDraft(draftId);
  if (query.error) return <Notice error>{<OperationFailure error={query.error} read />}</Notice>;
  if (!query.data)
    return (
      <Loading>
        <Trans>Loading decision…</Trans>
      </Loading>
    );
  const requestId = query.data.automationRequestId;
  return requestId ? (
    <AutomationSetup requestId={requestId} standalone />
  ) : (
    <StoredJobDraftCard draftId={draftId} />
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
  const { t } = useLingui();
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
      void client.invalidateQueries({ queryKey: voiceAgentsKey(session.workspace.id) });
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
        client.invalidateQueries({ queryKey: voiceAgentsKey(session.workspace.id) }),
      ]),
  });
  const [deciding, setDeciding] = useState<string>();
  const decidable = redirectDecision ? undefined : jobDecision(query.data);
  if (decidable && decidable !== deciding) setDeciding(decidable);
  if (query.error) return <Notice error>{<OperationFailure error={query.error} read />}</Notice>;
  if (!query.data)
    return (
      <Loading>
        <Trans>Checking automation…</Trans>
      </Loading>
    );
  const result = query.data;
  if (redirectDecision && result.needsDecision)
    return (
      <Loading>
        <Trans>Opening decision…</Trans>
      </Loading>
    );
  // A draft's card stays through the decision made on it, with what it did and its Undo.
  if (deciding && !result.problem && !combinedOpen(result))
    return <JobDecision result={result} draftId={deciding} inline={inline} />;
  if (
    result.change &&
    (result.change.action === 'delete' ||
      (result.change.action === 'remove_follow_up' && !result.undo))
  )
    return <AutomationChangeCard key={result.revision} setup={result} review={result.change} />;
  const ref = result.steps.find((step) => step.ref)?.ref ?? result.target;
  const onward =
    (inline || standalone) && ref ? (
      <AutomationLink
        target={ref}
        className={linkClass}
        chatId={inline ? result.chatId : undefined}
      >
        {ref.kind === 'voice_agent' ? t`Open phone agent` : t`Open automation`}
      </AutomationLink>
    ) : null;
  if (result.goingLive || result.problem || typeof result.waitingFor === 'string')
    return <SetupProgress result={result} requestId={requestId} inline={inline} onward={onward} />;
  if (result.applied || undo.isSuccess) {
    const undone = undo.isSuccess || result.undone;
    const number = result.movedNumber && isolate(result.movedNumber.number);
    const from = result.movedNumber && isolate(result.movedNumber.from.name);
    const live = !result.change && !undone;
    const paused = live && result.steps.some(({ state }) => state === 'paused');
    const turnedOn = live && result.intent !== 'edit' && result.intent !== 'restore';
    return (
      <section aria-label={t`Automation change applied`}>
        <DoneStrip
          after={
            <>
              {live && ref ? <PauseAutomation target={ref} /> : null}
              {onward}
            </>
          }
          undo={
            result.undo && !undone
              ? { run: () => undo.mutate(), pending: undo.isPending, error: undo.error }
              : undefined
          }
        >
          <strong className="font-semibold">
            {undone ? t`Undone` : paused ? t`Paused` : turnedOn ? t`On` : t`Applied`}
          </strong>{' '}
          · <bdi>{result.note ?? result.title}</bdi>
          {number && from && !undone ? (
            <span className="block text-muted-foreground">
              <Trans>
                It now answers {number}, which {from} answered before. Undo gives it back.
              </Trans>
            </span>
          ) : null}
        </DoneStrip>
      </section>
    );
  }
  if (result.change)
    return <AutomationChangeCard key={result.revision} setup={result} review={result.change} />;
  if (combinedOpen(result)) {
    const voice = result.steps.find((step) => step.kind === 'voice_agent');
    const job = result.steps.find((step) => step.kind === 'job');
    if (voice?.ref && voice.proposalId && job?.draftId)
      return (
        <CombinedDecision
          result={result}
          voiceId={voice.ref.id}
          proposalId={voice.proposalId}
          draftId={job.draftId}
          inline={inline}
        />
      );
  }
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

/** Pause, right where the person learns that something went live. */
function PauseAutomation({ target }: { target: AutomationRef }) {
  const changes = useAutomationChanges(target);
  const pause = changes.controls.find(({ action }) => action === 'pause');
  const label = useChangeLabel();
  return (
    <>
      {pause ? (
        <button
          type="button"
          className={linkClass}
          disabled={changes.pending}
          onClick={() => changes.run(pause)}
        >
          {label(pause)}
        </button>
      ) : null}
      {changes.confirmation}
      {changes.failure ? <div className="basis-full">{changes.failure}</div> : null}
    </>
  );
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
  const { t } = useLingui();
  const { session } = useWorkspace();
  const has = (state: string) => result.steps.some((step) => step.state === state);
  const own = result.ownerId === session.actor.id;
  const name = isolate(result.title);
  const problems = [...new Set(result.steps.flatMap((step) => step.problems ?? []))];
  const start = result.decisions.find(({ kind }) => kind === 'start');
  const [title, text, resume] = has('cancelled')
    ? [t`${name} was declined`, t`Nothing changed.`, false]
    : result.complete
      ? [t`${name} is set up`, t`There is nothing left to decide.`, false]
      : result.waitingFor === 'phone_number'
        ? [
            t`${name} needs a phone number`,
            t`This workspace has no free phone number. The phone agent can still get a web link.`,
            true,
          ]
        : result.waitingFor === 'admin'
          ? [
              t`${name} is waiting for an Admin`,
              t`An Admin must choose its phone number, on the phone agent’s page. Then it finishes by itself.`,
              false,
            ]
          : result.waitingFor
            ? [
                t`Waiting for ${isolate(result.waitingFor.name)}`,
                t`${isolate(result.waitingFor.name)} must allow it to use their account.`,
                false,
              ]
            : result.goingLive
              ? [
                  t`Turning on ${name}`,
                  t`Retainer checks it first, then turns it on. You don’t need to do anything.`,
                  false,
                ]
              : result.problem
                ? [t`${name} isn’t on`, result.problem.message, true]
                : start
                  ? [
                      t`${name} is ready to start`,
                      t`Check who it starts for, then start it.`,
                      false,
                    ]
                  : has('checking')
                    ? [t`Checking ${name}`, t`This takes a few seconds.`, false]
                    : has('expired')
                      ? [t`${name} is out of date`, t`Ask the agent to prepare it again.`, true]
                      : has('waiting_for_line')
                        ? [
                            t`${name} isn’t ready yet`,
                            t`It needs a phone number or web link before it can start after calls.`,
                            true,
                          ]
                        : [
                            t`${name} isn’t ready yet`,
                            inline
                              ? t`The agent hasn’t finished setting it up. Tell it here what is missing.`
                              : own
                                ? t`The agent stopped before it finished setting it up. Its chat has what was said so far; continue there.`
                                : t`The person who started it can finish it in its chat.`,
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
            <Trans>Continue in its chat</Trans>
          </ContinueAutomation>
        ) : decision ? (
          <a href={decision} className={buttonLinkClass}>
            <Trans>Review</Trans>
          </a>
        ) : result.complete ? (
          onward
        ) : null
      }
    >
      <ProblemList problems={problems} />
    </DecisionCard>
  );
}

/** What a setup's dry runs returned, and whether any is still going. */
function dryRuns(preview: AutomationStatus['preview']) {
  const reports = preview?.reports ?? (preview?.report ? [preview.report] : []);
  const running =
    preview?.state === 'queued' ||
    reports.some(({ status }) => status === 'queued' || status === 'running');
  return { reports, running };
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
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const { tools } = useJobWords();
  const { preview } = result;
  const planId = result.steps.find(({ kind }) => kind === 'job')?.ref?.id;
  const { reports, running } = dryRuns(preview);
  const tried = !preview ? null : running ? (
    'Trying it now…'
  ) : reports.length ? (
    <>
      <Trans>On</Trans> {count(reports.length, 'sample', i18n)}:{' '}
      {[...new Set(reports.map((report) => dryRunText(report, tools, i18n)))].join(' ')}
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

/** Whether both parts of a combined setup are still decided together. Trust can publish one first. */
const combinedOpen = (result: AutomationStatus) =>
  !!result.jobSetup?.combined &&
  !result.complete &&
  result.steps.some(
    ({ kind, state }) => kind === 'voice_agent' && state === 'waiting_for_publication',
  );

/** The job draft a setup asks about now: its access, turning it on, or starting it. */
function jobDecision(result: AutomationStatus | undefined) {
  // One that goes live by itself has nothing to decide on its way there.
  if (
    !result ||
    result.change ||
    result.applied ||
    result.goingLive ||
    result.problem ||
    typeof result.waitingFor === 'string' ||
    combinedOpen(result)
  )
    return undefined;
  const voiceFirst = result.steps.some(
    ({ kind, state }) =>
      kind === 'voice_agent' &&
      (state === 'waiting_for_review' || state === 'waiting_for_publication'),
  );
  const step = result.steps.find(({ kind }) => kind === 'job');
  if (!step?.draftId) return undefined;
  if (
    step.state === 'needs_approval' ||
    step.state === 'needs_consent' ||
    step.state === 'needs_activation'
  )
    return step.draftId;
  return step.state === 'needs_start' && !voiceFirst ? step.draftId : undefined;
}

function CombinedDecision({
  result,
  voiceId,
  proposalId,
  draftId,
  inline,
}: {
  result: AutomationStatus;
  voiceId: string;
  proposalId: string;
  draftId: string;
  inline: boolean;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const { objects, tools } = useJobWords();
  const voice = useQuery({
    queryKey: [...voiceAgentsKey(session.workspace.id), voiceId],
    queryFn: ({ signal }) => api.voiceAgent(voiceId, signal),
    refetchInterval: result.complete ? false : 1500,
  });
  const job = useDraft(draftId);
  const proposal = voice.data?.proposals.find((item) => item.id === proposalId);
  const review = proposal?.review;
  const draft = job.data;
  const publish = useMutation({
    mutationFn: (decision: 'approve' | 'decline') =>
      api.decideAutomationSetup(result.requestId, {
        decision,
        expectedRevision: result.revision,
        idempotencyKey: crypto.randomUUID(),
        voiceAccess: review?.accessDigest ?? null,
        voiceImpact: review?.impactDigest ?? null,
        jobAccess: draft?.version.consent?.bindingDigest ?? null,
      }),
    onSuccess: async (status) => {
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
      if (status.applied && inline)
        void navigate({
          to: '/voice-agents/$id',
          params: { id: voiceId },
          state: { automationChatId: result.chatId },
        });
    },
  });
  if (voice.error || job.error)
    return <Notice error>{<OperationFailure error={voice.error ?? job.error} read />}</Notice>;
  if (!voice.data || !draft)
    return (
      <Loading>
        <Trans>Checking phone agent and after-call work…</Trans>
      </Loading>
    );
  if (!proposal)
    return (
      <DoneStrip>
        <Trans>This setup is no longer open.</Trans>
      </DoneStrip>
    );
  const { version } = draft;
  const { ownAccess } = missingVoiceOwners(review, session.actor);
  const own = result.ownerId === session.actor.id;
  const ready =
    own &&
    !!result.needsDecision &&
    draft.canApprove &&
    draft.validation.status === 'valid' &&
    !!review?.actions.publish.ok &&
    !!version.consent?.bindingDigest;
  const preview = result.preview;
  const { reports, running } = dryRuns(preview);
  return (
    <VoiceDecisionCard
      definition={proposal.definition}
      review={review}
      edit={false}
      access={null}
      others=""
      uses={ownAccess ? t`Your connected account` : undefined}
      error={publish.error}
      afterCallRows={[
        {
          label: t`After each answered call`,
          value: <bdi>{version.description ?? version.goal}</bdi>,
        },
        ...versionRows(
          version,
          {
            objects,
            tools,
            focus: { one: 'contact', many: 'contacts', title: t`Contacts` },
            member: draft.member.name,
            accounts: draft.accounts,
          },
          i18n,
        )
          .filter((row) => row.group === 'can')
          .map((row) => ({
            label:
              row.key === 'acts' ? t`After-call account` : t`After-call ${row.label.toLowerCase()}`,
            value: row.lines.join(' '),
          })),
        ...(preview
          ? [
              {
                label: t`Tried`,
                value: running ? (
                  'Trying it now…'
                ) : (
                  <span role="status">
                    {reports.length
                      ? reports.map((report) => dryRunText(report, tools, i18n)).join(' ')
                      : preview.explanation}
                  </span>
                ),
              },
            ]
          : []),
      ]}
      primary={
        own ? (
          <Decide disabled={!ready || publish.isPending} onClick={() => publish.mutate('approve')}>
            <Trans>Turn on both</Trans>
          </Decide>
        ) : null
      }
      secondary={
        own ? (
          <Button touch disabled={publish.isPending} onClick={() => publish.mutate('decline')}>
            <Trans>Decline</Trans>
          </Button>
        ) : null
      }
      details={
        <Link
          className={linkClass}
          to="/voice-agents/$id"
          params={{ id: voiceId }}
          search={{ proposal: proposalId }}
          target={inline ? '_blank' : undefined}
        >
          <Trans>Details</Trans>
        </Link>
      }
    >
      {!ready ? <p role="status">{result.next}</p> : null}
      <ProblemList problems={draft.validation.problems} />
    </VoiceDecisionCard>
  );
}

function VoiceAccessDecision({
  id,
  proposalId,
  legacy = false,
}: {
  id: string;
  proposalId: string;
  legacy?: boolean;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...voiceAgentsKey(session.workspace.id), id],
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
  if (query.error) return <Notice error>{<OperationFailure error={query.error} read />}</Notice>;
  if (!query.data)
    return (
      <Loading>
        <Trans>Loading the decision…</Trans>
      </Loading>
    );
  if (decide.isSuccess && decide.variables === 'publish')
    return (
      <DoneStrip
        after={
          <Link className={linkClass} to="/voice-agents/$id" params={{ id }} search={{}}>
            <Trans>Open phone agent</Trans>
          </Link>
        }
      >
        <Trans>Applied. The phone agent is live.</Trans>
      </DoneStrip>
    );
  if (!proposal || !review)
    return (
      <DoneStrip>
        <Trans>This change is no longer open. Ask the agent to prepare it again.</Trans>
      </DoneStrip>
    );
  if (legacy && review.requestId)
    return <AutomationSetup requestId={review.requestId} standalone />;
  const own = review.actions.allow.ok;
  const { otherOwners, ownAccess } = missingVoiceOwners(review, session.actor);
  const others = otherOwners.map((owner) => owner.name).join(', ');
  return (
    <VoiceDecisionCard
      definition={proposal.definition}
      review={review}
      edit={!!proposal.base_version_id}
      access={own ? 'own' : review.requested ? 'waiting' : others ? 'ask' : null}
      others={others}
      uses={ownAccess && !own ? t`Your connected account` : undefined}
      error={decide.error}
      primary={
        <VoiceDecisionButtons
          review={review}
          edit={!!proposal.base_version_id}
          others={others}
          busy={decide.isPending}
          reviewing
          onAction={(action) => decide.mutate(action)}
        />
      }
      details={
        <Link
          className={linkClass}
          to="/voice-agents/$id"
          params={{ id }}
          search={{ proposal: proposalId }}
        >
          <Trans>Details</Trans>
        </Link>
      }
    />
  );
}
