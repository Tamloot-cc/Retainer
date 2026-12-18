import type { AutomationStatus, JobDraftReview } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Dialog, Loading, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { BuildPreview } from '../builds/preview.js';
import { StoredJobDraftCard } from '../jobs/draft-review.js';
import { jobsKey, useJobWords } from '../jobs/model.js';
import { focusWords, perJobLimitsText, sendNoun, triggerText } from '../jobs/plain.js';
import { AutomationChangeCard } from './change.js';

export function AutomationDecisionPage() {
  const { requestId } = useParams({ from: '/automations/decide/$requestId' });
  return (
    <Page title="Automation decision" breadcrumbs={<AutomationBreadcrumbs current="Decision" />}>
      <div className="mx-auto max-w-xl">
        <AutomationSetup requestId={requestId} />
      </div>
    </Page>
  );
}

export function AutomationSetup({
  requestId,
  inline = false,
  redirectDecision = false,
}: {
  requestId: string;
  inline?: boolean;
  redirectDecision?: boolean;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const reopen = useMutation({
    mutationFn: () => api.automationRequestChat(requestId),
    onSuccess: (chat) => navigate({ to: '/chat/$id', params: { id: chat.id } }),
  });
  const query = useQuery({
    queryKey: [session.workspace.id, 'automations', 'decision', requestId],
    queryFn: ({ signal }) => api.getAutomationStatus(requestId, signal),
    refetchInterval: ({ state }) => (state.data && !state.data.complete ? 1500 : false),
    retry: false,
  });
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
    ]);
  useEffect(() => {
    if (redirectDecision && query.data?.needsDecision)
      void navigate({ to: '/automations/decide/$requestId', params: { requestId } });
  }, [redirectDecision, query.data?.needsDecision, navigate, requestId]);
  const undo = useMutation({
    mutationFn: () => api.undoAutomationChange(requestId),
    onSuccess: refresh,
  });
  if (query.error) return <Notice error>{query.error.message}</Notice>;
  if (!query.data) return <Loading>Checking automation…</Loading>;
  const result = query.data;
  if (redirectDecision && result.needsDecision) return <Loading>Opening decision…</Loading>;
  if (
    result.change &&
    (result.change.action === 'delete' ||
      (result.change.action === 'remove_follow_up' && !result.undo))
  )
    return <AutomationChangeCard key={result.revision} setup={result} review={result.change} />;
  if (result.applied || undo.isSuccess)
    return (
      <section
        className="rounded-lg border border-border p-3 text-sm space-y-2"
        aria-label="Automation change applied"
      >
        <p role="status">
          <strong>{undo.isSuccess || result.undone ? 'Undone' : 'Applied'}</strong> ·{' '}
          {result.note ?? result.summary ?? result.title}
        </p>
        {result.undo && !undo.isSuccess && !result.undone && (
          <Button size="small" touch disabled={undo.isPending} onClick={() => undo.mutate()}>
            Undo
          </Button>
        )}
        {undo.error && <Notice error>{undo.error.message}</Notice>}
      </section>
    );
  if (result.change)
    return <AutomationChangeCard key={result.revision} setup={result} review={result.change} />;
  const step = result.steps.find((step) => step.kind === 'job');
  if (step?.draftId && ['needs_approval', 'needs_consent'].includes(step.state))
    return <JobDecision result={result} draftId={step.draftId} inline={inline} />;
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
  if (step?.draftId && step.state === 'needs_start')
    return <StoredJobDraftCard draftId={step.draftId} />;
  const voiceProposal = result.steps.find(
    (step) => step.kind === 'voice_agent' && step.state === 'waiting_for_publication',
  );
  if (voiceProposal?.ref && voiceProposal.proposalId)
    return (
      <VoiceAccessDecision
        result={result}
        id={voiceProposal.ref.id}
        proposalId={voiceProposal.proposalId}
      />
    );
  const decision = result.decisions[0];
  return (
    <section className="space-y-2 rounded-lg border border-border p-4">
      <h2 className="font-semibold">{result.title}</h2>
      <p className="text-sm" role="status">
        {result.next}
      </p>
      {decision && (
        <a href={decision.url ?? decision.path} className="underline text-sm">
          Details
        </a>
      )}
      {!result.complete && !inline && (
        <Button touch disabled={reopen.isPending} onClick={() => reopen.mutate()}>
          Continue setup
        </Button>
      )}
      {reopen.error && <Notice error>{reopen.error.message}</Notice>}
    </section>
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
  const { session } = useWorkspace();
  const query = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'draft', draftId],
    queryFn: ({ signal }) => api.jobDraftReview(draftId, signal),
  });
  if (query.error) return <Notice error>{query.error.message}</Notice>;
  if (!query.data) return <Loading>Loading decision…</Loading>;
  return <Decision result={result} draft={query.data} inline={inline} />;
}

