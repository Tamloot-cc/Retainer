import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { MouseEventHandler, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { objectIcon, Shell, type ShellApp, type ShellRecorder } from './shell.js';
import type { ViewLevel } from './view-level.js';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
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
    agent?: boolean;
    jobs?: boolean;
    preferenceScope?: string;
    routines?: boolean;
    apps?: ShellApp[];
    recorder?: ShellRecorder;
    viewLevel?: ViewLevel;
    onViewLevelChange?: (level: ViewLevel) => void;
  } = {},
) {
  localStorage.setItem('retainer:sidebar:collapsed', collapsed ? '1' : '0');
  render(
    <Shell
      workspace="Acme"
      preferenceScope={options.preferenceScope ?? 'acme-dana'}
      agentAvailable={options.agent}
      jobsAvailable={options.jobs}
      routinesAvailable={options.routines}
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
      viewLevel={options.viewLevel ?? 'off'}
      onViewLevelChange={options.onViewLevelChange ?? vi.fn()}
      onSignOut={vi.fn()}
      onSearch={vi.fn()}
    >
      <p>Page</p>
    </Shell>,
  );
}

afterEach(() => localStorage.clear());

function openSection(name: 'Records' | 'Events' | 'Workspace') {
  const button = screen.getByRole('button', { name });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  return button;
}

function openWorkspaceSection() {
  const button = openSection('Workspace');
  const section = document.getElementById(button.getAttribute('aria-controls') ?? '');
  if (!section) throw new Error('Workspace button must reference its section');
  return within(section);
}

describe('the View control', () => {
  it('links the agent briefing after Schema at Agent level only', () => {
    shell(false, { viewLevel: 'developer' });
    openSection('Workspace');
    expect(screen.queryByRole('link', { name: 'Agent briefing' })).toBeNull();
    cleanup();
    shell(false, { viewLevel: 'agent' });
    const workspace = openWorkspaceSection();
    const names = workspace.getAllByRole('link').map((l) => l.textContent);
    expect(names.slice(names.indexOf('Schema'), names.indexOf('Schema') + 2)).toEqual([
      'Schema',
      'Agent briefing',
    ]);
    expect(screen.getByText('User · Agent view')).toBeTruthy();
  });
});

describe('the sidebar', () => {
  it('keeps the Record button label visible while showing the recording state', () => {
    shell(false, {
      recorder: { mark: 'busy', open: false, onOpenChange: vi.fn(), panel: null },
    });
    const record = screen.getByRole('button', {
      name: 'Record',
      description: 'A recording is being processed',
    });
    expect(within(record).getByText('Record').classList.contains('sr-only')).toBe(false);
    expect(within(record).getByText('Processing')).toBeTruthy();
  });

  it('keeps daily destinations visible and keeps records and activity in their own menus', () => {
    shell(false, { agent: true });
    const nav = within(screen.getByRole('navigation', { name: 'Main navigation' }));
    expect(nav.getByRole('button', { name: 'Search' })).toBeTruthy();
    expect(nav.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Home',
      'Chat',
      'Calendar',
      'Dashboards',
      'Review inbox',
    ]);
    expect(screen.queryByRole('group', { name: 'Records' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Events' })).toBeNull();
    openSection('Records');
    expect(screen.queryByRole('group', { name: 'Events' })).toBeNull();
    openSection('Events');
    const records = within(screen.getByRole('group', { name: 'Records' }));
    expect(records.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Companies',
      'People',
    ]);
    const activity = within(screen.getByRole('group', { name: 'Events' }));
    expect(activity.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Conversations',
      'Notes',
    ]);
    expect(screen.getByRole('button', { name: 'Account: Dana Levi' })).toBeTruthy();
  });

  it('pins both record and activity types, persists them by scope, and lets users unpin', () => {
    shell(false);
    expect(screen.queryByRole('group', { name: 'Favorites' })).toBeNull();
    openSection('Records');
    openSection('Events');
    fireEvent.click(screen.getByRole('button', { name: 'Pin People to Favorites' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pin Conversations to Favorites' }));
    const favorites = () => within(screen.getByRole('group', { name: 'Favorites' }));
    expect(
      favorites()
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['People', 'Conversations']);

    const activity = within(screen.getByRole('group', { name: 'Events' }));
    expect(
      activity
        .getByRole('link', { name: 'Conversations' })
        .querySelector<HTMLElement>('[data-useanimations]')?.dataset.color,
    ).toBe('teal');
    expect(
      favorites()
        .getByRole('link', { name: 'Conversations' })
        .querySelector<HTMLElement>('[data-useanimations]')?.dataset.color,
    ).toBe('teal');
    expect(
      favorites()
        .getByRole('link', { name: 'People' })
        .querySelector<HTMLElement>('[data-useanimations]')?.dataset.color,
    ).toBe('forest');

    cleanup();
    shell(true, { preferenceScope: 'acme-other-user' });
    expect(screen.queryByRole('group', { name: 'Favorites' })).toBeNull();
    cleanup();
    shell(true);
    expect(favorites().getByRole('link', { name: 'People' })).toBeTruthy();
    cleanup();
    shell(false);
    openSection('Records');
    const pin = screen.getByRole('button', { name: 'Pin People to Favorites' });
    expect(pin.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pin);
    expect(pin.getAttribute('aria-pressed')).toBe('false');
    expect(favorites().queryByRole('link', { name: 'People' })).toBeNull();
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

  it('gathers the pages that set the workspace up in the Workspace group', () => {
    shell(false, { accounts: true, routines: true });
    const workspace = openWorkspaceSection();
    expect(workspace.getAllByRole('link').map((l) => l.textContent)).toEqual([
      'Routines',
      'Customer agents',
      'Extensions',
      'Schema',
    ]);
  });

  it('uses Jobs as the automation entry when both runtimes are enabled', () => {
    shell(false, { accounts: true, routines: true, jobs: true });
    const workspace = openWorkspaceSection();
    expect(workspace.getByRole('link', { name: 'Jobs' })).toBeTruthy();
    expect(workspace.queryByRole('link', { name: 'Routines' })).toBeNull();
  });

  it('leaves Settings out with an API key, which has none', () => {
    shell(false);
    const workspace = openWorkspaceSection();
    expect(workspace.getAllByRole('link').map((l) => l.textContent)).toEqual([
      'Customer agents',
      'Extensions',
      'Schema',
    ]);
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
    openSection('Workspace');
    expect(screen.getByRole('dialog', { name: 'Workspace' })).toBeTruthy();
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
