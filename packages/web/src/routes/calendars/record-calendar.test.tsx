import type { PresentedRecord, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { DeveloperContext, type ViewLevel } from '../developer.js';
import { CalendarEntryDetails } from './record-calendar.js';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children, params }: { children: ReactNode; params: { id: string } }) => (
    <a href={`/r/${params.id}`}>{children}</a>
  ),
}));

afterEach(() => vi.restoreAllMocks());

function show(level: ViewLevel) {
  const entry = {
    fields: {},
    calendar: {
      participants: { matched: [], unmatched: [] },
      about: ['patient-1', 'patient-2'],
      managed: true,
    },
  } as unknown as PresentedRecord;
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{
          session: { workspace: { id: 'w1' } } as Session,
          schema: { objects: [] } as never,
        }}
      >
        <DeveloperContext.Provider value={{ level, set: vi.fn() }}>
          <CalendarEntryDetails entry={entry} showSummary={false} />
        </DeveloperContext.Provider>
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  return within(screen.getByRole('list', { name: 'About' }));
}

describe('calendar entry links', () => {
  it('names the actual linked record in Simple and keeps a link when its label is unavailable', async () => {
    const read = vi.spyOn(api, 'record').mockImplementation(async (id) => {
      if (id === 'patient-2') throw new Error('Unavailable');
      return { id, label: 'Shiri Cohen' } as PresentedRecord;
    });
    const about = show('simple');
    const patient = await about.findByRole('link', { name: 'Shiri Cohen' });
    expect(patient.getAttribute('href')).toBe('/r/patient-1');
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(about.getByRole('link', { name: 'View record' }).getAttribute('href')).toBe(
      '/r/patient-2',
    );
  });

  it.each(['off', 'developer', 'agent'] as const)(
    'keeps the existing links in %s without more reads',
    (level) => {
      const read = vi.spyOn(api, 'record');
      const about = show(level);
      expect(about.getAllByRole('link', { name: 'View record' })).toHaveLength(2);
      expect(read).not.toHaveBeenCalled();
    },
  );
});
