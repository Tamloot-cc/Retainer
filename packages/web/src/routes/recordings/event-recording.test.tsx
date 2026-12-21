import type { SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { addressExpired, EventRecording, renewDelay } from './event-recording.js';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));
afterEach(() => vi.restoreAllMocks());

const recording = {
  id: 'rec1',
  durationMs: 125_000,
  transcript: 'ready' as const,
  partial: false,
  calendarEntry: null,
  audio: true,
};

function renderIn(children: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          session: { workspace: { id: 'w1' } } as unknown as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        {children}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

describe('a recorded meeting on its event page (§12)', () => {
  it('shows names for labels, the saved length, and plays from a clicked line', async () => {
    // jsdom plays nothing; pretend this browser plays WebM, and watch the seek.
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(api, 'recordingPlayback').mockResolvedValue({
      url: 'https://bytes.test/audio',
      expiresAt: new Date().toISOString(),
      mediaType: 'audio/webm',
      durationMs: 125_000,
    });
    vi.spyOn(api, 'recordingTranscript').mockResolvedValue({
      turns: [
        { speaker: 'speaker_0', startMs: 0, text: 'Hello there.' },
        { speaker: 'speaker_1', startMs: 65_000, text: 'Hi Dana.' },
      ],
      speakers: { speaker_0: { name: 'Dana' } },
      nextAfter: null,
    });
    const named = vi.spyOn(api, 'nameRecordingSpeakers').mockResolvedValue({} as never);
    renderIn(<EventRecording recording={recording} canEdit />);
    await screen.findByText('Hi Dana.');
    expect(screen.getByText('Length 2:05')).toBeTruthy();
    // Speaker 1 has a name; Speaker 2 does not.
    expect(screen.getAllByText('Dana').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Speaker 2').length).toBeGreaterThan(0);
    const audio = screen.getByLabelText('Meeting audio') as HTMLAudioElement;
    await userEvent.click(screen.getByRole('button', { name: /Hi Dana\./ }));
    expect(audio.currentTime).toBe(65);
    expect(play).toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Name Speaker 2' }));
    await userEvent.type(screen.getByLabelText('Name for Speaker 2'), 'Eli');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(named).toHaveBeenCalledWith('rec1', { speakers: { speaker_1: { name: 'Eli' } } }),
    );
  });

  it('offers a download when the browser cannot play the file, and says when text is pending', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
    vi.spyOn(api, 'recordingPlayback').mockResolvedValue({
      url: 'https://bytes.test/audio',
      expiresAt: new Date().toISOString(),
      mediaType: 'audio/flac',
      durationMs: null,
    });
    renderIn(<EventRecording recording={{ ...recording, transcript: 'pending' }} canEdit />);
    await screen.findByText('This browser cannot play this audio file.');
    expect(screen.getByRole('link', { name: 'Open audio' })).toBeTruthy();
    expect(screen.getByText(/Writing out the text/)).toBeTruthy();
  });

  it('offers to write out the text only when the server transcribes', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
    vi.spyOn(api, 'recordingPlayback').mockResolvedValue({
      url: 'https://bytes.test/audio',
      expiresAt: new Date().toISOString(),
      mediaType: 'audio/webm',
      durationMs: null,
    });
    const config = vi
      .spyOn(api, 'recordingConfig')
      .mockResolvedValue({ transcription: false } as never);
    renderIn(<EventRecording recording={{ ...recording, transcript: 'off' }} canEdit />);
    await waitFor(() => expect(config).toHaveBeenCalled());
    await screen.findByText('No text was written out for this recording.');
    expect(screen.queryByRole('button', { name: 'Transcribe' })).toBeNull();
    config.mockResolvedValue({ transcription: true } as never);
    renderIn(<EventRecording recording={{ ...recording, transcript: 'off' }} canEdit />);
    await screen.findByRole('button', { name: 'Transcribe' });
  });

  it('follows text being written out, and reloads the event once it is done', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
    vi.spyOn(api, 'recordingPlayback').mockResolvedValue({
      url: 'https://bytes.test/audio',
      expiresAt: new Date().toISOString(),
      mediaType: 'audio/webm',
      durationMs: null,
    });
    vi.spyOn(api, 'recordingConfig').mockResolvedValue({ transcription: true } as never);
    vi.spyOn(api, 'recording').mockResolvedValue({ transcript: 'ready' } as never);
    const reload = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    renderIn(<EventRecording recording={{ ...recording, transcript: 'pending' }} canEdit />);
    await waitFor(() => expect(reload).toHaveBeenCalledWith({ queryKey: ['w1'] }));
  });

  it('says plainly when the audio was erased', () => {
    renderIn(
      <EventRecording
        recording={{ ...recording, audio: false, transcript: 'off' }}
        canEdit={false}
      />,
    );
    expect(screen.getByText(/The audio was erased \(2:05\)/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Transcribe' })).toBeNull();
  });
});

describe('the playback address (§5.6)', () => {
  it('is renewed five minutes before it ends, and counts as ended in its last 30 seconds', () => {
    const now = Date.parse('2026-12-02T10:00:00Z');
    expect(renewDelay('2026-12-02T11:00:00Z', now)).toBe(55 * 60_000);
    expect(renewDelay('2026-12-02T10:01:00Z', now)).toBe(5000);
    expect(addressExpired('2026-12-02T10:00:20Z', now)).toBe(true);
    expect(addressExpired('2026-12-02T10:10:00Z', now)).toBe(false);
  });
});

it('keeps a speaker-name draft when language changes, then sends the original speaker ID', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
  vi.spyOn(api, 'recordingPlayback').mockResolvedValue({
    url: 'https://bytes.test/audio',
    expiresAt: new Date().toISOString(),
    mediaType: 'audio/webm',
    durationMs: 125_000,
  });
  vi.spyOn(api, 'recordingTranscript').mockResolvedValue({
    turns: [{ speaker: 'speaker_0', startMs: 0, text: 'דנה Levi · Acme Q4' }],
    speakers: {},
    nextAfter: null,
  });
  const named = vi.spyOn(api, 'nameRecordingSpeakers').mockResolvedValue({} as never);
  const { i18n } = renderIn(<EventRecording recording={recording} canEdit />);
  await screen.findByText('דנה Levi · Acme Q4');
  await userEvent.click(screen.getByRole('button', { name: /^Name Speaker 1$/ }));
  const input = screen.getByRole('textbox', { name: /^Name for Speaker 1$/ });
  await userEvent.type(input, 'דנה Levi');
  await act(async () => i18n.activate('he'));
  expect(screen.getByRole('textbox', { name: /^שם עבור דובר 1$/ })).toBe(input);
  expect(input).toHaveProperty('value', 'דנה Levi');
  await userEvent.click(screen.getByRole('button', { name: /^שמירה$/ }));
  await waitFor(() =>
    expect(named).toHaveBeenCalledWith('rec1', { speakers: { speaker_0: { name: 'דנה Levi' } } }),
  );
});
