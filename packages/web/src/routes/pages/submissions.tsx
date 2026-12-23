import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail, PageSubmission } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { useUiFormat } from '../../locales/format.js';
import { ActionGroup, Button, Checkbox, Dialog, Empty, Loading, Notice } from '../../ui/index.js';
import { NativeSelect } from '../../ui/native-select.js';
import { byCursor, QueryError, ReadMore, useReport } from '../state.js';
import { usePageLinks } from './links.js';
import { Answers } from './preview.js';
import { RecordSelect } from './record-select.js';
import { RestoreReport } from './restore-report.js';
import {
  PageRecordLink,
  PagesFailure,
  pagesKey,
  usePageLinkName,
  usePagesSearch,
} from './shared.js';

/** Answers to one page, or to every page. */
export function Submissions({ page }: { page?: PageDetail }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const { search, setSearch } = usePagesSearch();
  const { link, about, deleted } = search;
  const version = page && search.version;
  const filters = { page: page?.id, version, link, record: about, deleted };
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
  const filtered = !!(version || link || about);
  return (
    <div className="grid gap-4">
      <fieldset className="grid min-w-0 gap-3 sm:grid-cols-3">
        <legend className="sr-only">
          <Trans>Filter answers</Trans>
        </legend>
        {page ? (
          <NativeSelect
            controlSize="small"
            aria-label={t`Version`}
            value={version ?? ''}
            onChange={(event) => setSearch({ version: Number(event.target.value) || undefined })}
          >
            <option value="">{t`Every version`}</option>
            {page.versions.map(({ version: number }) => (
              <option key={number} value={number}>
                {t`Version ${number}`}
              </option>
            ))}
          </NativeSelect>
        ) : null}
        {page ? <LinkFilter page={page.id} /> : null}
        <RecordSelect
          label={t`Person or record`}
          placeholder={t`Any person or record`}
          value={about ?? null}
          onChange={(record) => setSearch({ about: record })}
        />
      </fieldset>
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
            onClick={() => setSearch({ version: undefined, link: undefined, about: undefined })}
          >
            <Trans>Clear filters</Trans>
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
            <SubmissionRow key={submission.id} submission={submission} showPage={!page} />
          ))}
        </ul>
      ) : list.isSuccess ? (
        <Empty
          title={
            deleted
              ? t`No deleted answers`
              : filtered
                ? t`No answers match these filters`
                : t`No answers yet`
          }
          description={
            deleted || filtered
              ? undefined
              : t`Answers appear here when someone sends a form on a published page.`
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

function LinkFilter({ page }: { page: string }) {
  const { t } = useLingui();
  const { search, setSearch } = usePagesSearch();
  const links = usePageLinks(page);
  const items = links.data?.pages.flatMap((part) => part.items) ?? [];
  const known = items.some((link) => link.id === search.link);
  const nameOf = usePageLinkName();
  return (
    <div className="grid min-w-0 content-start gap-2">
      <NativeSelect
        controlSize="small"
        aria-label={t`Link`}
        value={search.link ?? ''}
        onChange={(event) => setSearch({ link: event.target.value || undefined })}
      >
        <option value="">{t`Every link`}</option>
        {search.link && !known ? <option value={search.link}>{t`Chosen link`}</option> : null}
        {items.map((link) => (
          <option key={link.id} value={link.id}>
            {nameOf(link)}
          </option>
        ))}
      </NativeSelect>
      {links.error && !links.isFetchNextPageError ? (
        <QueryError
          error={links.error}
          title={t`Couldn’t load the links`}
          retry={() => void links.refetch()}
          retrying={links.isFetching}
        />
      ) : null}
      <ReadMore
        compact
        query={links}
        label={t`Show more links`}
        failure={t`Couldn’t load more links`}
      />
    </div>
  );
}

function SubmissionRow({
  submission,
  showPage,
}: {
  submission: PageSubmission;
  showPage: boolean;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  const received = format.timestamp(
    new Date(submission.receivedAt),
    { dateStyle: 'medium' },
    { timeStyle: 'short' },
  );
  const version = submission.version;
  const { answerCount, preview, intendedRecipient } = submission;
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
        {intendedRecipient?.record ? (
          <span className="min-w-0 text-muted-foreground wrap-anywhere">
            <Trans>
              Link for <bdi>{intendedRecipient.record.label ?? t`Untitled record`}</bdi>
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
        {showPage ? <bdi>{submission.page.title}</bdi> : null}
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
      <Link
        to="."
        search={((prev: object) => ({ ...prev, submission: submission.id })) as never}
        className="grid gap-1 px-4 py-3 text-sm hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        {body}
      </Link>
    </li>
  );
}

function SubmissionDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const report = useReport();
  const nameOf = usePageLinkName();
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
            <span className="text-muted-foreground">
              {t`Version ${version}`} ·{' '}
              <bdi>{nameOf({ ...data.link, recipient: data.intendedRecipient })}</bdi>
            </span>
            {data.intendedRecipient ? (
              <span className="flex flex-wrap items-center gap-x-1.5">
                <Trans>The link was made for</Trans>{' '}
                <PageRecordLink record={data.intendedRecipient} />
              </span>
            ) : null}
            {data.context.length ? (
              <span className="flex flex-wrap items-center gap-x-2">
                <Trans>About</Trans>
                {data.context.map((record) => (
                  <PageRecordLink key={record.id} record={record} />
                ))}
              </span>
            ) : null}
          </div>
          <Notice announce={false}>
            <Trans>
              Retainer doesn’t check who answered. Anyone with the link can send answers.
            </Trans>
          </Notice>
          <Answers answers={data.answers} />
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
