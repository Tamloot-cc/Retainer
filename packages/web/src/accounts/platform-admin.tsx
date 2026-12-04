import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { type Account, account as accountApi, staffWorkspaceHref } from '../api/account.js';
import { Button, Input, Label, Muted, Notice, Panel, Stack } from '../ui/index.js';
import { AccountFrame } from './screens.js';

export function StaffDirectory({ account }: { account: Account }) {
  const [search, setSearch] = useState({ q: '', page: 1 });
  const queryId = useId();
  const results = useQuery({
    queryKey: ['staff-directory', search],
    queryFn: () => accountApi.staffDirectory(search.q, search.page),
    retry: false,
  });

  return (
    <AccountFrame title="Manage workspaces" account={account}>
      <search>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get('q');
            setSearch({ q: String(value ?? '').trim(), page: 1 });
          }}
        >
          <Stack>
            <Label htmlFor={queryId}>Organization or workspace name</Label>
            <div className="flex items-center gap-2">
              <Input id={queryId} name="q" type="search" maxLength={200} enterKeyHint="search" />
              <Button type="submit">Search</Button>
            </div>
          </Stack>
        </form>
      </search>
      {results.error ? <Notice error>{results.error.message}</Notice> : null}
      <Panel>
        <div aria-live="polite">
          {results.isPending ? <Muted>Loading workspaces…</Muted> : null}
          {results.data?.workspaces.length === 0 ? <Muted>No workspaces found.</Muted> : null}
        </div>
        <ul className="divide-y divide-border">
          {results.data?.workspaces.map((workspace) => (
            <li key={workspace.id}>
              <a
                className="flex flex-col gap-0.5 rounded-sm px-2 py-3 text-sm wrap-anywhere hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary"
                href={staffWorkspaceHref(workspace.slug)}
              >
                <span className="font-medium">
                  {workspace.organizationName} / {workspace.name}
                </span>
                <span className="text-xs text-muted-foreground">{workspace.slug}</span>
              </a>
            </li>
          ))}
        </ul>
        {search.page > 1 || results.data?.hasNext ? (
          <nav
            className="flex items-center justify-between gap-2 pt-2"
            aria-label="Workspace results"
          >
            <Button
              disabled={search.page === 1}
              onClick={() => setSearch({ ...search, page: search.page - 1 })}
            >
              Previous
            </Button>
            <Muted>Page {search.page}</Muted>
            <Button
              disabled={!results.data?.hasNext}
              onClick={() => setSearch({ ...search, page: search.page + 1 })}
            >
              Next
            </Button>
          </nav>
        ) : null}
      </Panel>
    </AccountFrame>
  );
}
