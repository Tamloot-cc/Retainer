import type { JobState } from '@retainer/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ClipboardList, MessageSquarePlus, Workflow } from 'lucide-react';
import { api, useWorkspace } from '../../api/client.js';
import { Badge, Button, Empty, ItemCard, ItemCards, Loading, Page, Stack } from '../../ui/index.js';
import { canStart } from '../agent/chats-search.js';
import { byCursor, failedToLoad, QueryError } from '../state.js';
import { jobsKey } from './model.js';

const states = {
  running: ['Running', 'neutral'],
  waiting: ['Waiting', 'neutral'],
  needs_you: ['Needs you', 'pending'],
  stuck: ['Stuck', 'error'],
  done: ['Done', 'success'],
  stopped: ['Stopped', 'neutral'],
  expired: ['Expired', 'neutral'],
} as const satisfies Record<
  JobState,
  readonly [string, 'neutral' | 'pending' | 'error' | 'success']
>;

export function JobStateBadge({ state }: { state: JobState }) {
  const [label, tone] = states[state];
  return <Badge tone={tone}>{label}</Badge>;
}

export function JobsPage() {
  const { session } = useWorkspace();
  const key = jobsKey(session.workspace.id);
  const jobs = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam, signal }) =>
      api.jobs({ signal, ...(pageParam ? { cursor: pageParam } : {}) }),
    ...byCursor,
  });
  const plans = useInfiniteQuery({
    queryKey: [...key, 'plans'],
    queryFn: ({ pageParam, signal }) =>
      api.jobPlans({ signal, ...(pageParam ? { cursor: pageParam } : {}) }),
    ...byCursor,
  });
  const jobRows = jobs.data?.pages.flatMap(({ items }) => items) ?? [];
  const planRows =
    plans.data?.pages.flatMap(({ items }) => items).filter((plan) => plan.kind === 'shared') ?? [];
  const inChat = canStart('job', session);
  return (
    <Page
      title="Jobs"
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
        {failedToLoad(jobs) ? (
          <QueryError error={jobs.error} retry={() => void jobs.refetch()} />
        ) : !jobs.data ? (
          <Loading>Loading jobs…</Loading>
        ) : jobRows.length ? (
          <ItemCards label="Jobs">
            {jobRows.map((job) => (
              <ItemCard
                key={job.id}
                icon={<ClipboardList size={16} aria-hidden />}
                title={job.name}
                status={<JobStateBadge state={job.state} />}
                description={
                  [job.focus?.label, job.description, job.outcome].filter(Boolean).join(' · ') ||
                  undefined
                }
                link={{ to: '/jobs/$jobId', params: { jobId: job.id } }}
              />
            ))}
          </ItemCards>
        ) : (
          <Empty
            title="No jobs yet"
            description={inChat ? 'Describe work you want to hand off in a new chat.' : undefined}
          />
        )}
        {jobs.hasNextPage ? (
          <Button disabled={jobs.isFetchingNextPage} onClick={() => void jobs.fetchNextPage()}>
            More jobs
          </Button>
        ) : null}
        {failedToLoad(plans) ? (
          <QueryError error={plans.error} retry={() => void plans.refetch()} />
        ) : null}
        {planRows.length ? (
          <ItemCards label="Shared plans">
            {planRows.map((plan) => (
              <ItemCard
                key={plan.id}
                icon={<Workflow size={16} aria-hidden />}
                title={plan.name ?? 'Untitled plan'}
                status={<Badge>{plan.status}</Badge>}
                description={plan.description ?? undefined}
                link={{ to: '/jobs/plans/$planId', params: { planId: plan.id } }}
              />
            ))}
          </ItemCards>
        ) : null}
        {plans.hasNextPage ? (
          <Button disabled={plans.isFetchingNextPage} onClick={() => void plans.fetchNextPage()}>
            More plans
          </Button>
        ) : null}
      </Stack>
    </Page>
  );
}
