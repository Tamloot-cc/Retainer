import type { SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountContext, type AccountState } from '../../accounts/context.js';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized } from '../../test-render.js';
import { ReportContext, type ReportFn } from '../state.js';
import { RecordingsPage } from './page.js';
import { existingRecorder } from './recorder.js';
import { useRecorder } from './use-recorder.js';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

const saved = vi.hoisted(() => ({ sessions: [] as unknown[] }));
vi.mock('./queue.js', async (original) => {
  const actual = await original<typeof import('./queue.js')>();
  return {
    ...actual,
    browserStore: () => {
      const store = new actual.MemoryStore();
      for (const session of saved.sessions) void store.saveSession(session as never);
      return store;
    },
  };
});

const config = {
  available: true,
  enabled: true,
  transcription: false,
  limits: { partBytes: 1e7, parts: 2000, bytes: 1e9, durationMs: 8 * 3600_000 },
  liveMediaTypes: [],
  uploadMediaTypes: ['audio/webm'],
  intakes: ['parts'],
  recallRegion: null,
  liveText: false,
  minimumClientVersion: '1.0.0',
};
const entry = (id: string, title: string, from: string, to: string) => ({
  id,
  title,
  startsAt: `2026-12-22T${from}:00Z`,
  endsAt: `2026-12-22T${to}:00Z`,
  allDay: false,
  status: 'confirmed',
});
const meetings = [
  entry('a', 'Meeting A', '09:00', '09:30'),
  entry('b', 'Meeting B', '11:00', '11:30'),
];

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  onstop: (() => void) | null = null;
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.onstop?.();
  }
}

let workspace = 0;
const session = (scopes: string[]) =>
  ({
    workspace: { id: `w${workspace}`, name: 'Acme' },
    actor: { type: 'user', id: 'u1' },
    scopes,
  }) as unknown as Session;

function providers(scopes: string[], staff: boolean, report: ReportFn) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <AccountContext.Provider value={staff ? ({ staff } as AccountState) : null}>
        <ReportContext.Provider value={report}>
          <WorkspaceContext.Provider
            value={{
              session: session(scopes),
              schema: { objects: [] } as unknown as SchemaDescription,
            }}
          >
            {children}
          </WorkspaceContext.Provider>
        </ReportContext.Provider>
      </AccountContext.Provider>
    </QueryClientProvider>
  );
}
function open({ scopes = ['read', 'write', 'admin'], staff = false, report = vi.fn() } = {}) {
  return renderLocalized(<RecordingsPage />, { wrapper: providers(scopes, staff, report) });
}

beforeEach(() => {
  workspace++;
  saved.sessions = [];
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date('2026-12-22T09:10:00Z') });
  vi.spyOn(api, 'recordingConfig').mockResolvedValue(config as never);
  vi.spyOn(api, 'recordings').mockResolvedValue({ recordings: [], nextBefore: null });
  vi.spyOn(api, 'activeRecordings').mockResolvedValue({ recordings: [] });
  vi.spyOn(api, 'getCalendar').mockResolvedValue({ calendars: [{ entries: meetings }] } as never);
  vi.spyOn(api, 'startRecording').mockResolvedValue({
    recording: { id: 'live' },
    alsoRecording: [],
  } as never);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [] }) },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

