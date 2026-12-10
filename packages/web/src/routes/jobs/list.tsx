import type { JobPlan } from '@retainer/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { MessageSquarePlus } from 'lucide-react';
import { api, useWorkspace } from '../../api/client.js';
import { EntryList } from '../../ui/entry.js';
import { Button, Empty, GroupCard, Loading, Page, Section, Stack } from '../../ui/index.js';
import { canStart } from '../agent/chats-search.js';
import { byCursor, failedToLoad, QueryError } from '../state.js';
import { jobsKey } from './model.js';
import { JobRow, LiveCounts, liveTotal, PlanStatusBadge } from './state.js';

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
  const inChat = canStart('job', session);
  return (
    <Page
      title="Jobs"
      description="Each plan runs one job per record. Open a plan to see all its jobs."
      actions={
        <>
          {session.routinesAvailable ? (
            <Button asChild variant="outline">
              <Link to="/routines">Existing routines</Link>
            </Button>
          ) : null}
          {inChat ? (
            <Button asChild>
              <Link to="/chat" search={{ new: 'job' }}>
                <MessageSquarePlus size={14} /> New job
              </Link>
            </Button>
          ) : null}
        </>
      }
    >
      <Stack>
        {failedToLoad(plans) ? (
          <QueryError error={plans.error} retry={() => void plans.refetch()} />
        ) : !plans.data || (!oneOff.data && !failedToLoad(oneOff)) ? (
          <Loading>Loading jobs…</Loading>
        ) : !shared.length && !oneOffJobs.length && !otherJobs.length ? (
          <Empty
            title="No jobs yet"
            description={inChat ? 'Describe work you want to hand off in a new chat.' : undefined}
          />
        ) : null}
        {shared.length ? (
          <Section title="Plans">
            <Stack>
              {shared.map((plan) => (
                <PlanGroup key={plan.id} plan={plan} />
              ))}
            </Stack>
          </Section>
        ) : null}
        {plans.hasNextPage ? (
          <Button disabled={plans.isFetchingNextPage} onClick={() => void plans.fetchNextPage()}>
            More plans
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
        {otherLive.hasNextPage ? (
          <Button
            disabled={otherLive.isFetchingNextPage}
            onClick={() => void otherLive.fetchNextPage()}
          >
            More live jobs
          </Button>
        ) : null}
        {failedToLoad(oneOff) ? (
          <QueryError error={oneOff.error} retry={() => void oneOff.refetch()} />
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
        {oneOff.hasNextPage ? (
          <Button disabled={oneOff.isFetchingNextPage} onClick={() => void oneOff.fetchNextPage()}>
            More one-off jobs
          </Button>
        ) : null}
      </Stack>
    </Page>
  );
}

/** How many jobs of a plan the list shows before "See all". */
const shownJobs = 5;

/** A plan with its live jobs counted by state, its Stuck jobs, then its latest jobs. */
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
  const latest = useQuery({
    queryKey: [...key, 'jobs', 'latest'],
    queryFn: ({ signal }) => api.jobs({ signal, planId: plan.id, limit: shownJobs }),
  });
  const stuck = stats.data?.live.stuck ?? stuckJobs.data?.items.length ?? 0;
  const rows = [
    ...(stuckJobs.data?.items ?? []),
    ...(latest.data?.items ?? []).filter(
      (job) => !stuckJobs.data?.items.some(({ id }) => id === job.id),
    ),
  ].slice(0, shownJobs);
  const live = stats.data ? liveTotal(stats.data) : 0;
  const ended = stats.data?.ended.reduce((sum, { count }) => sum + count, 0) ?? 0;
  const total = live + ended;
  return (
    <GroupCard
      title={plan.name ?? 'Untitled plan'}
      link={{ to: '/jobs/plans/$planId', params: { planId: plan.id } }}
      tone={plan.status === 'paused' || stuck > 0 ? 'attention' : 'neutral'}
      status={
        <>
          <PlanStatusBadge plan={plan} />
          {stats.data ? <LiveCounts stats={stats.data} /> : null}
        </>
      }
      description={plan.description}
      footer={
        total > rows.length ? (
          <Link to="/jobs/plans/$planId" params={{ planId: plan.id }} className="underline">
            See all {total} jobs
          </Link>
        ) : undefined
      }
    >
      {rows.length ? (
        <EntryList label={`Jobs of ${plan.name ?? 'this plan'}`}>
          {rows.map((job) => (
            <JobRow key={job.id} job={job} />
          ))}
        </EntryList>
      ) : undefined}
    </GroupCard>
  );
}
