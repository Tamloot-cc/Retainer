import type {
  DashboardSummary,
  SavedDashboard,
  SchemaDescription,
  Session,
} from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { englishI18n } from '../../locales/i18n.js';
import { renderLocalized as render } from '../../test-render.js';
import { router } from '../extensions/test-router.js';
import { DashboardPage, DashboardsPage } from './pages.js';
import { dashboardSuggestions } from './suggestions.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);
vi.mock('./dashboard-view.js', () => ({ DashboardView: () => <p>Numbers</p> }));

const dana = { type: 'user', id: 'dana', name: 'Dana' } as const;
const summary = (id: string, name: string, extra: Partial<DashboardSummary> = {}) =>
  ({
    id,
    name,
    position: 1,
    visibility: 'workspace',
    chatId: null,
    createdBy: dana,
    updatedBy: dana,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  }) as DashboardSummary;

const schema = {
  objects: [
    {
      class: 'entity',
      nameSingular: 'deal',
      labelPlural: 'Deals',
      fields: [{ name: 'stage', label: 'Stage', type: 'select', isFilterable: true }],
    },
    { class: 'entity', nameSingular: 'company', labelPlural: 'Companies', fields: [] },
    { class: 'event', nameSingular: 'conversation', labelPlural: 'Conversations', fields: [] },
  ],
} as unknown as SchemaDescription;

