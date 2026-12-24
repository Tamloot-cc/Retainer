import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  FeatureBuildAction,
  FeatureBuildKind,
  FeatureBuildProblem,
  FeatureBuildReceipt,
  VoicePublication,
  VoicePublicationReview,
} from '@retainer/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useDraftPreview } from '../../api/feature-activity.js';
import { Button, Muted, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { DraftCard } from '../agent/draft-card.js';
import { decisionLink } from '../automations/decision-link.js';
import { OperationFailure } from '../automations/failure.js';
import { DashboardView } from '../dashboards/dashboard-view.js';
import { dashboardKey } from '../dashboards/keys.js';
import { linkClass } from '../jobs/decision.js';
import { ViewBuildPreview } from '../views/chat-block.js';
import {
  type VoiceDecisionAction,
  VoiceDecisionButtons,
  VoiceDecisionCard,
} from '../voice-agents/decision-card.js';
import {
  CustomerPreview,
  missingVoiceOwners,
  VoiceDefinition,
  voiceAgentsKey,
  voiceBlockerText,
} from '../voice-agents/preview.js';

const labels: Record<FeatureBuildAction, MessageDescriptor> = {
  pin: msg`Pin`,
  save_view: msg`Save view`,
  update: msg`Update`,
  save_as_new: msg`Save as new`,
  propose: msg`Propose`,
  publish: msg`Publish`,
  request_access: msg`Request access`,
};

export function BuildProblems({
  problems,
  warning = false,
}: {
  problems: FeatureBuildProblem[];
  warning?: boolean;
}) {
  if (!problems.length) return null;
  return (
    <Notice error={!warning}>
      <ul>
        {problems.map(({ message, path, statement, part, at }) => (
          <li key={JSON.stringify([path, statement, part, at, message])}>
            {(path ?? statement ?? part) && (
              <strong>
                {path ?? statement ?? part}
                {at ? ` ${at}` : ''} ·{' '}
              </strong>
            )}
            {message}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

function KeptBuild({
  feature,
  receipt,
  currentDraft,
  publication,
  review,
  reviewing,
  detailsOnly = false,
}: {
  feature: FeatureBuildKind;
  receipt: FeatureBuildReceipt;
  currentDraft: string;
  publication?: VoicePublication;
  review?: VoicePublicationReview;
  reviewing?: boolean;
  detailsOnly?: boolean;
}) {
  const { t } = useLingui();
  const { savedId } = receipt;
  const { session } = useWorkspace();
  const client = useQueryClient();
  const { otherOwners, ownAccess } = missingVoiceOwners(review, session.actor);
  const decision = useMutation({
    mutationFn: (action: VoiceDecisionAction) => {
      const digest = review?.accessDigest ?? undefined;
      const revision = receipt.revision ?? '';
      return action === 'publish'
        ? api.publishVoiceAgent(
            savedId ?? '',
            revision,
            ownAccess ? digest : undefined,
            review?.impactDigest ?? undefined,
          )
        : api.decideVoiceAccess(savedId ?? '', revision, action, digest);
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [session.workspace.id] }),
  });
  const view = useQuery({
    queryKey: [session.workspace.id, 'build-kept-view', savedId],
    queryFn: ({ signal }) => api.view(savedId ?? '', signal),
    enabled: feature === 'view' && !!savedId,
  });
  function statusText() {
    if (currentDraft !== receipt.draftId) return t`Another revision was kept.`;
    if (receipt.action === 'pin') return t`Pinned`;
    if (feature !== 'voice_agent') return t`Saved`;
    if (publication?.state === 'changed') return t`Voice review changed`;
    if (publication?.state === 'published') return t`Voice published`;
    if (receipt.action === 'request_access') return t`Access requested`;
    return t`Ready for review`;
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span role="status">{statusText()}</span>
      {feature === 'voice_agent' &&
        publication?.state === 'awaiting_publication' &&
        review &&
        (detailsOnly && savedId ? (
          <Link
            className={linkClass}
            {...decisionLink(review.requestId, {
              id: savedId,
              kind: 'voice',
              proposal: receipt.revision,
            })}
          >
            <Trans>Open decision</Trans>
          </Link>
        ) : (
          <VoiceDecisionButtons
            review={review}
            edit={!!review.baseVersionId}
            others={otherOwners.map(({ name }) => name).join(', ')}
            busy={decision.isPending}
            reviewing={reviewing}
            onAction={(action) => decision.mutate(action)}
          />
        ))}
      {decision.error && <Notice error>{<OperationFailure error={decision.error} />}</Notice>}
      {savedId && feature === 'dashboard' && (
        <Link to="/dashboards/$id" params={{ id: savedId }}>
          <Trans>Open dashboard</Trans>
        </Link>
      )}
      {savedId && feature === 'voice_agent' && (
        <Link
          className="inline-flex items-center underline pointer-coarse:min-h-11"
          to="/voice-agents/$id"
          params={{ id: savedId }}
          search={
            publication?.state === 'awaiting_publication' ? { proposal: receipt.revision } : {}
          }
        >
          {publication?.state === 'awaiting_publication' ? t`Details` : t`Open automation`}
        </Link>
      )}
      {savedId && view.data && (
        <Link to="/o/$object" params={{ object: view.data.object }} search={{ view: savedId }}>
          <Trans>Open saved view</Trans>
        </Link>
      )}
    </div>
  );
}

export function BuildPreview({
  draftId,
  feature,
  title,
  chatId,
  standalone = false,
  historical = false,
  journey = false,
  onPublished,
}: {
  draftId: string;
  feature?: FeatureBuildKind;
  title?: string;
  chatId?: string;
  standalone?: boolean;
  historical?: boolean;
  journey?: boolean;
  onPublished?: (id: string) => void;
}) {
  const { t, i18n } = useLingui();
  const { session, staff } = useWorkspace();
  const client = useQueryClient();
  const heading = useId();
  const [opened, setOpened] = useState(false);
  const enabled = !historical || opened;
  const queryKey = [session.workspace.id, 'build', draftId];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.featureBuild(draftId, signal),
    enabled,
    retry: false,
  });
  const keep = useMutation({
    mutationFn: (action: FeatureBuildAction) =>
      api.keepFeatureBuild(
        draftId,
        action,
        (action === 'publish' || action === 'request_access') && ownAccess
          ? (review?.accessDigest ?? undefined)
          : undefined,
        review?.impactDigest ?? undefined,
      ),
    onSuccess: async (receipt, action) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: [session.workspace.id, 'build'] }),
        client.invalidateQueries({ queryKey: dashboardKey(session.workspace.id) }),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'views'] }),
        client.invalidateQueries({ queryKey: voiceAgentsKey(session.workspace.id) }),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
      ]);
      if (action === 'publish' && receipt.savedId) onPublished?.(receipt.savedId);
    },
    onError: (_, action) => {
      void query.refetch();
      if (action === 'publish')
        void client.invalidateQueries({ queryKey: voiceAgentsKey(session.workspace.id) });
    },
  });
  const data = query.data;
  useDraftPreview(
    data?.feature ?? 'dashboard',
    chatId ? { chatId, draftKey: `${draftId}:0:0` } : undefined,
    enabled && data?.status === 'pending' && data.feature !== 'voice_agent',
    !!data?.problems?.length || !!data?.warnings?.length,
  );
  const view = data?.view;
  const openable = !!view && !data?.problems?.length;
  const actions = data?.actions ?? [];
  const review = data?.publicationReview;
  const { otherOwners, ownAccess } = missingVoiceOwners(review, session.actor);
  const voiceButtons = (
    <VoiceDecisionButtons
      review={review}
      edit={!!data?.target}
      others={otherOwners.map(({ name }) => name).join(', ')}
      busy={keep.isPending}
      reviewing={journey}
      onAction={(action) => {
        if (action === 'publish' || action === 'request')
          keep.mutate(action === 'request' ? 'request_access' : 'publish');
      }}
    />
  );
  const sharesWithWorkspace =
    staff && actions.some((action) => ['pin', 'save_view', 'save_as_new'].includes(action));
  const audience = useId();
  const target = useId();
  const targetName = actions.includes('update') ? data?.target?.name : undefined;
  const others = otherOwners.map(({ name }) => name).join(', ');
  if (!standalone && data?.voiceAgent && !data.receipt)
    return (
      <VoiceDecisionCard
        definition={data.voiceAgent}
        review={review}
        edit={!!data.target}
        access={review?.requested ? 'waiting' : others ? 'ask' : null}
        others={others}
        uses={ownAccess ? t`Your connected account` : undefined}
        error={keep.error ?? query.error}
        primary={voiceButtons}
        details={
          <Link
            className={linkClass}
            to="/builds/$workspaceId/$draftId"
            params={{ workspaceId: session.workspace.id, draftId }}
          >
            <Trans>Details</Trans>
          </Link>
        }
      >
        {data.status === 'expired' && (
          <Notice>
            <Trans>This has expired. Ask the agent to prepare it again.</Trans>
          </Notice>
        )}
        {data.status === 'pending' && !canMutate(session) && (
          <Notice>
            <Trans>Someone who can edit this workspace can turn it on.</Trans>
          </Notice>
        )}
        {data.target?.stale && (
          <Notice>
            <Trans>The phone agent changed. Ask the agent to prepare this again.</Trans>
          </Notice>
        )}
        <BuildProblems problems={data.problems ?? []} />
      </VoiceDecisionCard>
    );
  const card = (
    <DraftCard
      notice={keep.error && <Notice error>{<OperationFailure error={keep.error} />}</Notice>}
      actionDetails={
        <>
          {data?.feature === 'voice_agent' && data.status === 'pending' && review && (
            <>
              {review.blocker && <Notice error>{voiceBlockerText(review.blocker)}</Notice>}
              {ownAccess && (
                <Muted small>
                  <Trans>Uses your connected account.</Trans>
                </Muted>
              )}
              {otherOwners.length > 0 && (
                <Muted small>
                  <Trans>Request access from</Trans>{' '}
                  {otherOwners.map(({ name }) => name).join(', ')}.
                </Muted>
              )}
              {data.target && (
                <Muted small>
                  {review.lines.length ? (
                    <>
                      <Trans>Affected phone lines ·</Trans> <bdi>{review.lines.join(', ')}</bdi>.{' '}
                    </>
                  ) : (
                    t`No phone line assigned. `
                  )}
                  {review.followUps} <Trans>linked follow-ups ·</Trans> {review.outbound}{' '}
                  <Trans>automations that call.</Trans>
                </Muted>
              )}
            </>
          )}
          {sharesWithWorkspace && (
            <p id={audience}>
              <Muted>
                <Trans>New items are visible to this workspace.</Trans>
              </Muted>
            </p>
          )}
          {targetName && (
            <p id={target} className="text-sm text-muted-foreground wrap-anywhere">
              <Trans>Updating</Trans>{' '}
              <bdi className="font-medium text-foreground">{targetName}</bdi>
            </p>
          )}
        </>
      }
      actions={
        enabled &&
        data?.status !== 'kept' &&
        !(data?.feature === 'voice_agent' && query.error) &&
        (actions.length > 0 || openable) && (
          <>
            {view && openable && (
              <Link
                to="/o/$object"
                params={{ object: view.preview.object }}
                search={{ build: draftId }}
              >
                <Trans>Open</Trans>
              </Link>
            )}
            {data?.feature === 'voice_agent' ? (
              standalone ? (
                <Link
                  className={linkClass}
                  {...decisionLink(review?.requestId, { id: draftId, kind: 'build' })}
                >
                  <Trans>Open decision</Trans>
                </Link>
              ) : (
                voiceButtons
              )
            ) : (
              actions.map((action) => (
                <Button
                  key={action}
                  size="small"
                  variant={action === 'save_as_new' ? 'outline' : 'primary'}
                  disabled={keep.isPending}
                  aria-describedby={[
                    heading,
                    sharesWithWorkspace ? audience : null,
                    action === 'update' && targetName ? target : null,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => keep.mutate(action)}
                >
                  {action === 'update' && targetName
                    ? data?.feature === 'dashboard'
                      ? t`Update dashboard`
                      : t`Update view`
                    : action === 'propose' && data?.target
                      ? t`Propose new version`
                      : i18n._(labels[action])}
                </Button>
              ))
            )}
          </>
        )
      }
    >
      <h2
        id={heading}
        dir="auto"
        className={
          (data?.feature ?? feature) === 'voice_agent'
            ? 'text-base font-semibold [overflow-wrap:anywhere]'
            : 'text-sm font-medium wrap-anywhere'
        }
      >
        {data?.title ?? title ?? t`Draft preview`}
      </h2>
      {!enabled ? (
        <Button size="small" onClick={() => setOpened(true)} aria-describedby={heading}>
          <Trans>Open preview</Trans>
        </Button>
      ) : query.error ? (
        <Notice error>{<OperationFailure error={query.error} read />}</Notice>
      ) : !data ? (
        <p className="text-sm text-muted-foreground">
          <Trans>Loading preview…</Trans>
        </p>
      ) : data.receipt ? (
        <KeptBuild
          feature={data.feature}
          receipt={data.receipt}
          currentDraft={draftId}
          publication={data.voicePublication}
          review={review}
          reviewing={journey}
          detailsOnly={standalone}
        />
      ) : (
        <>
          {data.status === 'expired' && (
            <Notice>
              <Trans>This draft has expired. Ask the agent to prepare it again.</Trans>
            </Notice>
          )}
          {data.status === 'pending' && !canMutate(session) && (
            <Notice>
              <Trans>Write access is required to keep this draft.</Trans>
            </Notice>
          )}
          {data.target?.name &&
            data.feature === 'voice_agent' &&
            data.target.name !== data.title && (
              <Muted small>
                <Trans>New version of</Trans> <bdi>{data.target.name}</bdi>
              </Muted>
            )}
          {data.target?.name && data.feature !== 'voice_agent' && (
            <p className="text-xs text-muted-foreground">
              {data.target.name} ·{' '}
              {data.target.visibility &&
                (data.target.visibility === 'private' ? t`Private` : t`Shared with workspace`)}
            </p>
          )}
          {data.target?.stale && (
            <Notice>
              <Trans>
                The target changed or is unavailable. Ask the agent to prepare the update again.
              </Trans>
            </Notice>
          )}
          <BuildProblems problems={data.problems ?? []} />
          {data.program && <DashboardView program={data.program} />}
          {!data.voiceAgent && <BuildProblems warning problems={data.warnings ?? []} />}
          {view && openable && <ViewBuildPreview {...view} />}
          {data.voiceAgent && (
            <>
              <VoiceDefinition
                definition={data.voiceAgent}
                disclosure={data.disclosure}
                warnings={data.warnings}
              />
              {data.status === 'pending' && !data.problems?.length && canMutate(session) && (
                <CustomerPreview key={draftId} id={draftId} definition={data.voiceAgent} />
              )}
            </>
          )}
        </>
      )}
    </DraftCard>
  );
  return standalone ? (
    <Page
      title={data?.automationRequestId ? t`Details` : t`Review draft`}
      breadcrumbs={
        data?.feature === 'voice_agent' ? (
          <AutomationBreadcrumbs current={data.title ?? t`Review draft`} />
        ) : undefined
      }
    >
      {card}
    </Page>
  ) : (
    card
  );
}

export function BuildReviewPage() {
  const { t } = useLingui();
  const { workspaceId, draftId } = useParams({ strict: false }) as {
    workspaceId: string;
    draftId: string;
  };
  const { session } = useWorkspace();
  if (workspaceId === session.workspace.id) return <BuildPreview draftId={draftId} standalone />;
  return (
    <Page title={t`Review draft`}>
      <Notice error>
        <Trans>This draft is unavailable in the current workspace.</Trans>
      </Notice>
    </Page>
  );
}
