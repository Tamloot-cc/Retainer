import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail, PageSubmission } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { useUiFormat } from '../../locales/format.js';
import {
  ActionGroup,
  Button,
  Checkbox,
  Dialog,
  Empty,
  Loading,
  Muted,
  Section,
} from '../../ui/index.js';
import { byCursor, QueryError, ReadMore, recordTitle, useReport } from '../state.js';
import { Answers } from './preview.js';
import { RecordSelect } from './record-select.js';
import { RestoreReport } from './restore-report.js';
import { PageRecordLink, PagesFailure, pagesKey, usePagesSearch, VisibleData } from './shared.js';

/** Answers to one page. */
export function Submissions({ page }: { page: PageDetail }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const { search, setSearch } = usePagesSearch();
  const { about, link, deleted } = search;
  const filters = { page: page.id, record: about, link, deleted };
  const list = useInfiniteQuery({
    queryKey: [...pagesKey(session.workspace.id), 'submissions', filters],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.pageSubmissions({
          ...filters,
          cursor: context.pageParam,
          signal: context.signal,
        }),
      ),
    ...byCursor,
  });
  const items = list.data?.pages.flatMap((part) => part.items) ?? [];
  const filtered = !!about || !!link;
  const forRecords = !!page.object || page.versions.some(({ object }) => object);
  return (
    <div className="grid gap-4">
      {link ? (
        <Muted>
          <Trans>Only answers sent through one link.</Trans>
        </Muted>
      ) : forRecords || filtered ? (
        <div className="max-w-sm">
          <RecordSelect
            label={t`Person or record`}
            placeholder={t`Any person or record`}
            value={about ?? null}
            onChange={(record) => setSearch({ about: record })}
          />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <Checkbox
          label={t`Show deleted answers`}
          checked={!!deleted}
          onChange={(event) => setSearch({ deleted: event.target.checked || undefined })}
        />
        {filtered ? (
          <Button
            size="small"
            variant="ghost"
            touch
            onClick={() => setSearch({ about: undefined, link: undefined })}
          >
            <Trans>Clear filter</Trans>
          </Button>
        ) : null}
      </div>
      {list.error && !list.isFetchNextPageError ? (
        <QueryError
          error={list.error}
          title={list.data ? t`Couldn’t refresh the answers` : t`Couldn’t load the answers`}
          stale={list.data ? t`Showing the last loaded answers.` : undefined}
          retry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      ) : null}
      {list.isPending ? (
        <Loading>
          <Trans>Loading answers…</Trans>
        </Loading>
      ) : items.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {items.map((submission) => (
            <SubmissionRow
              key={submission.id}
              submission={submission}
              onOpen={() => setSearch({ submission: submission.id })}
            />
          ))}
        </ul>
      ) : list.isSuccess ? (
        <Empty
          title={
            filtered ? t`No matching answers` : deleted ? t`No deleted answers` : t`No answers yet`
          }
        />
      ) : null}
      <ReadMore query={list} label={t`Show more answers`} failure={t`Couldn’t load more answers`} />
      {search.submission ? (
        <SubmissionDialog
          key={search.submission}
          id={search.submission}
          onClose={() => setSearch({ submission: undefined })}
        />
      ) : null}
    </div>
  );
}

/** What one record's visitors sent, on every page, for the record's own screen. */
export function RecordSubmissions({ recordId }: { recordId: string }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const [open, setOpen] = useState<string>();
  const list = useInfiniteQuery({
    queryKey: [...pagesKey(session.workspace.id), 'submissions', { record: recordId }],
    queryFn: ({ pageParam, signal }) =>
      api.pageSubmissions({ record: recordId, cursor: pageParam, limit: 10, signal }),
    ...byCursor,
    enabled: !!session.pagesAvailable,
  });
  const items = list.data?.pages.flatMap((part) => part.items) ?? [];
  const failed = list.error && !list.isFetchNextPageError;
  if (!items.length && !failed) return null;
  return (
    <Section title={t`Page answers`} hint={t`Not verified: anyone with the link can answer.`}>
      {failed ? (
        <QueryError
          error={list.error}
          title={list.data ? t`Couldn’t refresh the answers` : t`Couldn’t load the answers`}
          stale={list.data ? t`Showing the last loaded answers.` : undefined}
          retry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      ) : null}
      {items.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {items.map((submission) => (
            <SubmissionRow
              key={submission.id}
              submission={submission}
              onRecord
              onOpen={() => setOpen(submission.id)}
            />
          ))}
        </ul>
      ) : null}
      <ReadMore
        compact
        query={list}
        label={t`Show more answers`}
        failure={t`Couldn’t load more answers`}
      />
      {open ? <SubmissionDialog key={open} id={open} onClose={() => setOpen(undefined)} /> : null}
    </Section>
  );
}

