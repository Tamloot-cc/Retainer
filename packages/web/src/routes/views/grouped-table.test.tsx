import type { ObjectView, SavedView, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { GroupedTable } from './grouped-table.js';

const object = {
  nameSingular: 'deal',
  fields: [{ name: 'stage', label: 'Stage', type: 'text', isNullable: true, settings: {} }],
} as unknown as ObjectView;
const view = {
  object: 'deal',
  id: 'view-1',
  groupBy: 'stage',
  hiddenGroups: [],
} as unknown as SavedView;

function show() {
  // Every section is on screen, so each loads its first page.
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly seen: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() {
        this.seen([{ isIntersecting: true }]);
      }
      disconnect() {}
    },
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{
          session: { workspace: { id: 'workspace', name: 'Acme', slug: 'acme' } } as Session,
          schema: { objects: [object] } as unknown as SchemaDescription,
        }}
      >
        <GroupedTable
          object={object}
          view={view}
          input={{}}
          render={(pages) =>
            pages
              .flatMap((page) => page.records)
              .map((record) => <p key={record.id}>{record.id}</p>)
          }
        />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('GroupedTable', () => {
  it('keeps the rows and says so when Show more fails', async () => {
    vi.spyOn(api, 'aggregate').mockResolvedValue({
      total: 30,
      values: [],
      groups: [
        { value: 'won', label: 'Won', total: 30, values: [], match: { value: 'won' } as never },
      ],
    });
    vi.spyOn(api, 'queryRecords')
      .mockResolvedValueOnce({ records: [{ id: 'deal-1' }] as never, nextCursor: 'next' })
      .mockRejectedValue(new Error('Bad gateway'));
    show();
    expect(await screen.findByText('deal-1')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('The request could not be completed.')).toBeTruthy();
    expect(screen.getByText('deal-1')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show more' })).toBeTruthy();
  });
});
