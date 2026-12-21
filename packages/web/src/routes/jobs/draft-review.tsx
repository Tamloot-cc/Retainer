import { Trans, useLingui } from '@lingui/react/macro';
import type { JobDraftReview } from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { Fragment, type ReactNode, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { useAutomationCopy } from '../automations/copy.js';
import { decisionLink } from '../automations/decision-link.js';
import { OperationFailure } from '../automations/failure.js';
import { useSimple } from '../developer.js';
import { QueryError } from '../state.js';
import { DecisionCard, linkClass, StatusLine, Strip } from './decision.js';
import { useDraftDecision } from './draft-decision.js';
import { Fact, Group, PlanCode, VersionGroups } from './how.js';
import { inputRows } from './input-fields.js';
import { jobsKey, useRefreshJobs } from './model.js';
import {
  type FocusWords,
  type JobObjects,
  recordsText,
  sendNoun,
  shortLimitsText,
  startText,
  triggerText,
  versionLine,
} from './plain.js';
import { JobPreview } from './preview.js';
import { JobStartWindow, useJobTimingCopy } from './start-window.js';
import { TriggerMatches } from './triggers.js';

export function useDraft(draftId: string) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'draft', draftId],
    queryFn: ({ signal }) => api.jobDraftReview(draftId, signal),
    refetchInterval: ({ state }) =>
      !state.error && state.data?.state === 'pending' && state.data.validation.status === 'pending'
        ? 1500
        : false,
  });
}

export function DraftError({ query }: { query: ReturnType<typeof useDraft> }) {
  const { t } = useLingui();
  return (
    <QueryError
      error={query.error ?? new Error('Unavailable')}
      title={t`Couldn’t load this draft`}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  );
}

/** Everything about a draft, with its decision first. */
export function JobDraftReviewPage() {
  const { t } = useLingui();
  const { draftId } = useParams({ from: '/jobs/drafts/$draftId' });
  const query = useDraft(draftId);
  if (query.data && !query.error) return <DraftPage key={draftId} draft={query.data} />;
  return (
    <Page title={t`Details`} breadcrumbs={<AutomationBreadcrumbs current="Details" />}>
      {query.error ? (
        <DraftError query={query} />
      ) : (
        <Loading>
          <Trans>Loading details…</Trans>
        </Loading>
      )}
    </Page>
  );
}

function DraftPage({ draft }: { draft: JobDraftReview }) {
  const { i18n } = useLingui();
  const decision = useDraftDecision(draft);
  const { version } = draft;
  const { focus, rows, changes, badge } = decision;
  return (
    <Page
      breadcrumbs={
        <AutomationBreadcrumbs
          {...(draft.activeVersionId ? { planId: draft.planId, planName: version.name } : {})}
          current={draft.activeVersionId ? 'Details' : version.name}
        />
      }
      title={version.name}
      description={
        <StatusLine>
          <Badge tone={badge.tone}>{badge.label}</Badge>
          <span>{versionLine(version, new Date(), undefined, i18n)}</span>
        </StatusLine>
      }
    >
      {decision.pending || draft.canActivate ? (
        <Strip title={decision.title} text={decision.text} details={decision.details}>
          <Link
            className={linkClass}
            {...decisionLink(draft.automationRequestId, { id: draft.draftId, kind: 'job' })}
          >
            <Trans>Open decision</Trans>
          </Link>
        </Strip>
      ) : (
        decision.done
      )}
      <FollowUpNotices draft={draft} />
      <div className="flex max-w-[860px] flex-col gap-8">
        {version.note ? (
          <p dir="auto" className="text-sm text-muted-foreground wrap-anywhere">
            {version.note}
          </p>
        ) : null}
        {version.description && version.description !== decision.text ? (
          <p dir="auto" className="text-[15px] leading-6 wrap-anywhere">
            {version.description}
          </p>
        ) : null}
        <DraftStarts draft={draft} decision={decision} />
        <VersionGroups rows={rows} changes={changes} />
        {draft.canPreview && decision.pending ? <DryRun version={version} focus={focus} /> : null}
        <PlanCode source={version.source} />
      </div>
    </Page>
  );
}

