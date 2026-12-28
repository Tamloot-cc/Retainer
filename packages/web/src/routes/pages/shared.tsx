import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type {
  PageDetail,
  PageLinkStatus,
  PageRecord,
  PageState,
  PageSummary,
} from '@retainer/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback } from 'react';
import { canMutate, useWorkspace } from '../../api/client.js';
import { Badge, type BadgeTone, Muted, Notice, RecordLink } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { objectByName, recordTitle } from '../state.js';
import type { PagesSearch } from './search.js';

export const pagesKey = (workspace: string) => [workspace, 'pages'] as const;

export function usePagesSearch() {
  const search = useSearch({ strict: false }) as PagesSearch;
  const navigate = useNavigate();
  const setSearch = useCallback(
    (change: { [K in keyof PagesSearch]?: PagesSearch[K] | undefined }) =>
      navigate({ search: (prev) => ({ ...prev, ...change }) as never }),
    [navigate],
  );
  return { search, setSearch };
}

/** The version its links show, or none while no link opens. */
export const liveVersion = ({ state, version }: Pick<PageSummary, 'state' | 'version'>) =>
  state === 'published' ? (version ?? undefined) : undefined;

export function objectOfVersion(page: PageDetail, version: number) {
  const listed = page.versions.find((v) => v.version === version);
  return listed ? listed.object : page.object;
}
/** What a link is for: the live version's object, which the draft may differ from. */
export const liveObject = (page: PageDetail) =>
  page.version === null ? page.object : objectOfVersion(page, page.version);

const STATES = { draft: msg`Draft`, unpublished: msg`Unpublished` };
const STATE_TONES: Record<Exclude<PageState, 'published'>, BadgeTone> = {
  draft: 'neutral',
  unpublished: 'pending',
};
/** Only what differs from a page that is live and up to date. */
export function PageStateBadges({
  page,
}: {
  page: Pick<PageSummary, 'state' | 'unpublishedChanges'>;
}) {
  const { i18n } = useLingui();
  return (
    <>
      {page.state === 'published' ? null : (
        <Badge tone={STATE_TONES[page.state]}>{i18n._(STATES[page.state])}</Badge>
      )}
      {page.unpublishedChanges && page.state !== 'draft' ? (
        <Badge tone="pending">
          <Trans>Unpublished changes</Trans>
        </Badge>
      ) : null}
    </>
  );
}

const LINK_STATUS = {
  active: msg({ context: 'page link', message: 'Active' }),
  paused: msg`Paused`,
  stopped: msg({ context: 'page link', message: 'Stopped' }),
};
const LINK_TONES: Record<PageLinkStatus, BadgeTone> = {
  active: 'quiet',
  paused: 'pending',
  stopped: 'neutral',
};
export function LinkStatusBadge({ status }: { status: PageLinkStatus }) {
  const { i18n } = useLingui();
  return <Badge tone={LINK_TONES[status]}>{i18n._(LINK_STATUS[status])}</Badge>;
}

/** Where a record is now, or that it is gone. */
export function PageRecordLink({ record }: { record: PageRecord }) {
  const { t } = useLingui();
  const { schema } = useWorkspace();
  if (!record.record)
    return (
      <Muted small>
        <Trans>Deleted or hidden record</Trans>
      </Muted>
    );
  return (
    <RecordLink
      id={record.record.id}
      event={objectByName(schema, record.record.object)?.class === 'event'}
    >
      <bdi>{recordTitle(record.record, t`Untitled record`)}</bdi>
    </RecordLink>
  );
}

const FAILURES: Record<string, ReturnType<typeof msg>> = {
  page_changed: msg`Someone saved a newer draft. Look at it, then publish.`,
  page_not_published: msg`This page isn’t published. Publish it before sharing.`,
  page_link_closed: msg`Someone stopped this link. Share the page again to make a new one.`,
  page_record_required: msg`Choose the record this link is for.`,
  invalid_page_record: msg`This record is of another type than the page shows.`,
  restore_expired: msg`More than 30 days have passed, so this can’t be restored.`,
  page_data_too_large: msg`This record holds too much text for the page to show.`,
};

/** The server's own sentences, which are always English. */
function EnglishList({ items }: { items: readonly string[] }) {
  if (!items.length) return null;
  return (
    <ul className="mt-1 list-disc ps-4" dir="ltr" lang="en">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

/** What the server says will not work for visitors of a page just published. */
export function PageWarnings({ warnings }: { warnings: readonly string[] }) {
  if (!warnings.length) return null;
  return (
    <span className="block">
      <Trans>Some of it won’t work for visitors:</Trans>
      <EnglishList items={warnings} />
    </span>
  );
}

/** What went wrong, and the server's list of the fields behind it. */
export function PagesFailure({ error }: { error: unknown }) {
  const { i18n } = useLingui();
  const api = error instanceof RetainerApiError ? error : undefined;
  if (api?.code === 'pages_not_configured') return <PagesNotConfigured error />;
  const known = api && FAILURES[api.code];
  const details = (api?.details as { issues?: { message?: string }[] } | undefined)?.issues;
  const issues = Array.isArray(details) ? details.flatMap((issue) => issue.message ?? []) : [];
  return (
    <Notice error>
      {known ? i18n._(known) : <OperationFailure error={error} />}
      <EnglishList items={issues} />
    </Notice>
  );
}

export function PagesNotConfigured({ error = false }: { error?: boolean }) {
  const { session } = useWorkspace();
  const admin = canMutate(session, 'admin');
  return (
    <Notice error={error} announce={error}>
      <Trans>
        Pages isn’t set up yet, so you can’t preview, publish or share. Drafts and saved answers
        still work.
      </Trans>
      {admin ? (
        <>
          {' '}
          <Trans>
            Set <code dir="ltr">RETAINER_PAGES_ORIGIN</code> on the server.
          </Trans>
        </>
      ) : null}
    </Notice>
  );
}

/** Every value a page shows, as plain text. */
export function VisibleData({ data }: { data: Record<string, unknown> }) {
  const entries = Object.entries(data);
  return (
    <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[minmax(6rem,auto)_1fr]">
      {entries.map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="font-mono text-xs leading-5 text-muted-foreground">
            <bdi dir="ltr">{name}</bdi>
          </dt>
          <dd className="min-w-0 whitespace-pre-wrap wrap-anywhere">
            <bdi>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</bdi>
          </dd>
        </div>
      ))}
    </dl>
  );
}
