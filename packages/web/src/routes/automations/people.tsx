import { Trans, useLingui } from '@lingui/react/macro';
import type {
  AutomationOverview,
  JobPlanDetail,
  JobPlanStats,
  JobPlanVersion,
  JobView,
} from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Fragment, type ReactNode, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Empty, Loading, Notice } from '../../ui/index.js';
import { RunMap } from '../../ui/run-map.js';
import { JobDialog } from '../jobs/dialog.js';
import { planKey, useJobWords, useRefreshJobs } from '../jobs/model.js';
import {
  endedJobText,
  type FocusWords,
  liveJobText,
  startText,
  whenText,
  withArticle,
} from '../jobs/plain.js';
import { JobRecordStart, useJobRecordActions } from '../jobs/record-start.js';
import { endedTotal, JobErrorBadge } from '../jobs/state.js';
import { RecordSelect } from '../pages/record-select.js';
import { byCursor, QueryError } from '../state.js';
import { channelDoes, channelIcons, channelNames, contactText, firstName } from './channel.js';
import { OperationFailure } from './failure.js';
import type { SetupSection } from './one.js';
import { Segments } from './segments.js';

/** Where it starts, how it reaches people, and where it ends. Each part leads to its setup. */
export function AutomationMap({
  overview,
  plan,
  active,
  focus,
  onOpen,
}: {
  overview: AutomationOverview;
  plan: JobPlanDetail | undefined;
  active: JobPlanVersion | undefined;
  focus: FocusWords;
  onOpen: (section: SetupSection) => void;
}) {
  const { t, i18n } = useLingui();
  const { objects } = useJobWords(!!plan);
  const rules = (plan?.triggers ?? []).filter(
    ({ mode, status }) => mode === 'start' && status !== 'disabled',
  );
  const [first] = rules;
  const rule = first && startText(first.source, objects, first.mode, first.keyMode, i18n);
  const more = rules.length - 1;
  const starts = rule
    ? { titles: [rule.title], text: more > 0 ? t`And ${more} more` : rule.text }
    : active?.recordAction
      ? { titles: [t`When someone starts it`], text: t`From the ${focus.one}’s page` }
      : active
        ? { titles: [t`When someone or an agent starts it`], text: null }
        : { titles: [t`When someone gets in touch`], text: null };
  const ends = active
    ? { titles: [active.completionCriteria], text: null }
    : { titles: [t`When the conversation ends`], text: t`It doesn’t follow up` };
  return (
    <RunMap
      label={t`How it runs`}
      starts={{ label: t`Starts`, ...starts, onOpen: () => onOpen('starts') }}
      reaches={overview.follows ? t`Reaches ${focus.many} by` : t`Reaches people by`}
      channels={overview.channels.map((channel) => ({
        key: channel.kind,
        icon: channelIcons[channel.kind],
        name: i18n._(channelNames[channel.kind]),
        address: channel.addresses.join(', ') || (channel.webLink ? t`From a web page` : ''),
        does: channelDoes(channel, i18n),
        onOpen: () => onOpen(channel.kind),
      }))}
      nobody={
        <p>
          <span className="block font-medium">
            <Trans>Nobody</Trans>
          </span>
          <span className="text-muted-foreground">
            <Trans>It only works inside Retainer.</Trans>
          </span>
        </p>
      }
      ends={{ label: t`Ends`, ...ends, onOpen: () => onOpen('starts') }}
    />
  );
}

const columns =
  '@[46rem]/automation-people:grid @[46rem]/automation-people:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_minmax(0,11.5rem)_9rem] @[46rem]/automation-people:gap-x-5';