/** When a draft starts: an automation's rules, or a one-off's time, record and answers. */
export function DraftStarts({
  draft,
  decision: { starts, objects, pending, replace },
}: {
  draft: JobDraftReview;
  decision: ReturnType<typeof useDraftDecision>;
}) {
  const { t } = useLingui();
  const { start } = draft;
  const timing = useJobTimingCopy();
  if (draft.kind === 'shared')
    return (
      <StartsGroup planId={draft.planId} starts={starts} objects={objects} count={pending}>
        {draft.baseVersionId && !replace && pending
          ? t`This change keeps the current start rules.`
          : null}
      </StartsGroup>
    );
  if (!start) return null;
  return (
    <Group title={t`When it starts`}>
      <Fact label={start.input.startAt ? timing.timing : timing.start}>
        {start.input.startAt ? <JobStartWindow startAt={start.input.startAt} /> : timing.now}
      </Fact>
      {start.input.focusRecordId ? (
        <Fact label={t`Works on`}>
          <Link className={linkClass} to="/r/$id" params={{ id: start.input.focusRecordId }}>
            <bdi>{start.focusLabel ?? t`Untitled record`}</bdi>
          </Link>
        </Fact>
      ) : null}
      <InputFacts input={start.input.input} />
    </Group>
  );
}

/** What starts an automation, each rule as a title and a sentence, with what it matches now. */
export function StartsGroup({
  planId,
  starts,
  objects,
  count,
  children,
}: {
  planId: string;
  starts: readonly (Pick<JobDraftReview['proposals'][number]['input'], 'source'> & {
    mode?: string | undefined;
    keyMode?: 'occurrence' | 'record' | undefined;
    sourceLabel?: string;
  })[];
  objects: JobObjects;
  count: boolean;
  children?: ReactNode;
}) {
  const { t, i18n } = useLingui();
  const simple = useSimple();
  return (
    <Group title={t`When it starts`}>
      {starts.map((rule) => {
        const { title, text } = startText(
          rule.source,
          objects,
          rule.mode,
          rule.keyMode,
          simple,
          undefined,
          i18n,
        );
        return (
          <Fact key={JSON.stringify([rule.source, rule.mode])} label={title}>
            <div className="flex flex-col gap-2">
              <p className="wrap-anywhere">
                {rule.source.kind === 'inbound_call' && rule.sourceLabel ? (
                  <>
                    <bdi dir="ltr">{rule.sourceLabel}</bdi> ·{' '}
                  </>
                ) : null}
                {text}
              </p>
              {count ? (
                <TriggerMatches
                  planId={planId}
                  source={rule.source}
                  objects={objects}
                  predict={false}
                />
              ) : null}
            </div>
          </Fact>
        );
      })}
      {!starts.length ? (
        <Fact label={t`By hand`}>
          <Trans>Someone starts it, from a record or a chat.</Trans>
        </Fact>
      ) : null}
      {children ? <p className="text-sm text-muted-foreground">{children}</p> : null}
    </Group>
  );
}

export function DryRun({
  version,
  focus,
}: {
  version: JobDraftReview['version'] | Parameters<typeof JobPreview>[0]['version'];
  focus: FocusWords;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={t`Dry run`} className="flex flex-col gap-3">
      <h2 className="border-b border-border pb-2 text-base font-semibold">
        <Trans>Dry run</Trans>
      </h2>
      {open ? (
        <JobPreview version={version} onClose={() => setOpen(false)} />
      ) : (
        <div className="flex items-center justify-between gap-6 text-sm text-muted-foreground">
          <p>
            <Trans>Shows what it would do for one</Trans> {focus.one}
            <Trans>, and sends nothing.</Trans>
          </p>
          <Button touch className="shrink-0" onClick={() => setOpen(true)}>
            <Trans>Dry run</Trans>
          </Button>
        </div>
      )}
    </section>
  );
}

