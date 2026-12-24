import type { SimpleSidebarTool } from '@retainer/shared';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { MouseEventHandler, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UiLanguageContext } from '../locales/context.js';
import { isolatedName, renderLocalized as render } from '../test-render.js';
import { objectIcon, Shell, type ShellApp, type ShellRecorder } from './shell.js';
import type { ViewLevel } from './view-level.js';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useLocation: () => false,
  Link: ({
    children,
    'aria-label': label,
    onClick,
  }: {
    children: ReactNode;
    'aria-label'?: string;
    onClick?: MouseEventHandler<HTMLAnchorElement>;
  }) => (
    <a
      href="/"
      aria-label={label}
      onClick={(event) => {
        event.preventDefault();
        onClick?.(event);
      }}
    >
      {children}
    </a>
  ),
}));

function shell(
  collapsed: boolean,
  options: {
    accounts?: boolean;
    locale?: 'en' | 'he';
    inboxCount?: number;
    agent?: boolean;
    pages?: boolean;
    apps?: ShellApp[];
    recorder?: ShellRecorder;
    viewLevel?: ViewLevel;
    simpleSidebar?: { tools: SimpleSidebarTool[]; objects: string[]; contact: string };
    onViewLevelChange?: (level: ViewLevel) => void;
  } = {},
) {
  localStorage.setItem('retainer:sidebar:collapsed', collapsed ? '1' : '0');
  return render(
    <Shell
      workspace="Acme"
      inboxCount={options.inboxCount}
      agentAvailable={options.agent}
      pagesAvailable={options.pages}
      recorder={options.recorder}
      {...(options.apps ? { apps: options.apps } : {})}
      {...(options.accounts
        ? {
            accounts: {
              workspaces: [{ id: 'w1', name: 'Acme', href: '/app/w/acme/', current: true }],
              email: 'dana@example.test',
            },
          }
        : {})}
      user={{ name: 'Dana Levi', detail: 'User' }}
      objects={[
        { name: 'company', label: 'Companies', class: 'entity' },
        { name: 'conversation', label: 'Conversations', class: 'event' },
        { name: 'person', label: 'People', class: 'entity' },
        { name: 'note', label: 'Notes', class: 'event' },
      ]}
      simpleSidebar={options.simpleSidebar}
      viewLevel={options.viewLevel ?? 'off'}
      onViewLevelChange={options.onViewLevelChange ?? vi.fn()}
      onSignOut={vi.fn()}
      onSearch={vi.fn()}
    >
      <p>Page</p>
    </Shell>,
    {
      locale: options.locale,
      wrapper: ({ children }) => (
        <UiLanguageContext.Provider value={{ locale: options.locale ?? 'en', apply: () => {} }}>
          {children}
        </UiLanguageContext.Provider>
      ),
    },
  );
}

afterEach(() => localStorage.clear());

function openSection(name: 'Records' | 'Events') {
  const button = screen.getByRole('button', { name });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  return button;
}

describe('the View control', () => {
  it('links the agent briefing at Agent level only', () => {
    shell(false, { viewLevel: 'developer' });
    expect(screen.queryByRole('link', { name: 'Agent briefing' })).toBeNull();
    cleanup();
    shell(false, { viewLevel: 'agent' });
    expect(screen.getByRole('link', { name: 'Agent briefing' })).toBeTruthy();
    expect(screen.getByText('User · Agent view')).toBeTruthy();
  });
});

