import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { type Account, account as accountApi, staffWorkspaceHref } from '../api/account.js';
import { canRetryRead, readErrorMessage, staleReadInPreview } from '../api/read-errors.js';
import { useUiLanguage } from '../locales/context.js';
import { useUiFormat } from '../locales/format.js';
import { Button, Input, Label, Muted, Notice, Panel, Stack } from '../ui/index.js';
import { AccountFrame } from './screens.js';

export function StaffDirectory({ account }: { account: Account }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const format = useUiFormat();
  const [search, setSearch] = useState({ q: '', page: 1 });
  const queryId = useId();
  const results = useQuery({
    queryKey: ['staff-directory', search],
    queryFn: staleReadInPreview(preview, () => accountApi.staffDirectory(search.q, search.page)),
    retry: false,
  });

  return (
    <AccountFrame title={t`Manage workspaces`} account={account}>
      <search>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get('q');
            setSearch({ q: String(value ?? '').trim(), page: 1 });
          }}
        >
          <Stack>
            <Label htmlFor={queryId}>
              <Trans>Organization or workspace name</Trans>
            </Label>
            <div className="flex items-center gap-2">
              <Input id={queryId} name="q" type="search" maxLength={200} enterKeyHint="search" />
              <Button type="submit">
                <Trans>Search</Trans>
              </Button>
            </div>
          </Stack>
        </form>
      </search>
      {results.error ? (
        <Notice error>
          {preview ? (
            <>
              <p>
                <Trans>Couldn’t load workspaces.</Trans> {i18n._(readErrorMessage(results.error))}
              </p>
              {canRetryRead(results.error) ? (
                <Button onClick={() => void results.refetch()} variant="outline" size="small">
                  <Trans>Try again</Trans>
                </Button>
              ) : null}
            </>
          ) : (
            results.error.message
          )}
        </Notice>
      ) : null}
      <Panel>
        <div aria-live="polite">
          {results.isPending ? (
            <Muted>
              <Trans>Loading workspaces…</Trans>
            </Muted>
          ) : null}
          {results.data?.workspaces.length === 0 ? (
            <Muted>
              <Trans>No workspaces found.</Trans>
            </Muted>
          ) : null}
        </div>
        <ul className="divide-y divide-border">
          {results.data?.workspaces.map((workspace) => (
            <li key={workspace.id}>
              <a
                className="flex flex-col gap-0.5 rounded-sm px-2 py-3 text-sm wrap-anywhere hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                href={staffWorkspaceHref(workspace.slug)}
              >
                <span className="font-medium">
                  <bdi>{workspace.organizationName}</bdi>
                  {/* i18n-lint-ignore: separator between two stored names */}
                  {' / '}
                  <bdi>{workspace.name}</bdi>
                </span>
                <span className="text-xs text-muted-foreground" dir="ltr">
                  {workspace.slug}
                </span>
              </a>
            </li>
          ))}
        </ul>
        {search.page > 1 || results.data?.hasNext ? (
          <nav
            className="flex items-center justify-between gap-2 pt-2"
            aria-label={t`Workspace results`}
          >
            <Button
              disabled={search.page === 1}
              onClick={() => setSearch({ ...search, page: search.page - 1 })}
            >
              <Trans>Previous</Trans>
            </Button>
            <Muted>{t`Page ${preview ? format.number(search.page) : search.page}`}</Muted>
            <Button
              disabled={!results.data?.hasNext}
              onClick={() => setSearch({ ...search, page: search.page + 1 })}
            >
              <Trans>Next</Trans>
            </Button>
          </nav>
        ) : null}
      </Panel>
    </AccountFrame>
  );
}