export function InputFacts({ input }: { input: Record<string, unknown> | undefined }) {
  const { i18n } = useLingui();
  return inputRows(input, i18n).map(({ label, value }) => (
    <Fact key={label} label={label}>
      <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
        {value}
      </p>
    </Fact>
  ));
}

function FollowUpNotices({ draft }: { draft: JobDraftReview }) {
  const followUp = draft.proposals.find(({ input }) => input.source.kind === 'inbound_call');
  return (
    <>
      {followUp?.overlaps ? (
        <Notice announce={false}>
          <Trans>
            Another automation also starts from these events. Check that they don’t do the same
            work.
          </Trans>
        </Notice>
      ) : null}
      {followUp?.conflictingPlanId ? (
        <Notice error>
          <Trans>This line already has an after-call automation.</Trans>{' '}
          <Link
            className="underline"
            to="/jobs/plans/$planId"
            params={{ planId: followUp.conflictingPlanId }}
          >
            <Trans>Open it</Trans>
          </Link>
        </Notice>
      ) : null}
    </>
  );
}

/** Start rules that stayed off when the version was approved elsewhere. */
function RemainingStarts({ draft, objects }: { draft: JobDraftReview; objects: JobObjects }) {
  const { t, i18n } = useLingui();
  const simple = useSimple();
  const refresh = useRefreshJobs();
  const remaining = draft.proposals.filter(({ triggerId }) => !triggerId);
  const replace = draft.routing?.kind === 'replace';
  const publish = useMutation({
    mutationFn: () => api.publishJobDraft(draft.draftId, { pendingWork: 'drain' }),
    onSettled: refresh,
  });
  if (!remaining.length) return null;
  return (
    <>
      <Strip
        title={t`Turn on its start rules?`}
        text={remaining.map(({ index, input }) => (
          <Fragment key={index}>
            {triggerText(
              input.source,
              objects,
              input.mode,
              input.keyMode,
              simple,
              undefined,
              i18n,
            )}{' '}
          </Fragment>
        ))}
        details={
          replace ? (
            <p>
              <Trans>Starts already waiting still run.</Trans>
            </p>
          ) : null
        }
      >
        <Button
          touch
          variant="primary"
          disabled={publish.isPending}
          onClick={() => publish.mutate()}
        >
          <Trans>Turn on</Trans>
        </Button>
      </Strip>
      {publish.error ? <Notice error>{<OperationFailure error={publish.error} />}</Notice> : null}
    </>
  );
}

/** A draft as a card in a chat or on the decision page: the decision and a few rows. */
export function StoredJobDraftCard({ draftId, ...options }: { draftId: string } & CardOptions) {
  const query = useDraft(draftId);
  if (query.error) return <DraftError query={query} />;
  if (!query.data)
    return (
      <Loading>
        <Trans>Loading draft…</Trans>
      </Loading>
    );
  return <DraftDecisionCard key={draftId} draft={query.data} {...options} />;
}

type CardOptions = {
  /** Opens Details beside a running chat rather than over it. */
  newTab?: boolean;
  /** What a dry run already showed, when the agent tried it. */
  tried?: ReactNode;
  /** Runs once a first version is on, such as opening the live automation. */
  onTurnedOn?: (() => void) | undefined;
  /** What it is part of, such as a phone agent's after-call work. */
  eyebrow?: ReactNode;
};