function SubmissionRow({
  submission,
  onRecord = false,
  onOpen,
}: {
  submission: PageSubmission;
  /** Listed on the record itself, so the row names the page instead. */
  onRecord?: boolean;
  onOpen: () => void;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  const received = format.timestamp(
    new Date(submission.receivedAt),
    { dateStyle: 'medium' },
    { timeStyle: 'short' },
  );
  const version = submission.version;
  const { answerCount, preview, record } = submission;
  const { session } = useWorkspace();
  const client = useQueryClient();
  const editable = hasScope(session, 'write');
  const restore = useMutation({
    mutationFn: () => api.restorePageSubmission(submission.id),
    onSuccess: () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) }),
  });
  const body = (
    <>
      <span className="flex flex-wrap items-baseline gap-x-3">
        <span className="font-medium">{received}</span>
        {record?.record && !onRecord ? (
          <span className="min-w-0 text-muted-foreground wrap-anywhere">
            <Trans>
              Link for <bdi>{recordTitle(record.record, t`Untitled record`)}</bdi>
            </Trans>
          </span>
        ) : null}
      </span>
      {preview.length ? (
        <span className="line-clamp-2 text-muted-foreground wrap-anywhere" dir="auto">
          {preview.map(({ value }) => value).join(' · ')}
        </span>
      ) : null}
      <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        {onRecord ? <bdi>{submission.page.title}</bdi> : null}
        <span>{t`Version ${version}`}</span>
        <span>
          <Plural value={answerCount} one="# field" other="# fields" />
        </span>
      </span>
    </>
  );
  // Deleted answers can only be brought back, not opened.
  if (submission.deleted)
    return (
      <li className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
        <div className="grid min-w-0 flex-1 gap-1">{body}</div>
        {editable ? (
          <Button
            size="small"
            touch
            disabled={restore.isPending}
            aria-label={t`Restore answers from ${received}`}
            onClick={() => restore.mutate()}
          >
            <Trans>Restore</Trans>
          </Button>
        ) : null}
        {restore.error ? <PagesFailure error={restore.error} /> : null}
      </li>
    );
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="grid w-full cursor-pointer gap-1 px-4 py-3 text-start text-sm hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        {body}
      </button>
    </li>
  );
}

function SubmissionDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const report = useReport();
  const key = pagesKey(session.workspace.id);
  const editable = hasScope(session, 'write');
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const detail = useQuery({
    queryKey: [...key, 'submission', id],
    queryFn: ({ signal }) => api.pageSubmission(id, signal),
  });
  const restore = async () => {
    await api.restorePageSubmission(id);
    await refresh();
  };
  const remove = useMutation({
    mutationFn: () => api.deletePageSubmission(id),
    onSuccess: () => {
      onClose();
      void refresh();
      report(
        <RestoreReport restore={restore}>
          <Trans>Answers deleted. You can restore them for 30 days.</Trans>
        </RestoreReport>,
      );
    },
  });
  const data = detail.data;
  const busy = remove.isPending;
  const version = data?.version;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      closeDisabled={busy}
      title={data ? data.page.title : t({ context: 'page', message: 'Answers' })}
      description={
        data
          ? format.timestamp(
              new Date(data.receivedAt),
              { dateStyle: 'full' },
              { timeStyle: 'short' },
            )
          : undefined
      }
    >
      {detail.error ? (
        <QueryError
          error={detail.error}
          title={t`Couldn’t load these answers`}
          retry={() => void detail.refetch()}
          retrying={detail.isFetching}
        />
      ) : null}
      {detail.isPending ? (
        <Loading>
          <Trans>Loading answers…</Trans>
        </Loading>
      ) : null}
      {data ? (
        <>
          <div className="grid gap-1 text-sm">
            <span className="text-muted-foreground">{t`Version ${version}`}</span>
            {data.record ? (
              <span className="flex flex-wrap items-center gap-x-1.5">
                <Trans>The link was made for</Trans> <PageRecordLink record={data.record} />
              </span>
            ) : null}
          </div>
          <Muted small>
            <Trans>Not verified: anyone with the link can answer.</Trans>
          </Muted>
          <Answers answers={data.answers} />
          {Object.keys(data.data).length ? (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground pointer-coarse:py-2">
                <Trans>What the page showed then</Trans>
              </summary>
              <div className="pt-2">
                <VisibleData data={data.data} />
              </div>
            </details>
          ) : null}
        </>
      ) : null}
      {remove.error ? <PagesFailure error={remove.error} /> : null}
      {data && editable ? (
        <ActionGroup className="justify-end">
          <Button variant="ghost" disabled={busy} onClick={() => remove.mutate()}>
            <Trans>Delete answers</Trans>
          </Button>
        </ActionGroup>
      ) : null}
    </Dialog>
  );
}