describe('the sidebar', () => {
  for (const count of [1, 2, 3]) {
    it(`localizes the review count ${count}`, () => {
      const { i18n } = shell(false, { inboxCount: count });
      expect(
        screen.getByRole('link', {
          name: `Home, ${count} ${count === 1 ? 'needs' : 'need'} review`,
        }),
      ).toBeTruthy();
      act(() => i18n.activate('he'));
      expect(
        screen.getByRole('link', {
          name: `בית, ${count} ${count === 1 ? 'ממתין' : 'ממתינים'} לבדיקה`,
        }),
      ).toBeTruthy();
    });
  }
  it('changes the copy on the mounted rail and preserves its open object group', () => {
    const { i18n } = shell(true, { viewLevel: 'agent' });
    const trigger = openSection('Records');
    const record = screen.getByRole('link', { name: 'Companies' });
    act(() => i18n.activate('he'));
    expect(screen.getByRole('button', { name: 'רשומות' })).toBe(trigger);
    expect(screen.getByRole('link', { name: 'Companies' })).toBe(record);
    expect(screen.getByRole('link', { name: 'אוטומציות' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: `חשבון: ${isolatedName('Dana Levi')}` }),
    ).toBeTruthy();
  });

  it('shows the ordinary Simple links while the sidebar selection is unavailable', () => {
    shell(false, { agent: true, viewLevel: 'simple' });
    expect(screen.getByRole('link', { name: 'Calendar' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Companies' })).toBeTruthy();
  });

  it('keeps required links when the admin hides every optional item', () => {
    const simpleSidebar = { tools: [], objects: [], contact: 'person' };
    shell(false, { agent: true, viewLevel: 'simple', simpleSidebar });
    const nav = within(screen.getByRole('navigation', { name: 'Main navigation' }));
    expect(nav.getByRole('button', { name: 'Search' })).toBeTruthy();
    expect(nav.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Home',
      'People',
      'Settings',
    ]);
    expect(screen.getByRole('button', { name: 'Account: \u2068Dana Levi\u2069' })).toBeTruthy();
    cleanup();
    shell(false, { agent: true, viewLevel: 'off', simpleSidebar });
    expect(screen.getByRole('link', { name: 'Companies' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Calendar' })).toBeTruthy();
  });

  it('shows Pages in Simple when the server has them and the admin keeps the link', () => {
    const pages = () => screen.queryByRole('link', { name: 'Pages' });
    const sidebar = { objects: [], contact: 'person' };
    shell(false, { pages: true, viewLevel: 'simple' });
    expect(pages()).toBeTruthy();
    cleanup();
    shell(false, {
      pages: true,
      viewLevel: 'simple',
      simpleSidebar: { ...sidebar, tools: ['pages'] },
    });
    expect(pages()).toBeTruthy();
    cleanup();
    shell(false, { pages: true, viewLevel: 'simple', simpleSidebar: { ...sidebar, tools: [] } });
    expect(pages()).toBeNull();
    cleanup();
    shell(false, { viewLevel: 'simple' });
    expect(pages()).toBeNull();
  });

  it('uses the interface language for Automations in all view levels', () => {
    for (const viewLevel of ['simple', 'off', 'developer'] as const) {
      shell(false, { viewLevel, locale: 'he' });
      expect(screen.getByRole('link', { name: 'אוטומציות' })).toBeTruthy();
      cleanup();
      shell(false, { viewLevel, locale: 'en' });
      expect(screen.getByRole('link', { name: 'Automations' })).toBeTruthy();
      cleanup();
    }
  });

  it('keeps the Recordings link label visible while showing the recording state', () => {
    shell(false, { recorder: { mark: 'busy' } });
    const record = screen.getByRole('link', {
      name: 'Recordings: A recording is being processed',
    });
    expect(within(record).getByText('Recordings').classList.contains('sr-only')).toBe(false);
    expect(within(record).getByText('Processing')).toBeTruthy();
  });

  it('shows daily destinations and each object type without opening a group', () => {
    shell(false, { agent: true });
    const nav = within(screen.getByRole('navigation', { name: 'Main navigation' }));
    expect(nav.getByRole('button', { name: 'Search' })).toBeTruthy();
    expect(nav.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Home',
      'Chat',
      'Calendar',
      'Dashboards',
      'Automations',
      'Companies',
      'People',
      'Conversations',
      'Notes',
      'Settings',
    ]);
    expect(
      within(nav.getByRole('group', { name: 'Records' })).getByRole('link', { name: 'People' }),
    ).toBeTruthy();
    expect(
      within(nav.getByRole('group', { name: 'Events' })).getByRole('link', {
        name: 'Conversations',
      }),
    ).toBeTruthy();
    expect(nav.queryByRole('button', { name: 'Records' })).toBeNull();
    expect(nav.queryByRole('group', { name: 'Favorites' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Account: \u2068Dana Levi\u2069' })).toBeTruthy();
  });

  it('opens each installed app’s link in a new tab, under Apps', () => {
    const url = 'https://app.example/start?retainer_installation=i1';
    shell(false, { apps: [{ installationId: 'i1', label: 'Planner', icon: 'calendar', url }] });
    const link = within(screen.getByRole('group', { name: 'Apps' })).getByRole('link', {
      name: 'Planner',
    });
    expect(link.getAttribute('href')).toBe(url);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('shows no Apps group without an app link', () => {
    shell(false);
    expect(screen.queryByRole('group', { name: 'Apps' })).toBeNull();
  });

  it('opens navigation panels in the icon rail', () => {
    shell(true);
    expect(screen.getByRole('link', { name: 'Home' })).toBeTruthy();
    expect(screen.queryByRole('separator')).toBeNull();
    openSection('Records');
    const records = within(screen.getByRole('dialog', { name: 'Records' }));
    expect(document.activeElement).toBe(records.getByRole('link', { name: 'Companies' }));
    fireEvent.click(records.getByRole('link', { name: 'People' }));
    expect(screen.queryByRole('dialog', { name: 'Records' })).toBeNull();
    openSection('Events');
    const activity = within(screen.getByRole('dialog', { name: 'Events' }));
    fireEvent.click(activity.getByRole('link', { name: 'Notes' }));
    expect(screen.getByRole('link', { name: 'Settings' })).toBeTruthy();
  });

  it.each([
    ['invalid', 240],
    ['900', 400],
    ['1', 192],
    ['320', 320],
  ])('restores a usable sidebar width from %s', (stored, width) => {
    localStorage.setItem('retainer:sidebar:width', String(stored));
    shell(false);
    const handle = screen.getByRole('separator', { name: 'Resize sidebar' });
    expect(handle.getAttribute('aria-valuenow')).toBe(String(width));
  });

  it('resizes by keyboard within the advertised limits', () => {
    localStorage.setItem('retainer:sidebar:width', '200');
    shell(false);
    const handle = screen.getByRole('separator', { name: 'Resize sidebar' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(handle.getAttribute('aria-valuenow')).toBe(handle.getAttribute('aria-valuemin'));
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(localStorage.getItem('retainer:sidebar:width')).toBe('208');
    for (let i = 0; i < 15; i++) fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(handle.getAttribute('aria-valuenow')).toBe(handle.getAttribute('aria-valuemax'));
  });

  it('draws event types from their own family of icons', () => {
    expect(objectIcon('note', 'event')).not.toBe(objectIcon('note'));
    expect(objectIcon('custom', 'event')).not.toBe(objectIcon('custom'));
    expect(objectIcon('conversation', 'event')).not.toBe(objectIcon('custom', 'event'));
  });
});
