import type { JobPlan } from '@retainer/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronRight, MessageSquarePlus } from 'lucide-react';
import { api, useWorkspace } from '../../api/client.js';
import { EntryList } from '../../ui/entry.js';
import { Button, Empty, Loading, Page, Section, Stack } from '../../ui/index.js';
import { canStart } from '../agent/chats-search.js';
import { byCursor, QueryError } from '../state.js';
import { jobsKey } from './model.js';
import { endedTotal, JobRow, LiveCounts, liveTotal, PlanStatusBadge } from './state.js';

/** Plans that need a person come first: paused ones, then the rest in their order. */
const attentionFirst = (plans: JobPlan[]) =>
  [...plans].sort(
    (a, b) =>
      Number(b.status === 'paused') - Number(a.status === 'paused') ||
      Number(a.status === 'archived') - Number(b.status === 'archived'),
  );

export function JobsPage() {
  const { session } = useWorkspace();
  const key = jobsKey(session.workspace.id);
  const plans = useInfiniteQuery({
    queryKey: [...key, 'plans'],
    queryFn: ({ pageParam, signal }) =>
      api.jobPlans({ signal, kind: 'shared', ...(pageParam ? { cursor: pageParam } : {}) }),
    ...byCursor,
  });
  const oneOff = useInfiniteQuery({
    queryKey: [...key, 'one-off'],
    queryFn: ({ pageParam, signal }) =>
      api.jobs({ signal, planKind: 'one_off', ...(pageParam ? { cursor: pageParam } : {}) }),
    ...byCursor,
  });
  // Live jobs whose plan the caller can no longer see, such as a plan archived
  // while its jobs carry on.
  const otherLive = useInfiniteQuery({
    queryKey: [...key, 'other-live'],
    queryFn: ({ pageParam, signal }) =>
      api.jobs({
        signal,
        planHidden: true,
        ended: false,
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    ...byCursor,
  });
  const shared = attentionFirst(plans.data?.pages.flatMap(({ items }) => items) ?? []);
  const otherJobs = otherLive.data?.pages.flatMap(({ items }) => items) ?? [];
  const oneOffJobs = oneOff.data?.pages.flatMap(({ items }) => items) ?? [];
  const empty =
    plans.isSuccess &&
    otherLive.isSuccess &&
    oneOff.isSuccess &&
    !shared.length &&
    !otherJobs.length &&
    !oneOffJobs.length;
  const inChat = canStart('job', session);
  return (
    <Page
      title="Jobs"
      actions={
        <>
          {session.routinesAvailable ? (
            <Button asChild variant="outline" touch>
              <Link to="/routines" aria-label="Existing routines">
                <span className="max-[360px]:hidden">Existing routines</span>
                <span className="min-[361px]:hidden">Routines</span>
              </Link>
            </Button>
          ) : null}
          {inChat ? (
            <Button variant="primary" asChild touch>
              <Link to="/chat" search={{ new: 'job' }}>
                <MessageSquarePlus size={14} /> New job
              </Link>
            </Button>
          ) : null}
        </>
      }
    >
      <Stack>
        {empty ? (
          <Empty
            title="No jobs yet"
            description={inChat ? 'Describe work you want to hand off in a new chat.' : undefined}
          />
        ) : null}
        {(
          [
            ['shared plans', plans],
            ['other live jobs', otherLive],
            ['one-off jobs', oneOff],
          ] as const
        ).map(([label, query]) =>
          query.isFetchNextPageError ? (
            <QueryError
              key={label}
              error={query.error}
              title={`Couldn’t load more ${label}`}
              retry={() => void query.fetchNextPage()}
              retrying={query.isFetching}
            />
          ) : query.error ? (
            <QueryError
              key={label}
              error={query.error}
              title={query.data ? `Couldn’t refresh ${label}` : `Couldn’t load ${label}`}
              stale={query.data ? 'Showing the last loaded results.' : undefined}
              retry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          ) : query.isPending ? (
            <Loading key={label}>Loading {label}…</Loading>
          ) : null,
        )}
        {shared.length ? (
          <Section title="Plans">
            <div className="divide-y divide-border rounded-xl border border-border">
              {shared.map((plan) => (
                <PlanGroup key={plan.id} plan={plan} />
              ))}
            </div>
          </Section>
        ) : null}
        {plans.hasNextPage && !plans.isFetchNextPageError ? (
          <Button disabled={plans.isFetching} onClick={() => void plans.fetchNextPage()}>
            {plans.isFetchingNextPage ? 'Loading…' : 'More plans'}
          </Button>
        ) : null}
        {otherJobs.length ? (
          <Section
            title="Other live jobs"
            hint="Jobs still running for plans this list doesn’t show, such as an archived plan."
          >
            <EntryList label="Other live jobs">
              {otherJobs.map((job) => (
                <JobRow key={job.id} job={job} name="plan" />
              ))}
            </EntryList>
          </Section>
        ) : null}
        {otherLive.hasNextPage && !otherLive.isFetchNextPageError ? (
          <Button disabled={otherLive.isFetching} onClick={() => void otherLive.fetchNextPage()}>
            {otherLive.isFetchingNextPage ? 'Loading…' : 'More live jobs'}
          </Button>
        ) : null}
        {oneOffJobs.length ? (
          <Section title="One-off jobs">
            <EntryList label="One-off jobs">
              {oneOffJobs.map((job) => (
                <JobRow key={job.id} job={job} name="plan" />
              ))}
            </EntryList>
          </Section>
        ) : null}
        {oneOff.hasNextPage && !oneOff.isFetchNextPageError ? (
          <Button disabled={oneOff.isFetching} onClick={() => void oneOff.fetchNextPage()}>
            {oneOff.isFetchingNextPage ? 'Loading…' : 'More one-off jobs'}
          </Button>
        ) : null}
      </Stack>
    </Page>
  );
}

/** How many Stuck jobs of a plan the list shows before "See all". */
const shownJobs = 5;

/** A plan with its live jobs counted by state, and its Stuck jobs. */
function PlanGroup({ plan }: { plan: JobPlan }) {
  const { session } = useWorkspace();
  const key = [...jobsKey(session.workspace.id), 'plan', plan.id];
  // Counts are for an admin or the plan's owner; others see the plan's jobs without them.
  const stats = useQuery({
    queryKey: [...key, 'stats'],
    queryFn: ({ signal }) => api.jobPlanStats(plan.id, signal),
    retry: false,
  });
  // Stuck jobs come first, read without the counts so anyone sees the ones they can open.
  const stuckJobs = useQuery({
    queryKey: [...key, 'jobs', 'stuck', shownJobs],
    queryFn: ({ signal }) =>
      api.jobs({ signal, planId: plan.id, state: 'stuck', limit: shownJobs }),
  });
  const stuck = stuckJobs.data?.items ?? [];
  const total = stats.data ? liveTotal(stats.data) + endedTotal(stats.data) : 0;
  const title = plan.name ?? 'Untitled plan';
  return (
    <section aria-label={title}>
      <Link
        to="/jobs/plans/$planId"
        params={{ planId: plan.id }}
        className="flex items-center gap-3 px-4 py-3 hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
          <div className="min-w-0 flex-1">
            <h3 dir="auto" className="break-words font-medium">
              {title}
            </h3>
            {plan.description ? (
              <p
                dir="auto"
                className="mt-0.5 line-clamp-2 break-words text-sm text-muted-foreground"
              >
                {plan.description}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:max-w-[45%] sm:justify-end">
            {stats.data ? <LiveCounts stats={stats.data} /> : null}
            <PlanStatusBadge plan={plan} />
          </div>
        </div>
        <ChevronRight
          size={16}
          className="shrink-0 text-muted-foreground rtl:rotate-180"
          aria-hidden
        />
      </Link>
      {stuck.length ? (
        <div className="mx-4 mb-3 rounded-lg border border-warning/40 px-3">
          <EntryList label={`Jobs of ${title}`}>
            {stuck.map((job) => (
              <JobRow key={job.id} job={job} />
            ))}
          </EntryList>
          {total > stuck.length ? (
            <Link
              to="/jobs/plans/$planId"
              params={{ planId: plan.id }}
              className="block pb-2 text-sm underline"
            >
              See all {total} jobs
            </Link>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