function Decision({
  result,
  draft,
  inline,
}: {
  result: AutomationStatus;
  draft: JobDraftReview;
  inline: boolean;
}) {
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const grant = draft.version.consent;
  const ownerDecision = draft.consentRequest === 'requested' && grant?.canGrant && !grant.granted;
  const ask = !!grant && !grant.granted && !grant.canGrant && !draft.reusableConsent;
  const waiting = ask && draft.consentRequest === 'requested';
  const label = ownerDecision
    ? 'Allow'
    : ask
      ? `Ask ${draft.member.name} for access`
      : draft.baseVersionId
        ? 'Apply changes'
        : 'Turn on';
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
    ]);
  const decide = useMutation({
    mutationFn: async () => {
      if (ownerDecision && grant)
        return api.consentJobPlanVersion(draft.planId, draft.version.id, grant.bindingDigest);
      if (ask) return api.decideJobDraftAccess(draft.draftId, 'request');
      return api.publishJobDraft(draft.draftId, {
        allowAccess: grant?.canGrant && !grant.granted ? grant.bindingDigest : undefined,
        pendingWork:
          draft.routing?.kind === 'replace' ? (draft.routing.pending ?? 'drain') : undefined,
      });
    },
    onSuccess: async () => {
      await refresh();
      if (!ask && !ownerDecision && !draft.baseVersionId)
        void navigate({
          to: '/jobs/plans/$planId',
          params: { planId: draft.planId },
          state: { automationChatId: result.chatId },
        });
    },
  });
  const decline = useMutation({
    mutationFn: () => api.decideJobDraftAccess(draft.draftId, 'decline'),
    onSuccess: refresh,
  });
  const rules = [
    ...(draft.routing?.kind === 'replace'
      ? []
      : draft.triggers.filter((rule) => rule.status === 'enabled')),
    ...draft.proposals.filter((rule) => !rule.triggerId).map((rule) => rule.input),
  ];
  const version = draft.version;
  return (
    <section
      aria-label="Automation decision"
      className="space-y-4 rounded-xl border border-border p-4 text-sm"
    >
      <h2 className="text-base font-semibold">{version.name}</h2>
      {draft.baseVersionId && draft.changes?.length ? (
        <ul className="list-disc ps-5 space-y-1">
          {draft.changes.map((change) => (
            <li key={change}>{change}</li>
          ))}
        </ul>
      ) : (
        <p dir="auto">{version.description ?? version.goal}</p>
      )}
      {!!draft.newPower?.length && (
        <div className="rounded-md border border-border p-3">
          <h3 className="font-medium">New permissions</h3>
          <ul className="list-disc ps-5">
            {draft.newPower.map((change) => (
              <li key={change}>{change}</li>
            ))}
          </ul>
        </div>
      )}
      <ul className="space-y-1 text-muted-foreground">
        {version.access.map((access) => (
          <li key={access}>{access}</li>
        ))}
        {grant && (
          <li>
            {grant.canGrant ? 'Uses your account' : `Acts for ${draft.member.name}`}
            {grant.accounts.length ? ` · ${grant.accounts.join(', ')}` : ''}
          </li>
        )}
        {rules.map((rule) => (
          <li key={JSON.stringify(rule.source)}>
            {triggerText(rule.source, objects, rule.mode, rule.keyMode).join(' ')}
          </li>
        ))}
        <li>
          {perJobLimitsText(
            version.limits,
            version.rules,
            sendNoun(version.grantCeiling),
            focusWords(objects, undefined),
          )}
        </li>
      </ul>
      {result.preview && (
        <div role="status" className="space-y-1">
          <p>Dry run · {result.preview.explanation}</p>
          {(result.preview.reports ?? (result.preview.report ? [result.preview.report] : [])).map(
            (report) => (
              <p key={report.id}>
                {report.status === 'failed'
                  ? `Failed: ${report.problems.join(', ')}`
                  : `${report.status}${report.evidence?.operations.length ? ` · ${report.evidence.operations.map((op) => op.operation).join(', ')}` : ''}`}
              </p>
            ),
          )}
        </div>
      )}
      {waiting && <p role="status">Waiting for {draft.member.name}</p>}
      {draft.consentRequest === 'declined' && <Notice>{draft.member.name} declined access.</Notice>}
      {draft.publisherBlocker && <Notice error>{draft.publisherBlocker}</Notice>}
      {(decide.error || decline.error) && (
        <Notice error>{(decide.error ?? decline.error)?.message}</Notice>
      )}
      <Dialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard held work?"
        description="Pending starts from the current rules will be discarded. This cannot be undone."
        layout="compact"
      >
        <div className="flex justify-end gap-2">
          <Button touch onClick={() => setConfirmDiscard(false)}>
            Cancel
          </Button>
          <Button
            touch
            variant="primary"
            disabled={decide.isPending}
            onClick={() => {
              setConfirmDiscard(false);
              decide.mutate();
            }}
          >
            Discard and apply
          </Button>
        </div>
      </Dialog>
      <div className="flex flex-wrap items-center gap-3">
        {!waiting && draft.consentRequest !== 'declined' && (draft.canApprove || ownerDecision) && (
          <Button
            touch
            variant="primary"
            disabled={
              decide.isPending ||
              decline.isPending ||
              !!draft.publisherBlocker ||
              draft.stale ||
              draft.validation.status !== 'valid' ||
              result.preview?.state === 'queued'
            }
            onClick={() =>
              draft.routing?.pending === 'discard' && !ownerDecision
                ? setConfirmDiscard(true)
                : decide.mutate()
            }
          >
            {label}
          </Button>
        )}
        {ownerDecision && (
          <Button
            touch
            disabled={decide.isPending || decline.isPending}
            onClick={() => decline.mutate()}
          >
            Decline
          </Button>
        )}
        <Link
          to="/jobs/drafts/$draftId"
          params={{ draftId: draft.draftId }}
          className="underline"
          target={inline ? '_blank' : undefined}
        >
          Details
        </Link>
      </div>
    </section>
  );
}

