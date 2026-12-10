import type { JobActionView, JobDetail } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, Notice, Page, Stack } from '../../ui/index.js';
import { byCursor, QueryError } from '../state.js';
import { JobAccess } from './approval.js';
import { JobStateBadge } from './list.js';
import { jobsKey } from './model.js';

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const isLive = (job: JobDetail) => !['done', 'stopped', 'expired'].includes(job.state);

function JobTime({ value }: { value: string }) {
  return <time dateTime={value}>{date.format(new Date(value))}</time>;
}

export function JobPage() {
  const { jobId } = useParams({ from: '/jobs/$jobId' });
  const { session } = useWorkspace();
  const workspaceId = session.workspace.id;
  const client = useQueryClient();
  const queryKey = useMemo(() => [...jobsKey(workspaceId), jobId], [workspaceId, jobId]);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.job(jobId, signal),
    refetchInterval: ({ state }) => (state.data && isLive(state.data) ? 5000 : false),
  });
  const { dataUpdatedAt } = query;
  useEffect(() => {
    if (!dataUpdatedAt) return;
    // The final background update also refreshes history before polling stops.
    void client.invalidateQueries(
      { queryKey, predicate: (entry) => entry.queryKey.length > queryKey.length },
      { cancelRefetch: false },
    );
  }, [client, queryKey, dataUpdatedAt]);
  if (!query.data)
    return (
      <Page title="Job">
        {query.error ? (
          <QueryError error={query.error} retry={() => void query.refetch()} />
        ) : (
          <Loading>Loading job…</Loading>
        )}
      </Page>
    );
  return <JobContents key={jobId} job={query.data} queryKey={queryKey} />;
}

function JobContents({ job, queryKey }: { job: JobDetail; queryKey: readonly string[] }) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: queryKey.slice(0, -1) });
  const control = useMutation({
    mutationFn: (action: 'stop' | 'retry') =>
      action === 'stop' ? api.stopJob(job.id) : api.retryJob(job.id),
    onSuccess: (updated) => {
      client.setQueryData(queryKey, updated);
      void refresh();
    },
  });
  const live = isLive(job);
  return (
    <Page
      title={job.name}
      {...(job.description ? { description: job.description } : {})}
      actions={
        job.canControl && live ? (
          <div className="flex flex-wrap gap-2">
            {job.state === 'stuck' ? (
              <Button disabled={control.isPending} onClick={() => control.mutate('retry')}>
                Retry job
              </Button>
            ) : null}
            <Button
              variant="outline"
              disabled={control.isPending}
              onClick={() => control.mutate('stop')}
            >
              Stop job
            </Button>
          </div>
        ) : undefined
      }
    >
      <Stack>
        <Link className="w-fit text-sm underline" to="/jobs">
          All jobs
        </Link>
        <div>
          <JobStateBadge state={job.state} />
        </div>
        {control.error ? <Notice error>{control.error.message}</Notice> : null}
        {job.stateReason ? <Notice announce={false}>{job.stateReason}</Notice> : null}
        <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
          <dt className="font-medium">Instructions</dt>
          <dd dir="auto" className="whitespace-pre-wrap break-words">
            {job.goal}
          </dd>
          <dt className="font-medium">Finished when</dt>
          <dd>{job.completionCriteria}</dd>
          <dt className="font-medium">Started</dt>
          <dd>
            <JobTime value={job.startedAt} />
          </dd>
          {job.focus ? (
            <>
              <dt className="font-medium">Record</dt>
              <dd>{job.focus.label ?? 'Untitled record'}</dd>
            </>
          ) : null}
          {job.outcome ? (
            <>
              <dt className="font-medium">Outcome</dt>
              <dd>{job.outcome}</dd>
            </>
          ) : null}
          {job.timer ? (
            <>
              <dt className="font-medium">Next look</dt>
              <dd>
                <JobTime value={job.timer.at} /> · {job.timer.reason}
              </dd>
            </>
          ) : null}
          <dt className="font-medium">Runs</dt>
          <dd>
            {job.runsStarted} of {job.limits.maxRuns}
          </dd>
          <dt className="font-medium">Sends</dt>
          <dd>
            {job.sendCount} of {job.limits.maxSends}
          </dd>
          <dt className="font-medium">Access</dt>
          <dd className="min-w-0 break-words">
            <JobAccess access={job.access} />
          </dd>
        </dl>
        {job.question ? (
          <Notice announce={false}>
            <Link to="/review" search={{ tab: 'jobQuestions' }}>
              Answer in Review
            </Link>
          </Notice>
        ) : null}
        {job.canControl && live ? <JobNote jobId={job.id} onSent={refresh} /> : null}
        <JobHistory job={job} queryKey={queryKey} refresh={refresh} />
      </Stack>
    </Page>
  );
}