/** The records it works on: in progress (what needs a person first) or ended. */
export function AutomationPeople({
  overview,
  plan,
  active,
  stats,
  focus,
  show,
  setShow,
}: {
  overview: AutomationOverview;
  plan: JobPlanDetail;
  active: JobPlanVersion;
  stats: JobPlanStats | undefined;
  focus: FocusWords;
  show: 'live' | 'ended';
  setShow: (next: 'live' | 'ended') => void;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const key = planKey(session.workspace.id, plan.id);
  const running = overview.state === 'on';
  const control = plan.actions.retry.ok && plan.activeVersionId ? plan.activeVersionId : null;
  const [message, setMessage] = useState<string>();
  const live = show === 'live';
  // What needs a person is pinned first. Neither is read when the counts say there is none.
  const asking = useQuery({
    queryKey: [...key, 'jobs', 'needs_you', 50],
    queryFn: ({ signal }) => api.jobs({ signal, planId: plan.id, state: 'needs_you', limit: 50 }),
    enabled: live && overview.jobs.needsYou > 0,
  });
  const failing = useQuery({
    queryKey: [...key, 'jobs', 'failing', 50],
    queryFn: ({ signal }) => api.jobs({ signal, planId: plan.id, failing: true, limit: 50 }),
    enabled: live && (stats?.failing ?? 1) > 0,
  });
  const jobs = useInfiniteQuery({
    queryKey: [...key, 'jobs', show],
    queryFn: ({ pageParam, signal }) =>
      api.jobs({
        signal,
        planId: plan.id,
        ended: !live,
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    ...byCursor,
  });
  const { timeZone } = useJobWords();
  const refresh = useRefreshJobs();
  const retryAll = useMutation({
    mutationFn: () => api.retryJobPlanJobs(plan.id, control ?? ''),
    onSuccess: async (result) => {
      setMessage(t`${result.affectedJobs} put back in line`);
      await refresh();
    },
  });
  const pinned = live
    ? [
        ...new Map(
          [...(asking.data?.items ?? []), ...(failing.data?.items ?? [])].map((job) => [
            job.id,
            job,
          ]),
        ).values(),
      ]
    : [];
  const rows = [
    ...pinned,
    ...(jobs.data?.pages.flatMap(({ items }) => items) ?? []).filter(
      (job) => !pinned.some((pin) => pin.id === job.id),
    ),
  ];
  const failingCount = stats?.failing ?? failing.data?.items.length ?? 0;
  const now = new Date();
  const headings = live
    ? [
        overview.follows?.one ?? t({ message: 'Run', context: 'One run of an automation' }),
        t`Where it stands`,
        t`Last contact`,
        t`Next step`,
      ]
    : [
        overview.follows?.one ?? t({ message: 'Run', context: 'One run of an automation' }),
        t`How it ended`,
        t`Last contact`,
        t`Ended`,
      ];
  return (
    <section className="flex flex-col gap-4" aria-label={overview.follows?.many ?? t`Runs`}>
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        <Segments
          label={t`What to show`}
          value={show}
          onChange={setShow}
          items={[
            { value: 'live', label: t`In progress`, count: overview.jobs.active },
            {
              value: 'ended',
              label: t`Ended`,
              count: stats ? endedTotal(stats) : overview.jobs.ended,
            },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          {live && control && failingCount > 1 ? (
            <Button touch disabled={retryAll.isPending} onClick={() => retryAll.mutate()}>
              {retryAll.isPending ? t`Retrying…` : t`Retry all ${failingCount}`}
            </Button>
          ) : null}
          {running && active.recordAction ? <StartForRecord plan={plan} focus={focus} /> : null}
        </div>
      </div>
      {retryAll.error ? <Notice error>{<OperationFailure error={retryAll.error} />}</Notice> : null}
      {message ? <Notice>{message}</Notice> : null}
      {jobs.error ? (
        <QueryError
          error={jobs.error}
          title={t`Couldn’t load the list`}
          retry={() => void jobs.refetch()}
          retrying={jobs.isFetching}
        />
      ) : null}
      {jobs.isPending ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : null}
      {jobs.data && !rows.length ? (
        <Empty title={live ? t`None in progress` : t`None have ended yet`} />
      ) : null}
      {rows.length ? (
        <div className="@container/automation-people text-sm">
          <div aria-hidden className={`hidden px-4 pb-2 text-xs text-muted-foreground ${columns}`}>
            {headings.map((heading) => (
              <span key={heading}>{heading}</span>
            ))}
          </div>
          <ul
            aria-label={live ? t`In progress` : t`Ended`}
            className="divide-y divide-border rounded-xl border border-border"
          >
            {rows.map((job) => (
              <PersonRow
                key={job.id}
                job={job}
                ended={!live}
                running={running}
                headings={headings}
                now={now}
                timeZone={timeZone}
                onRetried={refresh}
              />
            ))}
          </ul>
        </div>
      ) : null}
      {jobs.hasNextPage ? (
        <div>
          <Button disabled={jobs.isFetchingNextPage} onClick={() => void jobs.fetchNextPage()}>
            {jobs.isFetchingNextPage ? t`Loading…` : t`Show more`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function PersonRow({
  job,
  ended,
  running,
  headings,
  now,
  timeZone,
  onRetried,
}: {
  job: JobView;
  ended: boolean;
  /** The automation is on, so a next step will really happen then. */
  running: boolean;
  headings: string[];
  now: Date;
  timeZone: string | undefined;
  onRetried: () => Promise<unknown>;
}) {
  const { t, i18n } = useLingui();
  const retry = useMutation({ mutationFn: () => api.retryJob(job.id), onSuccess: onRetried });
  const needsYou = !ended && job.state === 'needs_you';
  const label = job.focus ? (job.focus.label ?? t`Untitled record`) : null;
  const title = label ?? whenText(job.startedAt, now, timeZone, i18n);
  const end = ended ? endedJobText(job, now, timeZone, i18n) : null;
  const stands = end
    ? end.reason
    : job.error
      ? liveJobText(job, now, timeZone, i18n)
      : (job.standing ?? liveJobText(job, now, timeZone, i18n));
  const contact = job.lastContact;
  const Icon = contact ? channelIcons[contact.channel] : null;
  const next = end ? (
    end.when
  ) : needsYou ? (
    <Button variant="primary" asChild touch>
      <Link to="/jobs/$jobId" params={{ jobId: job.id }}>
        <Trans>Answer</Trans>
      </Link>
    </Button>
  ) : job.actions.retry.ok ? (
    <Button touch disabled={retry.isPending} onClick={() => retry.mutate()}>
      {retry.isPending ? t`Retrying…` : t`Retry`}
    </Button>
  ) : !running ? (
    t`Waits until you resume`
  ) : job.error ? null : job.timer ? (
    whenText(job.timer.at, now, timeZone, i18n)
  ) : job.state === 'running' ? null : (
    t`When there is news`
  );
  const cell = (index: number, children: ReactNode) =>
    children ? (
      <div className="min-w-0">
        <span className="text-xs text-muted-foreground @[46rem]/automation-people:hidden">
          {headings[index]}
        </span>
        <div className="wrap-anywhere">{children}</div>
      </div>
    ) : (
      <div className="hidden @[46rem]/automation-people:block" />
    );
  return (
    <li className={`flex flex-col gap-3 px-4 py-3 ${columns}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 @[46rem]/automation-people:flex-col @[46rem]/automation-people:items-start">
        <Link
          to="/jobs/$jobId"
          params={{ jobId: job.id }}
          className="inline-flex items-center font-medium wrap-anywhere hover:underline focus-visible:underline pointer-coarse:min-h-11"
        >
          <bdi>{title}</bdi>
        </Link>
        {needsYou ? (
          <Badge tone="pending">
            <Trans>Needs you</Trans>
          </Badge>
        ) : null}
        {!ended && job.error ? <JobErrorBadge error={job.error} /> : null}
      </div>
      {cell(
        1,
        <Fragment>
          <p dir="auto">{stands}</p>
          {retry.error ? (
            <p className="text-destructive">{<OperationFailure error={retry.error} />}</p>
          ) : null}
        </Fragment>,
      )}
      {cell(
        2,
        contact && Icon ? (
          <div className="flex gap-2">
            <Icon size={15} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <p>{contactText(contact, firstName(label), i18n)}</p>
              <p className="text-muted-foreground tabular-nums">
                {whenText(contact.at, now, timeZone, i18n)}
              </p>
            </div>
          </div>
        ) : null,
      )}
      {cell(3, next)}
    </li>
  );
}

/** Picks a record, then shows the review the record's own page shows. */
function StartForRecord({ plan, focus }: { plan: JobPlanDetail; focus: FocusWords }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const objectId = plan.versions.find(({ id }) => id === plan.activeVersionId)?.recordAction
    ?.objectTypeId;
  const object = objectId ? objects.get(objectId)?.view.nameSingular : undefined;
  const actions = useJobRecordActions(object ?? '', !!object && canMutate(session));
  const action = actions.data?.items.find(({ planId }) => planId === plan.id);
  const [choosing, setChoosing] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [starting, setStarting] = useState<string>();
  if (!action || !object) return null;
  const one = withArticle(focus.one, i18n);
  return (
    <>
      <Button touch onClick={() => setChoosing(true)}>
        {t`Start for ${one}`}
      </Button>
      {choosing ? (
        <JobDialog
          title={t`Start for ${one}`}
          pending={false}
          onClose={() => {
            setChoosing(false);
            setChosen(null);
          }}
        >
          <RecordSelect
            label={focus.one}
            object={object}
            placeholder={t`Search by name…`}
            value={chosen}
            onChange={setChosen}
          />
          <div className="flex justify-end gap-2">
            <Button
              touch
              variant="primary"
              disabled={!chosen}
              onClick={() => {
                if (!chosen) return;
                setChoosing(false);
                setStarting(chosen);
                setChosen(null);
              }}
            >
              <Trans>Continue</Trans>
            </Button>
          </div>
        </JobDialog>
      ) : null}
      {starting ? (
        <JobRecordStart
          action={action}
          recordIds={[starting]}
          onClose={() => setStarting(undefined)}
        />
      ) : null}
    </>
  );
}