function VoiceAccessDecision({
  result,
  id,
  proposalId,
}: {
  result: AutomationStatus;
  id: string;
  proposalId: string;
}) {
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
  if (!query.data) return <Loading>Loading voice decision…</Loading>;
  if (!proposal || !review) return <Notice>{result.next}</Notice>;
  const own = review.canDecideAccess;
  const owners = review.missingOwners;
  return (
    <section
      aria-label="Automation decision"
      className="rounded-xl border border-border p-4 space-y-3 text-sm"
    >
      <h2 className="font-semibold text-base">{proposal.definition.name}</h2>
      <p dir="auto">{proposal.definition.instructions}</p>
      {review.lines.length > 0 && <p>Answers on {review.lines.join(', ')}</p>}
      {proposal.definition.actions.map((action) => (
        <p key={action.name}>{action.description}</p>
      ))}
      {owners.length > 0 && (
        <p>
          {review.requested ? 'Waiting for ' : 'Uses accounts owned by '}
          {owners.map((owner) => owner.name).join(', ')}
        </p>
      )}
      {review.blocker && <Notice error>{review.blocker}</Notice>}
      {!!review.declinedOwners.length && (
        <Notice>{review.declinedOwners.join(', ')} declined access.</Notice>
      )}
      {decide.error && <Notice error>{decide.error.message}</Notice>}
      <div className="flex flex-wrap gap-2 items-center">
        {own && (
          <>
            <Button
              touch
              variant="primary"
              disabled={decide.isPending}
              onClick={() => decide.mutate('allow')}
            >
              Allow
            </Button>
            <Button touch disabled={decide.isPending} onClick={() => decide.mutate('decline')}>
              Decline
            </Button>
          </>
        )}
        {!own && review.canPublish && !review.requested && owners.length > 0 && (
          <Button
            touch
            variant="primary"
            disabled={decide.isPending}
            onClick={() => decide.mutate('request')}
          >
            Ask {owners.map((owner) => owner.name).join(', ')} for access
          </Button>
        )}
        {!own && review.canPublish && owners.length === 0 && !review.declinedOwners.length && (
          <Button
            touch
            variant="primary"
            disabled={decide.isPending}
            onClick={() => decide.mutate('publish')}
          >
            {proposal.base_version_id ? 'Apply changes' : 'Turn on'}
          </Button>
        )}
        <Link
          className="underline"
          to="/voice-agents/$id"
          params={{ id }}
          search={{ proposal: proposalId }}
        >
          Details
        </Link>
      </div>
    </section>
  );
}
