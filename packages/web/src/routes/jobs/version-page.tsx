import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JobDraftReview, JobPlanDetail, JobPlanVersion } from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import { Badge, Button, Loading, Notice, Page, SelectMenu } from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { ChatThread } from '../agent/chat.js';
import { decisionLink } from '../automations/decision-link.js';
import { OperationFailure } from '../automations/failure.js';
import { AutomationManagement } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { AutomationSetup } from '../automations/setup.js';
import { englishI18n } from '../records/words.js';
import { linkClass, ProblemList, StatusLine, Strip } from './decision.js';
import { useDraftDecision } from './draft-decision.js';
import { DraftError, DraftStarts, DryRun, useDraft } from './draft-review.js';
import { PlanCode, VersionGroups } from './how.js';
import { useJobWords } from './model.js';
import { focusWords, planFocus, versionOrigin, versionRows } from './plain.js';
import { usePlanControls } from './plan-controls.js';
import { PlanStatusBadge } from './state.js';
import { JobTriggers } from './triggers.js';

type Status = { label: string; badge: string; tone: 'neutral' | 'pending' | 'success' | 'error' };

function versionStatus(version: JobPlanVersion, plan: JobPlanDetail, i18n = englishI18n()): Status {
  if (version.id === plan.activeVersionId)
    return { label: translate(i18n)`Live`, badge: translate(i18n)`Live`, tone: 'success' };
  if (version.withdrawnAt)
    return { label: translate(i18n)`Declined`, badge: translate(i18n)`Declined`, tone: 'neutral' };
  if (version.approvedAt)
    return { label: translate(i18n)`Past`, badge: translate(i18n)`Past version`, tone: 'neutral' };
  if (version.validation.status === 'pending')
    return { label: translate(i18n)`Checking`, badge: translate(i18n)`Checking`, tone: 'neutral' };
  if (version.validation.status === 'invalid')
    return { label: translate(i18n)`Can’t run`, badge: translate(i18n)`Can’t run`, tone: 'error' };
  return { label: translate(i18n)`Proposed`, badge: translate(i18n)`Proposed`, tone: 'neutral' };
}

type Shared = {
  plan: JobPlanDetail;
  version: JobPlanVersion;
  overview: boolean;
  /** A failed refresh, said over the last plan read. */
  readError?: ReactNode;
};

/**
 * One version of an automation: what it changes and the decision about it,
 * then how it works and the other versions. `overview` is the automation's own
 * page while nothing is approved yet.
 */
export function PlanVersionPage(props: Shared) {
  const { plan, version } = props;
  const undecided = !version.approvedAt && !version.withdrawnAt && plan.status !== 'archived';
  return version.reviewDraftId && undecided ? (
    <ProposedVersion key={version.id} {...props} draftId={version.reviewDraftId} />
  ) : (
    <VersionLayout key={version.id} {...props} />
  );
}

function ProposedVersion({ draftId, ...props }: Shared & { draftId: string }) {
  const query = useDraft(draftId);
  if (query.error) return <VersionLayout {...props} decision={<DraftError query={query} />} />;
  if (!query.data)
    return (
      <VersionLayout
        {...props}
        decision={
          <Loading>
            <Trans>Loading the decision…</Trans>
          </Loading>
        }
      />
    );
  return <DecidableVersion {...props} draft={query.data} />;
}

function DecidableVersion({ draft, ...props }: Shared & { draft: JobDraftReview }) {
  const { t } = useLingui();
  const decision = useDraftDecision(draft);
  return (
    <VersionLayout
      {...props}
      badge={decision.pending ? decision.badge : undefined}
      changes={decision.changes}
      decision={
        <Strip title={t`Changes to approve`} text={decision.text} details={decision.details}>
          <Link
            className={linkClass}
            {...decisionLink(draft.automationRequestId, { id: draft.draftId, kind: 'job' })}
          >
            <Trans>Review changes</Trans>
          </Link>
        </Strip>
      }
      starts={decision.pending ? <DraftStarts draft={draft} decision={decision} /> : undefined}
    />
  );
}