function DraftDecisionCard({
  draft,
  newTab = false,
  tried,
  onTurnedOn,
  eyebrow,
}: { draft: JobDraftReview } & CardOptions) {
  const { t, i18n } = useLingui();
  const decision = useDraftDecision(draft, { onTurnedOn });
  const { version, start } = draft;
  const { objects, focus, starts, pending } = decision;
  const [dryRun, setDryRun] = useState(false);
  const grant = version.grantCeiling;
  const oneOff = draft.kind === 'one_off';
  const line = starts.find(({ source }) => source.kind === 'inbound_call');
  // A one-off job is its own question: its name, what it does, and Start.
  const starting = oneOff && draft.canStart && pending && !decision.jobId;
  const title = starting ? version.name : decision.title;
  const text = starting
    ? `${start?.input.startAt ? t`Runs once.` : t`Runs once, now.`} ${version.description ?? version.goal}`
    : decision.text;
  const newStarts = draft.proposals.some(({ triggerId }) => !triggerId);
  const lines = (...keys: string[]) =>
    decision.rows.filter(({ key }) => keys.includes(key)).flatMap((row) => row.lines);
  // The question already says what a new automation sends.
  const can = [
    ...(grant.records.length ? [recordsText(grant, objects, focus, i18n)] : []),
    ...(sendNoun(grant) && (oneOff || draft.baseVersionId) ? lines('messages') : []),
    ...lines('calendar', 'uses'),
  ];
  const acts = decision.rows.find(({ key }) => key === 'acts')?.lines[0];
  const simple = useSimple();
  const copy = useAutomationCopy();
  const timing = useJobTimingCopy();
  const canDry = pending && draft.canPreview && !decision.jobId;
  return (
    <DecisionCard
      eyebrow={
        oneOff ? (
          <>
            <Trans>One-off job</Trans>
            {start?.focusLabel ? (
              <>
                {' '}
                <Trans>for</Trans> <bdi>{start.focusLabel}</bdi>
              </>
            ) : null}
          </>
        ) : line?.sourceLabel ? (
          <>
            <bdi dir="ltr">{line.sourceLabel}</bdi> · {copy.afterCall}
          </>
        ) : draft.baseVersionId ? (
          version.name
        ) : (
          eyebrow
        )
      }
      title={title}
      text={
        <>
          {version.description && !draft.baseVersionId && text !== version.description ? (
            <p className="pb-1">{version.description}</p>
          ) : null}
          <p className={version.description && !oneOff ? 'text-muted-foreground' : undefined}>
            {text}
          </p>
        </>
      }
      rows={
        pending
          ? [
              ...(oneOff && start?.input.startAt
                ? [
                    {
                      label: timing.start,
                      value: <JobStartWindow startAt={start.input.startAt} />,
                    },
                  ]
                : []),
              ...(!oneOff && (!draft.baseVersionId || newStarts) && starts.length
                ? [
                    {
                      label: t`Starts`,
                      value: starts.map((rule) => (
                        <p key={JSON.stringify(rule.source)}>
                          {triggerText(
                            rule.source,
                            objects,
                            rule.mode,
                            rule.keyMode,
                            simple,
                            undefined,
                            i18n,
                          )}
                        </p>
                      )),
                    },
                  ]
                : []),
              ...(acts ? [{ label: t`Uses`, value: acts }] : []),
              ...(oneOff ? inputRows(start?.input.input, i18n) : []),
              ...(can.length ? [{ label: t`Can do`, value: can.join(' ') }] : []),
              {
                label: oneOff ? t`Limits` : line ? t`Each call` : t`Each ${focus.one}`,
                value: shortLimitsText(version.limits, sendNoun(grant), i18n),
              },
              ...(tried ? [{ label: t`Tried`, value: tried }] : []),
            ]
          : []
      }
      actions={
        <>
          {decision.done ? null : decision.primary}
          {decision.done || (newTab && draft.consentRequest !== 'requested')
            ? null
            : decision.secondary}
          {canDry && !dryRun && !tried ? (
            <Button touch onClick={() => setDryRun(true)}>
              <Trans>Dry run</Trans>
            </Button>
          ) : null}
          <Link
            className={linkClass}
            to="/jobs/drafts/$draftId"
            params={{ draftId: draft.draftId }}
            target={newTab ? '_blank' : undefined}
          >
            <Trans>Details</Trans>
          </Link>
        </>
      }
    >
      {decision.details}
      <FollowUpNotices draft={draft} />
      {decision.done}
      {decision.notices}
      {draft.canActivate ? <RemainingStarts draft={draft} objects={objects} /> : null}
      {dryRun && canDry ? <JobPreview version={version} onClose={() => setDryRun(false)} /> : null}
    </DecisionCard>
  );
}
