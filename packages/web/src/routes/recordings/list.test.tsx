import type { RecordingView } from '@retainer/shared';
import { act, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { isolatedName, renderLocalized } from '../../test-render.js';
import { RecordingList } from './list.js';

const title = 'דנה Levi · Acme Q4';
const row: RecordingView = {
  id: 'rec',
  title,
  status: 'failed',
  error: 'join_failed',
  source: 'upload',
  intake: 'parts',
  transcript: 'pending',
  startedAt: '2026-12-20T12:00:00Z',
  durationMs: 1000,
  notes: '',
  mediaType: 'audio/webm',
  owner: { id: 'member', name: 'Dana' },
  mine: true,
  partial: false,
  participants: [],
  attendeeNames: [],
  about: [],
  meeting: null,
  calendarEntry: null,
  eventId: null,
  audio: null,
  parts: [],
  speakers: {},
  language: null,
  createdAt: '2026-12-20T12:00:00Z',
  actions: { finishNow: false, retry: true, addWithoutText: false, discard: true },
};

it('rerenders the same list and exact accessible name when the locale changes', () => {
  const action = vi.fn();
  const { i18n } = renderLocalized(
    <RecordingList recordings={[row]} stale={false} busy={false} act={action} />,
  );
  const button = screen.getByRole('button', { name: `Retry: ${isolatedName(title)}` });
  expect(screen.getByText('1 recording')).toBeTruthy();
  act(() => i18n.activate('he'));
  expect(screen.getByRole('button', { name: `ניסיון נוסף: ${isolatedName(title)}` })).toBe(button);
  expect(screen.getByText('הקלטה אחת')).toBeTruthy();
  expect(screen.getByText('לא ניתן היה לחבר את חלקי השמע.')).toBeTruthy();
  expect(screen.getByText(title)).toBeTruthy();
});

it.each([
  [1, 'הקלטה אחת'],
  [2, 'שתי הקלטות'],
  [3, '3 הקלטות'],
] as const)('renders the Hebrew count for %s recordings', (count, label) => {
  renderLocalized(
    <RecordingList
      recordings={Array.from({ length: count }, (_, i) => ({ ...row, id: String(i) }))}
      stale={false}
      busy={false}
      act={vi.fn()}
    />,
    { locale: 'he' },
  );
  expect(screen.getByRole('status').textContent).toBe(label);
});

it('distinguishes the loaded subset and shows an empty state without a count', () => {
  const { rerender } = renderLocalized(
    <RecordingList
      recordings={[row]}
      more={<button type="button">Show more</button>}
      partial
      stale={false}
      busy={false}
      act={vi.fn()}
    />,
  );
  expect(screen.getByRole('status').textContent).toBe('1 recording shown');
  // Rows further back may still hold recordings: offer them, and do not say there are none.
  rerender(
    <RecordingList
      recordings={[]}
      more={<button type="button">Show more</button>}
      partial
      stale={false}
      busy={false}
      act={vi.fn()}
    />,
  );
  expect(screen.getByRole('button', { name: 'Show more' })).toBeTruthy();
  expect(screen.queryByText('Nothing recorded yet')).toBeNull();
  rerender(<RecordingList recordings={[]} stale={false} busy={false} act={vi.fn()} />);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('Nothing recorded yet')).toBeTruthy();
});