function VersionLayout({
  plan,
  version,
  overview,
  readError,
  badge,
  changes,
  decision,
  starts,
}: Shared & {
  badge?: { tone: Status['tone']; label: string } | undefined;
  changes?: Parameters<typeof VersionGroups>[0]['changes'];
  decision?: ReactNode;
  /** When it would start, while that is still to be decided. */
  starts?: ReactNode;
}) {
  const format = useUiFormat();
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const navigate = useNavigate();
  const { objects, tools } = useJobWords();
  const now = new Date();
  const versions = [...plan.versions].sort((a, b) => b.number - a.number);
  const active = versions.find(({ id }) => id === plan.activeVersionId);
  const status = versionStatus(version, plan, i18n);
  const focus = focusWords(objects, planFocus(version, plan.triggers, objects), i18n);
  const origin = versionOrigin(version, now, undefined, i18n);
  const { controls, feedback } = usePlanControls({ plan, live: 0, focus });
  const [chatId, setChatId] = useState<string>();
  const edit = useMutation({
    mutationFn: () => api.automationChat(plan.id),
    onSuccess: (chat) => setChatId(chat.id),
  });
  const restore = useMutation({
    mutationFn: async () => {
      const target = { kind: 'plan', id: plan.id } as const;
      const detail = await api.getAutomation(target);
      return api.prepareAutomation({
        intent: 'restore',
        target,
        expectedRevision: detail.revision,
        versionId: version.id,
        idempotencyKey: crypto.randomUUID(),
        note: 'Restored a previous version',
      });
    },
  });
  const open = plan.status !== 'archived';
  const canRestore =
    plan.kind === 'shared' &&
    plan.canEdit &&
    open &&
    active &&
    version.id !== active.id &&
    version.approvedAt &&
    !version.withdrawnAt;
  const canPreview =
    version.validation.status === 'valid' &&
    !version.withdrawnAt &&
    open &&
    canMutate(session) &&
    (plan.kind !== 'one_off' || plan.canEdit);
  const canAskAgent =
    overview && plan.kind === 'shared' && plan.canEdit && open && session.agentAvailable;
  const problems = version.validation.status === 'valid' ? [] : (version.validation.problems ?? []);
  const voice = version.grantCeiling.calls;
  return (
    <Page
      breadcrumbs={
        overview ? (
          <AutomationBreadcrumbs current={version.name} />
        ) : (
          <AutomationBreadcrumbs
            planId={plan.id}
            planName={plan.name}
            current={`Version ${version.number}`}
          />
        )
      }
      title={version.name}
      description={
        <StatusLine>
          {badge || !overview ? (
            <Badge tone={badge?.tone ?? status.tone}>{badge?.label ?? status.badge}</Badge>
          ) : (
            <PlanStatusBadge plan={plan} />
          )}
          <span>{origin.charAt(0).toUpperCase() + origin.slice(1)}</span>
          {active && active.id !== version.id ? (
            <span>
              <Trans>Version</Trans> {active.number} <Trans>is live</Trans>
            </span>
          ) : null}
        </StatusLine>
      }
      titleActions={
        overview ? (
          controls
        ) : (
          <SelectMenu
            label={t`Version`}
            className="pointer-coarse:min-h-11"
            value={version.id}
            options={versions.map((v) => ({
              value: v.id,
              label: t`Version ${v.number} · ${versionStatus(v, plan, i18n).label}`,
            }))}
            onChange={(id) =>
              void navigate({
                to: '/jobs/plans/$planId',
                params: { planId: plan.id },
                search: { version: id },
              })
            }
          />
        )
      }
      actions={
        canAskAgent ? <EditWithAgent pending={edit.isPending} onEdit={() => edit.mutate()} /> : null
      }
    >
      {chatId && (
        <aside
          aria-label={t`${version.name} chat`}
          className="fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:w-[420px]"
        >
          <div className="flex justify-end border-b border-border p-2">
            <Button touch onClick={() => setChatId(undefined)}>
              <Trans>Close chat</Trans>
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden [--page-height:100%]">
            <ChatThread id={chatId} panelTitle={version.name} />
          </div>
        </aside>
      )}
      {readError}
      {overview ? feedback : null}
      {edit.error ? <Notice error>{<OperationFailure error={edit.error} />}</Notice> : null}
      {plan.operatorPauses?.map((pause) => (
        <Notice key={pause.at} announce={false}>
          <Trans>Operator paused this automation on</Trans> {format.timestamp(new Date(pause.at))}.{' '}
          {pause.reason}
        </Notice>
      ))}
      {restore.data ? (
        <AutomationSetup requestId={restore.data.requestId} redirectDecision />
      ) : canRestore ? (
        <Strip
          title={t`Restore this version?`}
          text={`It becomes a new version and replaces version ${active.number}. You can undo it.`}
        >
          <Button touch disabled={restore.isPending} onClick={() => restore.mutate()}>
            <Trans>Restore version</Trans>
          </Button>
        </Strip>
      ) : null}
      {restore.error ? <Notice error>{<OperationFailure error={restore.error} />}</Notice> : null}
      {decision ?? <ProblemList problems={problems} />}
      <div className="flex max-w-[860px] flex-col gap-8">
        {version.note ? (
          <p dir="auto" className="text-sm text-muted-foreground wrap-anywhere">
            {version.note}
          </p>
        ) : null}
        {version.description ? (
          <p dir="auto" className="text-[15px] leading-6 wrap-anywhere">
            {version.description}
          </p>
        ) : null}
        {starts ??
          (overview && plan.triggers.length ? (
            <JobTriggers planId={plan.id} triggers={plan.triggers} />
          ) : null)}
        <VersionGroups
          rows={versionRows(version, { objects, tools, focus }, i18n)}
          changes={changes}
          extra={
            voice
              ? {
                  messages: (
                    <AutomationLink
                      target={{ kind: 'voice_agent', id: voice.agentId }}
                      className={linkClass}
                    >
                      <Trans>Voice settings</Trans>
                    </AutomationLink>
                  ),
                }
              : {}
          }
        />
        {versions.length > 1 ? (
          <VersionList versions={versions} current={version} plan={plan} now={now} />
        ) : null}
        {canPreview ? <DryRun version={version} focus={focus} /> : null}
        <PlanCode source={version.source} />
        {overview ? (
          <AutomationManagement target={{ kind: 'plan', id: plan.id }} actions={['delete']} />
        ) : null}
      </div>
    </Page>
  );
}

