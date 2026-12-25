import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type {
  PageLink,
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

const STATES = { draft: msg`Draft`, published: msg`Published`, unpublished: msg`Unpublished` };
const STATE_TONES: Record<PageState, BadgeTone> = {
  draft: 'neutral',
  published: 'quiet',
  unpublished: 'pending',
};
export function PageStateBadges({
  page,
}: {
  page: Pick<PageSummary, 'state' | 'unpublishedEdits'>;
}) {
  const { i18n } = useLingui();
  return (
    <>
      <Badge tone={STATE_TONES[page.state]}>{i18n._(STATES[page.state])}</Badge>
      {page.unpublishedEdits && page.state !== 'draft' ? (
        <Badge tone="pending">
          <Trans>Unpublished edits</Trans>
        </Badge>
      ) : null}
    </>
  );
}

const LINK_STATUS = {
  active: msg({ context: 'page link', message: 'Active' }),
  paused: msg`Paused`,
  expired: msg`Expired`,
  revoked: msg`Revoked`,
};
const LINK_TONES: Record<PageLinkStatus, BadgeTone> = {
  active: 'quiet',
  paused: 'pending',
  expired: 'neutral',
  revoked: 'neutral',
};
export function LinkStatusBadge({ status }: { status: PageLinkStatus }) {
  const { i18n } = useLingui();
  return <Badge tone={LINK_TONES[status]}>{i18n._(LINK_STATUS[status])}</Badge>;
}

/** What to call a link: its note, who it is for, or its kind. */
export function usePageLinkName() {
  const { t } = useLingui();
  return ({ label, mode, recipient }: Pick<PageLink, 'label' | 'mode' | 'recipient'>) =>
    label ??
    recipient?.record?.label ??
    (mode === 'public' ? t`Public link` : t`Personalized link`);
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
  page_changed: msg`Someone else changed this page. Load the latest draft and redo your change.`,
  page_not_published: msg`This page isn’t published. Publish it before creating a link.`,
  page_version_superseded: msg`A newer version was published. Review the link again before creating it.`,
  restore_expired: msg`More than 30 days have passed, so this can’t be restored.`,
  page_data_changed: msg`The records changed since you checked this link. Go back and check it again.`,
  page_too_large: msg`The HTML is larger than 512 KB. Make the images smaller or remove some.`,
  page_data_too_large: msg`The personalization is larger than 32 KB. Send less.`,
};

/** Thrown for display data that isn't one JSON object, before anything is sent. */
export class InvalidJson extends Error {}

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

/** What the server says will not work in this HTML. */
export function PageWarnings({
  warnings,
  saved,
  onDismiss,
}: {
  warnings: readonly string[];
  /** Right after a save, which it then confirms. */
  saved?: boolean;
  onDismiss?: () => void;
}) {
  if (!warnings.length) return null;
  return (
    <Notice warning {...(onDismiss ? { onDismiss } : {})}>
      {saved ? (
        <Trans>Saved. Some of this page won’t work for visitors:</Trans>
      ) : (
        <Trans>Some of this page won’t work for visitors:</Trans>
      )}
      <EnglishList items={warnings} />
    </Notice>
  );
}

/** What went wrong, and the server's list of the inputs or fields behind it. */
export function PagesFailure({ error }: { error: unknown }) {
  const { i18n } = useLingui();
  const api = error instanceof RetainerApiError ? error : undefined;
  if (api?.code === 'pages_not_configured') return <PagesNotConfigured error />;
  if (error instanceof InvalidJson)
    return (
      <Notice error>
        <Trans>Write the personalization as one JSON object.</Trans>
      </Notice>
    );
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

/** Every value a visitor can see, as plain text. */
export function VisibleData({ data }: { data: Record<string, unknown> }) {
  const entries = Object.entries(data);
  if (!entries.length)
    return (
      <Muted small>
        <Trans>Nothing personal: every visitor sees the same page.</Trans>
      </Muted>
    );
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
