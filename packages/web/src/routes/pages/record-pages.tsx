import { Trans, useLingui } from '@lingui/react/macro';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { Button, Section } from '../../ui/index.js';
import { byCursor, ReadMore } from '../state.js';
import { LinkActions } from './links.js';
import { useSharePage } from './share.js';
import { liveVersion, PageStateBadges, pagesKey } from './shared.js';

/** The pages made for this record's type, each with its link to this record. */
export function RecordPages({ recordId }: { recordId: string }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const list = useInfiniteQuery({
    queryKey: [...pagesKey(session.workspace.id), 'record', recordId],
    queryFn: ({ pageParam, signal }) => api.pages({ record: recordId, cursor: pageParam, signal }),
    ...byCursor,
    enabled: !!session.pagesAvailable,
  });
  const share = useSharePage();
  const pages = list.data?.pages.flatMap(({ items }) => items) ?? [];
  if (!pages.length) return null;
  return (
    <Section title={t`Pages`} hint={t`Each link shows this record as it is when it opens.`}>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {pages.map((page) => {
          const live = liveVersion(page);
          return (
            <li key={page.id} className="grid gap-2 px-3 py-2.5 text-sm">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Link
                  to="/pages/$id/view"
                  params={{ id: page.id }}
                  search={{ record: recordId, ...(live ? { version: live } : {}) }}
                  className="min-w-0 flex-1 font-medium underline wrap-anywhere"
                  dir="auto"
                >
                  {page.title}
                </Link>
                {page.state === 'published' ? null : <PageStateBadges page={page} />}
              </div>
              {page.link ? (
                <LinkActions link={page.link} />
              ) : hasScope(session, 'write') && page.state !== 'unpublished' ? (
                <div>
                  <Button
                    size="small"
                    touch
                    disabled={share.isPending}
                    onClick={() => share.mutate({ page: page.id, record: recordId })}
                  >
                    <Trans>Share</Trans>
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <ReadMore
        compact
        query={list}
        label={t`Show more pages`}
        failure={t`Couldn’t load more pages`}
      />
    </Section>
  );
}