function VersionList({
  versions,
  current,
  plan,
  now,
}: {
  versions: JobPlanVersion[];
  current: JobPlanVersion;
  plan: JobPlanDetail;
  now: Date;
}) {
  const { t, i18n } = useLingui();
  return (
    <section aria-label={t`Versions`} className="flex flex-col gap-3">
      <h2 className="border-b border-border pb-2 text-base font-semibold">
        <Trans>Versions</Trans>
      </h2>
      <ul className="flex flex-col gap-2 text-sm">
        {versions.map((version) => {
          const live = version.id === plan.activeVersionId;
          const name = t`Version ${version.number}`;
          return (
            <li key={version.id} className="flex items-center justify-between gap-4">
              <span className="min-w-0 wrap-anywhere">
                {version.id === current.id ? (
                  <span aria-current="true" className="font-medium">
                    {name}
                  </span>
                ) : (
                  <Link
                    className={linkClass}
                    to="/jobs/plans/$planId"
                    params={{ planId: plan.id }}
                    search={{ version: version.id }}
                  >
                    {name}
                  </Link>
                )}{' '}
                · {version.withdrawnAt ? t`declined, ` : ''}
                {versionOrigin(version, now, undefined, i18n)}
              </span>
              <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
                {version.id === current.id ? t`This one` : null}
                {live ? (
                  <Badge tone="success">
                    <Trans>Live</Trans>
                  </Badge>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