function show(
  page: ReactNode,
  dashboards: DashboardSummary[],
  scopes = ['read', 'write'],
  detail?: Promise<SavedDashboard>,
) {
  vi.spyOn(api, 'dashboards').mockResolvedValue({ dashboards });
  vi.spyOn(api, 'dashboard').mockImplementation(async (id) => {
    if (detail) return detail;
    const found = dashboards.find((dashboard) => dashboard.id === id);
    if (!found) throw new Error('missing');
    return { ...found, program: '', issues: [] } as SavedDashboard;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider
        value={{
          session: {
            actor: dana,
            agentAvailable: true,
            scopes,
            workspace: { id: 'workspace' },
          } as unknown as Session,
          schema,
        }}
      >
        {page}
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  const { rerender } = render(tree());
  return {
    client,
    /** Follows a tab to its address, as the router would. */
    goTo(id: string) {
      router.params = { id };
      rerender(tree());
    },
  };
}

beforeEach(() => {
  router.reset();
  localStorage.clear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => {};
  // jsdom has no layout: without a width, the tabs collapse to the open one.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const opened = (id: string) =>
  waitFor(() =>
    expect(router.navigate).toHaveBeenCalledWith({
      to: '/dashboards/$id',
      params: { id },
      replace: true,
    }),
  );

describe('/dashboards', () => {
  const three = [summary('a', 'Pipeline'), summary('b', 'Team'), summary('c', 'Renewals')];

  it('opens the first dashboard', async () => {
    show(<DashboardsPage />, three);
    await opened('a');
  });

  it('follows the order this browser keeps', async () => {
    localStorage.setItem('retainer:dashboard-order:v1:workspace:dana', '["c","a","b"]');
    show(<DashboardsPage />, three);
    await opened('c');
  });

  it('prefers the last one open, then the one chosen to open first', async () => {
    localStorage.setItem('retainer:last-dashboard:v1:workspace', 'b');
    show(<DashboardsPage />, three);
    await opened('b');
    localStorage.setItem('retainer:pinned-dashboard:v1:workspace', 'c');
    show(<DashboardsPage />, three);
    await opened('c');
  });

  it('passes over a remembered dashboard that is gone', async () => {
    localStorage.setItem('retainer:pinned-dashboard:v1:workspace', 'gone');
    localStorage.setItem('retainer:last-dashboard:v1:workspace', 'gone');
    show(<DashboardsPage />, three);
    await opened('a');
  });

  it('offers a writer first dashboards, and starts the chat that builds one', async () => {
    const createChat = vi
      .spyOn(api, 'createAgentChat')
      .mockResolvedValue({ id: 'chat' } as Awaited<ReturnType<typeof api.createAgentChat>>);
    show(<DashboardsPage />, []);
    fireEvent.click(await screen.findByRole('button', { name: 'Deals by Stage' }));
    await waitFor(() =>
      expect(router.navigate).toHaveBeenCalledWith({ to: '/chat/$id', params: { id: 'chat' } }),
    );
    expect(createChat).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: 'Describe your own' }).getAttribute('href')).toBe(
      '/chat?new=dashboard',
    );
  });

  it('gives a reader a plain chat and no way to build', async () => {
    show(<DashboardsPage />, [], ['read']);
    expect((await screen.findByRole('link', { name: 'Open chat' })).getAttribute('href')).toBe(
      '/chat',
    );
    expect(screen.queryByRole('link', { name: 'Describe your own' })).toBeNull();
  });
});

describe('/dashboards/:id', () => {
  it('shows the others as tabs, and remembers the open one', async () => {
    router.params = { id: 'b' };
    show(<DashboardPage />, [
      summary('a', 'Pipeline'),
      summary('b', 'Team', { visibility: 'private' }),
    ]);
    expect(await screen.findByText('Numbers')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Dashboard: Team' }).getAttribute('aria-current'),
    ).toBe('page');
    expect(localStorage.getItem('retainer:last-dashboard:v1:workspace')).toBe('b');
    fireEvent.click(screen.getByRole('button', { name: 'Pipeline' }));
    expect(router.navigate).toHaveBeenCalledWith({ to: '/dashboards/$id', params: { id: 'a' } });
  });

  it('keeps the tabs when the open dashboard is gone', async () => {
    router.params = { id: 'gone' };
    show(<DashboardPage />, [summary('a', 'Pipeline')]);
    expect(await screen.findByText('Couldn’t load this dashboard')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pipeline' })).toBeTruthy();
    expect(localStorage.getItem('retainer:last-dashboard:v1:workspace')).toBeNull();
  });
});

/** A promise the test settles when it chooses. */
function later<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('changes that finish late', () => {
  const two = [
    summary('a', 'Pipeline', { visibility: 'private' }),
    summary('b', 'Team', { visibility: 'private' }),
  ];
  const full = (dashboard: DashboardSummary | undefined, extra: Partial<DashboardSummary> = {}) =>
    ({ ...dashboard, ...extra, program: '', issues: [] }) as unknown as SavedDashboard;
  type Chat = Awaited<ReturnType<typeof api.createAgentChat>>;
  const choose = async (tab: string, item: string) => {
    fireEvent.click(await screen.findByRole('button', { name: `Dashboard: ${tab}` }));
    fireEvent.click(await screen.findByRole('menuitem', { name: item }));
  };

  it('keeps a new sharing choice when an older read arrives after it', async () => {
    router.params = { id: 'a' };
    // The menu works from the list while this read is still on its way.
    const old = later<SavedDashboard>();
    const { client } = show(<DashboardPage />, two, undefined, old.promise);
    const shared = full(two[0], { visibility: 'workspace' });
    vi.spyOn(api, 'updateDashboard').mockResolvedValue(shared);
    await choose('Pipeline', 'Share with workspace');
    const key = ['workspace', 'dashboards', 'detail', 'a'];
    await waitFor(() => expect(client.getQueryData(key)).toEqual(shared));
    old.resolve(full(two[0]));
    await new Promise((resolve) => setTimeout(resolve));
    expect(client.getQueryData(key)).toEqual(shared);
  });

  it('does not pull someone out of the tab they moved to', async () => {
    router.params = { id: 'a' };
    const { goTo } = show(<DashboardPage />, two);
    const chat = later<Chat>();
    const create = vi.spyOn(api, 'createAgentChat').mockReturnValue(chat.promise);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit with agent' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    goTo('b');
    await screen.findByRole('button', { name: 'Dashboard: Team' });
    chat.resolve({ id: 'chat' } as Chat);
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Edit with agent' }).disabled,
      ).toBe(false),
    );
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('refreshes the source chat after a delete, which offers to update it', async () => {
    router.params = { id: 'a' };
    const { client } = show(<DashboardPage />, two);
    const chat = ['workspace', 'dashboards', 'chat', 'source'];
    client.setQueryData(chat, { dashboards: two });
    vi.spyOn(api, 'deleteDashboard').mockResolvedValue({ undo: { id: 'undo' } } as Awaited<
      ReturnType<typeof api.deleteDashboard>
    >);
    await choose('Pipeline', 'Delete');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete dashboard' }));
    await waitFor(() => expect(client.getQueryState(chat)?.isInvalidated).toBe(true));
    expect(router.navigate).toHaveBeenCalledWith({ to: '/dashboards' });
  });
});

describe('first dashboards', () => {
  it('come from the workspace’s own objects, four at most', () => {
    expect(dashboardSuggestions(schema, englishI18n())).toEqual([
      'Deals by Stage',
      'Conversations by month',
      'New Deals by month',
      'New Companies by month',
    ]);
    expect(dashboardSuggestions({ objects: [] }, englishI18n())).toEqual([]);
  });
});