function JobNote({ jobId, onSent }: { jobId: string; onSent: () => Promise<void> }) {
  const id = useId();
  const [text, setText] = useState('');
  const request = useRef<{ text: string; key: string } | null>(null);
  const note = useMutation({
    mutationFn: ({ text, key }: { text: string; key: string }) =>
      api.deliverToJob(jobId, text, key),
    onSuccess: () => {
      request.current = null;
      setText('');
      void onSent();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const message = text.trim();
    if (!message || note.isPending) return;
    if (request.current?.text !== message)
      request.current = { text: message, key: crypto.randomUUID() };
    note.mutate(request.current);
  };
  return (
    <form className="grid gap-2" onSubmit={submit}>
      <label className="text-sm font-medium" htmlFor={id}>
        Tell the job something new
      </label>
      <textarea
        id={id}
        className="min-h-20 rounded-md border border-border bg-background p-2 text-sm"
        maxLength={4000}
        required
        disabled={note.isPending}
        value={text}
        onChange={(event) => setText(event.currentTarget.value)}
      />
      <Button type="submit" className="w-fit" disabled={note.isPending || !text.trim()}>
        Send note
      </Button>
      {note.error ? (
        <Notice error>{note.error.message}</Notice>
      ) : note.isSuccess ? (
        <Notice>Note sent</Notice>
      ) : null}
    </form>
  );
}

function JobHistory({
  job,
  queryKey,
  refresh,
}: {
  job: JobDetail;
  queryKey: readonly string[];
  refresh: () => Promise<void>;
}) {
  const runs = useInfiniteQuery({
    queryKey: [...queryKey, 'runs'],
    queryFn: ({ pageParam, signal }) =>
      api.jobRuns(job.id, { signal, ...(pageParam ? { cursor: pageParam } : {}) }),
    ...byCursor,
  });
  const actions = useInfiniteQuery({
    queryKey: [...queryKey, 'actions'],
    queryFn: ({ pageParam, signal }) =>
      api.jobActions(job.id, { signal, ...(pageParam ? { cursor: pageParam } : {}) }),
    ...byCursor,
  });
  const runRows = runs.data?.pages.flatMap(({ items }) => items) ?? [];
  const actionRows = actions.data?.pages.flatMap(({ items }) => items) ?? [];
  return (
    <>
      <section className="space-y-2">
        <h2 className="font-semibold">Runs</h2>
        {runs.error ? <QueryError error={runs.error} retry={() => void runs.refetch()} /> : null}
        {runs.data && !runRows.length ? (
          <p className="text-sm text-muted-foreground">No runs yet</p>
        ) : null}
        <ol className="divide-y divide-border">
          {runRows.map((run) => (
            <li key={run.id} className="py-2 text-sm">
              <span className="font-medium">Run {run.number}</span>
              {' · '}
              <JobTime value={run.claimedAt} />
              <p>
                {run.logLine ??
                  run.failureCode ??
                  (run.state === 'leased' ? 'Running' : run.state.replaceAll('_', ' '))}
              </p>
            </li>
          ))}
        </ol>
        {runs.hasNextPage ? (
          <Button disabled={runs.isFetchingNextPage} onClick={() => void runs.fetchNextPage()}>
            More runs
          </Button>
        ) : null}
      </section>
      <section className="space-y-2">
        <h2 className="font-semibold">Actions</h2>
        {actions.error ? (
          <QueryError error={actions.error} retry={() => void actions.refetch()} />
        ) : null}
        {actions.data && !actionRows.length ? (
          <p className="text-sm text-muted-foreground">No actions yet</p>
        ) : null}
        <ul className="divide-y divide-border">
          {actionRows.map((action) => (
            <li key={action.id} className="space-y-1 py-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{action.operation}</span>
                <Badge tone={action.status === 'unknown' ? 'pending' : 'neutral'}>
                  {action.status}
                </Badge>
                <JobTime value={action.createdAt} />
              </div>
              {action.errorCode ? <p>{action.errorCode}</p> : null}
              {action.status === 'unknown' && action.retryRequestHash ? (
                <ActionRetry jobId={job.id} action={action} refresh={refresh} />
              ) : null}
            </li>
          ))}
        </ul>
        {actions.hasNextPage ? (
          <Button
            disabled={actions.isFetchingNextPage}
            onClick={() => void actions.fetchNextPage()}
          >
            More actions
          </Button>
        ) : null}
      </section>
    </>
  );
}

function ActionRetry({
  jobId,
  action,
  refresh,
}: {
  jobId: string;
  action: JobActionView;
  refresh: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  const [key] = useState(() => crypto.randomUUID());
  const retry = useMutation({
    mutationFn: (expectedRequestHash: string) =>
      api.retryJobAction(jobId, action.id, { expectedRequestHash, acknowledgeUnknown: true }, key),
    onSuccess: () => void refresh(),
  });
  return (
    <>
      <Button
        disabled={retry.isPending || retry.isSuccess}
        onClick={() => dialog.current?.showModal()}
      >
        Review retry
      </Button>
      <dialog
        ref={dialog}
        aria-labelledby={title}
        aria-describedby={description}
        className="m-auto max-w-sm rounded-lg border border-border bg-popover p-4 text-foreground backdrop:bg-black/45 modal:overscroll-contain backdrop:overflow-hidden backdrop:overscroll-contain"
      >
        <h1 id={title} className="font-semibold">
          Authorize another attempt?
        </h1>
        <p id={description} className="my-3 text-sm">
          The first attempt may have reached the provider. Retrying could repeat it.
        </p>
        <form method="dialog" className="flex justify-end gap-2">
          <Button type="submit" variant="outline" autoFocus>
            Cancel
          </Button>
          <Button
            type="submit"
            onClick={() => {
              if (action.retryRequestHash) retry.mutate(action.retryRequestHash);
            }}
          >
            Authorize retry
          </Button>
        </form>
      </dialog>
      {retry.error ? (
        <Notice error>{retry.error.message}</Notice>
      ) : retry.isSuccess ? (
        <Notice>Retry authorized</Notice>
      ) : null}
    </>
  );
}
