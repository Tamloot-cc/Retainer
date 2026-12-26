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

function show(page: ReactNode, dashboards: DashboardSummary[], scopes = ['read', 'write']) {
  vi.spyOn(api, 'dashboards').mockResolvedValue({ dashboards });
  vi.spyOn(api, 'dashboard').mockImplementation(async (id) => {
    const found = dashboards.find((dashboard) => dashboard.id === id);
    if (!found) throw new Error('missing');
    return { ...found, program: '', issues: [] } as SavedDashboard;
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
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
    </QueryClientProvider>,
  );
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