it('offers the meeting that is on now while the page stays open', async () => {
  open();
  const first = await screen.findByRole('radio', { name: /Meeting A/ });
  await user().click(first);
  expect(screen.queryByRole('radio', { name: /Meeting B/ })).toBeNull();

  vi.setSystemTime(new Date('2026-12-22T11:05:00Z'));
  act(() => void window.dispatchEvent(new Event('focus')));
  const second = await screen.findByRole('radio', { name: /Meeting B/ });
  expect((second as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByRole('radio', { name: /Meeting A/ })).toBeNull();
  await user().click(screen.getByRole('button', { name: 'Start recording' }));
  await waitFor(() =>
    expect(api.startRecording).toHaveBeenCalledWith(
      expect.objectContaining({ calendarEntry: 'b', title: 'Meeting B' }),
    ),
  );
});

it('keeps "not on the calendar" until the meeting it was chosen over has passed', async () => {
  open();
  await user().click(await screen.findByRole('radio', { name: 'Not on the calendar' }));
  const none = () => screen.getByRole('radio', { name: 'Not on the calendar' }) as HTMLInputElement;
  vi.setSystemTime(new Date('2026-12-22T09:20:00Z'));
  act(() => void window.dispatchEvent(new Event('focus')));
  expect(none().checked).toBe(true);
  vi.setSystemTime(new Date('2026-12-22T11:05:00Z'));
  act(() => void window.dispatchEvent(new Event('focus')));
  await screen.findByRole('radio', { name: /Meeting B/ });
  expect(none().checked).toBe(false);
});

it('keeps the timer and Stop when the microphone level cannot be shown', async () => {
  const close = vi.fn(async () => {
    throw new Error('closed');
  });
  vi.stubGlobal(
    'AudioContext',
    class {
      close = close;
      createAnalyser() {
        throw new Error('no audio hardware');
      }
    },
  );
  open();
  await user().click(await screen.findByRole('button', { name: 'Start recording' }));
  expect(await screen.findByRole('timer', { name: 'Recording time' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Stop recording' })).toBeTruthy();
  expect(close).toHaveBeenCalledOnce();
  // The only recording is the one above, so the list does not say there is none.
  expect(screen.queryByText('Nothing recorded yet')).toBeNull();
});

it('releases the microphone level when the page is left, not the recording', async () => {
  const close = vi.fn(async () => {});
  const getByteTimeDomainData = vi.fn((samples: Uint8Array) => samples.fill(192));
  vi.stubGlobal(
    'AudioContext',
    class {
      close = close;
      createAnalyser = () => ({ fftSize: 0, getByteTimeDomainData });
      createMediaStreamSource = () => ({ connect: () => {} });
    },
  );
  const { unmount } = open();
  await user().click(await screen.findByRole('button', { name: 'Start recording' }));
  await screen.findByRole('timer');
  await waitFor(() => expect(getByteTimeDomainData).toHaveBeenCalled());
  unmount();
  expect(close).toHaveBeenCalledOnce();
  const reads = getByteTimeDomainData.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(getByteTimeDomainData).toHaveBeenCalledTimes(reads);
  expect(existingRecorder(`w${workspace}`, 'user:u1')?.live()).toBe(true);
});

it('does not say nothing was recorded beside a recording saved on this device', async () => {
  saved.sessions = [
    {
      id: 'kept',
      workspace: `w${workspace}`,
      owner: 'user:u1',
      source: 'web',
      mediaType: 'audio/webm',
      startedAt: '2026-12-22T08:00:00Z',
      durationMs: 5000,
      state: 'stopped',
      nextIndex: 0,
      sent: [],
    },
  ];
  open();
  expect(await screen.findByText('Not sent yet')).toBeTruthy();
  await waitFor(() => expect(screen.queryByText('Loading recordings…')).toBeNull());
  expect(screen.queryByText('Nothing recorded yet')).toBeNull();
});

it('says nothing was recorded when the list is empty', async () => {
  open();
  expect(await screen.findByText('Nothing recorded yet')).toBeTruthy();
});

it.each([
  ['platform staff', { staff: true }],
  ['a member who can only read', { scopes: ['read'] }],
])('offers no recorder to %s', async (_, who) => {
  open(who);
  expect(await screen.findByText('You can’t record in this workspace.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Start recording' })).toBeNull();
  expect(api.recordings).not.toHaveBeenCalled();
});

it('gives staff no recorder even when the settings are already cached', async () => {
  const wrapper = providers(['read', 'write', 'admin'], true, vi.fn());
  const { result } = renderHook(() => useRecorder(session(['read', 'write', 'admin'])), {
    wrapper,
  });
  expect(result.current.recorder).toBeUndefined();
});

it('tells a server without file storage from Recording turned off', async () => {
  vi.mocked(api.recordingConfig).mockResolvedValue({ ...config, available: false } as never);
  open();
  expect(await screen.findByText('Recording isn’t available on this server.')).toBeTruthy();
});

it('scopes an error to its page only while the member is there, and translates it on screen', async () => {
  let fail: (error: Error) => void = () => {};
  vi.mocked(api.startRecording).mockImplementation(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  window.history.replaceState(null, '', '/recordings');
  const report = vi.fn<ReportFn>();
  open({ report });
  const start = await screen.findByRole('button', { name: 'Start recording' });
  await user().click(start);
  await waitFor(() => expect(api.startRecording).toHaveBeenCalledTimes(1));
  await act(async () => fail(new Error('offline')));
  await waitFor(() => expect(report).toHaveBeenCalledTimes(1));
  expect(report.mock.calls[0]?.[1]).toEqual({ error: true, page: '/recordings' });

  await user().click(start);
  await waitFor(() => expect(api.startRecording).toHaveBeenCalledTimes(2));
  window.history.replaceState(null, '', '/');
  await act(async () => fail(new Error('offline')));
  await waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  expect(report.mock.calls[1]?.[1]).toEqual({ error: true });

  const { container, i18n } = renderLocalized(<>{report.mock.calls[1]?.[0]}</>);
  const english = container.textContent;
  act(() => i18n.activate('he'));
  expect(container.textContent).toMatch(/[א-ת]/);
  expect(container.textContent).not.toBe(english);
});
