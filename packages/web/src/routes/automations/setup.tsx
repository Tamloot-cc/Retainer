import type { AutomationStatus, JobDraftReview } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Loading, Notice, Page } from '../../ui/index.js';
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
}: {
  requestId: string;
  inline?: boolean;
  onContinue?: (id: string) => void;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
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
  const undo = useMutation({
    mutationFn: () => api.undoAutomationChange(requestId),
    onSuccess: refresh,
  });
  if (query.error) return <Notice error>{query.error.message}</Notice>;
  if (!query.data) return <Loading>Checking automation…</Loading>;
  const result = query.data;
  if (result.applied || undo.isSuccess)
    return (
      <section
        className="rounded-lg border border-border p-3 text-sm space-y-2"
        aria-label="Automation change applied"
      >
        <p>
          <strong>{undo.isSuccess ? 'Undone' : 'Applied'}</strong> · {result.note ?? result.title}
        </p>
        {result.undo && !undo.isSuccess && (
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
      <BuildPreview draftId={voice.draftId} feature="voice_agent" title={result.title} journey />
    );
  if (step?.draftId && step.state === 'needs_start')
    return <StoredJobDraftCard draftId={step.draftId} />;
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
      {result.chatId && !inline && (
        <Button asChild>
          <Link to="/chat/$id" params={{ id: result.chatId }}>
            Continue setup
          </Link>
        </Button>
      )}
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
      if (!ask && !draft.baseVersionId)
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
          {result.preview.reports?.map((report) => (
            <p key={report.id}>
              {report.status === 'failed'
                ? `Failed: ${report.problems.join(', ')}`
                : `${report.status}${report.evidence?.operations.length ? ` · ${report.evidence.operations.map((op) => op.operation).join(', ')}` : ''}`}
            </p>
          ))}
        </div>
      )}
      {waiting && <p role="status">Waiting for {draft.member.name}</p>}
      {draft.publisherBlocker && <Notice error>{draft.publisherBlocker}</Notice>}
      {(decide.error || decline.error) && (
        <Notice error>{(decide.error ?? decline.error)?.message}</Notice>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {!waiting && (draft.canApprove || ownerDecision) && (
          <Button
            touch
            variant="primary"
            disabled={
              decide.isPending ||
              decline.isPending ||
              !!draft.publisherBlocker ||
              draft.stale ||
              draft.validation.status !== 'valid'
            }
            onClick={() => decide.mutate()}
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
