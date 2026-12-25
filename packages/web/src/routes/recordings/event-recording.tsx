import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { EventDetails, RecordingSpeaker, RecordingTurn } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Input, Muted, Notice, Row, Stack } from '../../ui/index.js';
import { CandidateRecord } from '../records/record-actions.js';
import { recordWriteFailure } from '../records/words.js';
import { QueryError } from '../state.js';
import { clock, recordingActionMessage, speakerLabel, speakerName } from './parts.js';
import { useRecordingConfig } from './use-recorder.js';

/**
 * A recorded meeting on its event page (recording spec §12): the player,
 * the transcript, where a click on a line plays from that moment, and the
 * speakers' names, which people can set (§8.2).
 */

type Recording = NonNullable<EventDetails['recording']>;

/** Fetch a new playback address this long before the old one ends (§5.6). */
const RENEW_BEFORE_MS = 5 * 60_000;
/** When to fetch a new playback address: before it expires, never sooner than 5 s. */
export function renewDelay(expiresAt: string, now = Date.now()) {
  return Math.max(5000, Date.parse(expiresAt) - now - RENEW_BEFORE_MS);
}
/** Whether an address is too close to its end to start playing or seeking with. */
export const addressExpired = (expiresAt: string, now = Date.now()) =>
  Date.parse(expiresAt) - now < 30_000;

export function EventRecording({ recording, canEdit }: { recording: Recording; canEdit: boolean }) {
  const { t } = useLingui();
  const audio = useRef<HTMLAudioElement>(null);
  const [now, setNow] = useState(0);
  function seek(ms: number) {
    const player = audio.current;
    if (!player) return;
    player.currentTime = ms / 1000;
    void player.play().catch(() => {});
  }
  return (
    <Stack>
      <h3 className="font-medium">
        <Trans>Recording</Trans>
      </h3>
      {recording.partial ? (
        <Notice warning announce={false}>
          <Trans>The recording stopped early: this is the audio that arrived.</Trans>
        </Notice>
      ) : null}
      {recording.audio ? (
        <Player
          id={recording.id}
          durationMs={recording.durationMs}
          audio={audio}
          onTime={(ms) => setNow(ms)}
        />
      ) : (
        <Muted>
          <Trans>The audio was erased</Trans>
          {recording.durationMs ? t` (${clock(recording.durationMs)})` : ''}
          <Trans>. The text stays.</Trans>
        </Muted>
      )}
      <Transcript
        recording={recording}
        canEdit={canEdit}
        playing={recording.audio ? now : null}
        onSeek={recording.audio ? seek : undefined}
      />
    </Stack>
  );
}

function Player({
  id,
  durationMs,
  audio,
  onTime,
}: {
  id: string;
  durationMs: number | null;
  audio: React.RefObject<HTMLAudioElement | null>;
  onTime: (ms: number) => void;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const playback = useQuery({
    queryKey: [session.workspace.id, 'recordings', id, 'playback'],
    queryFn: () => api.recordingPlayback(id),
    // The address lasts an hour: a new one comes before it ends, on an open page too.
    refetchInterval: (query) => (query.state.data ? renewDelay(query.state.data.expiresAt) : false),
    refetchOnWindowFocus: false,
  });
  const url = playback.data?.url;
  // A new address keeps where the player was, and whether it was playing.
  useEffect(() => {
    const player = audio.current;
    if (!player || !url || player.getAttribute('src') === url) return;
    const at = player.currentTime;
    const playing = !player.paused;
    player.setAttribute('src', url);
    if (!at && !playing) return;
    const resume = () => {
      player.currentTime = at;
      if (playing) void player.play().catch(() => {});
    };
    player.addEventListener('loadedmetadata', resume, { once: true });
    player.load();
  }, [url, audio]);
  // Playing or seeking with an address about to end asks for a new one first.
  const renewIfDue = () => {
    if (playback.data && addressExpired(playback.data.expiresAt)) void playback.refetch();
  };
  if (playback.error)
    return (
      <QueryError
        error={playback.error}
        title={t`Couldn’t load recording audio`}
        retry={() => void playback.refetch()}
        retrying={playback.isFetching}
      />
    );
  if (!playback.data)
    return (
      <Muted>
        <Trans>Loading the audio…</Trans>
      </Muted>
    );
  const length = durationMs ?? playback.data.durationMs;
  // An uploaded file in a format this browser does not play is offered as a download.
  const playable =
    typeof document !== 'undefined' &&
    document.createElement('audio').canPlayType(playback.data.mediaType) !== '';
  return (
    <Stack gap="small">
      {playable ? (
        // biome-ignore lint/a11y/useMediaCaption: the transcript below is the meeting's text.
        <audio
          ref={audio}
          controls
          preload="metadata"
          aria-label={t`Meeting audio`}
          className="w-full"
          onTimeUpdate={(e) => onTime(e.currentTarget.currentTime * 1000)}
          onPlay={renewIfDue}
          onSeeking={renewIfDue}
        />
      ) : (
        <Muted>
          <Trans>This browser cannot play this audio file.</Trans>
        </Muted>
      )}
      <Row>
        {length ? (
          <Muted small>
            <Trans>Length {clock(length)}</Trans>
          </Muted>
        ) : null}
        <Button size="small" variant="ghost" asChild>
          {/* Its address is on another origin, where `download` is ignored. */}
          <a href={playback.data.url} target="_blank" rel="noopener noreferrer">
            <Trans>Open audio</Trans>
          </a>
        </Button>
      </Row>
    </Stack>
  );
}

function Transcript({
  recording,
  canEdit,
  playing,
  onSeek,
}: {
  recording: Recording;
  canEdit: boolean;
  playing: number | null;
  onSeek: ((ms: number) => void) | undefined;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const ready = recording.transcript === 'ready';
  const pages = useInfiniteQuery({
    queryKey: [session.workspace.id, 'recordings', recording.id, 'transcript'],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam, signal }) =>
      api.recordingTranscript(recording.id, pageParam ?? undefined, signal),
    getNextPageParam: (page) => page.nextAfter ?? undefined,
    enabled: ready,
  });
  const transcribe = useMutation({
    mutationFn: () => api.transcribeRecording(recording.id),
    onSuccess: () => client.invalidateQueries({ queryKey: [session.workspace.id] }),
  });
  const config = useRecordingConfig(session.workspace.id, canEdit);
  // While the text is being written out, follow the recording, and reload
  // the event once it is done.
  const pending = recording.transcript === 'pending';
  const latest = useQuery({
    queryKey: [session.workspace.id, 'recordings', recording.id],
    queryFn: ({ signal }) => api.recording(recording.id, signal),
    enabled: pending,
    refetchInterval: 5000,
  });
  const settled = pending && latest.data && latest.data.transcript !== 'pending';
  useEffect(() => {
    if (settled) void client.invalidateQueries({ queryKey: [session.workspace.id] });
  }, [settled, client, session.workspace.id]);
  if (!ready)
    return (
      <Stack>
        <Muted>
          {recording.transcript === 'pending'
            ? t`Writing out the text… This page shows it once it is ready.`
            : recording.transcript === 'failed'
              ? t`Couldn’t write out the text.`
              : t`No text was written out for this recording.`}
        </Muted>
        {canEdit && !pending && recording.audio && config.data?.transcription ? (
          <ActionGroup>
            <Button
              size="small"
              disabled={transcribe.isPending}
              onClick={() => transcribe.mutate()}
            >
              <Trans>Transcribe</Trans>
            </Button>
          </ActionGroup>
        ) : null}
        {transcribe.error ? (
          <Notice error>
            {i18n._(
              recordingActionMessage(
                transcribe.error,
                msg`Couldn’t start the transcription. Reload and try again.`,
              ),
            )}
          </Notice>
        ) : null}
      </Stack>
    );
  const failure = pages.error ? (
    <QueryError
      error={pages.error}
      title={
        pages.isFetchNextPageError
          ? t`Couldn’t load more of the transcript`
          : t`Couldn’t load the transcript`
      }
      retry={pages.isFetchNextPageError ? undefined : () => void pages.refetch()}
      retrying={pages.isFetching}
    />
  ) : null;
  if (!pages.data)
    return (
      failure ?? (
        <Muted>
          <Trans>Loading the text…</Trans>
        </Muted>
      )
    );
  const turns = pages.data.pages.flatMap((page) => page.turns);
  const speakers = pages.data.pages.at(-1)?.speakers ?? {};
  // The line playing now: the last one that started before the player's time.
  const current =
    playing === null ? -1 : turns.findLastIndex((turn) => turn.startMs <= playing + 250);
  return (
    <Stack>
      {failure}
      <Speakers id={recording.id} turns={turns} speakers={speakers} canEdit={canEdit} />
      <ol aria-label={t`Transcript`} className="flex flex-col gap-1">
        {turns.map((turn, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a transcript's turns never move; two may start together.
          <li key={`${turn.startMs}-${i}`}>
            <Line turn={turn} speakers={speakers} current={i === current} onSeek={onSeek} />
          </li>
        ))}
      </ol>
      {pages.hasNextPage ? (
        <Button disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
          <Trans>Load more</Trans>
        </Button>
      ) : null}
    </Stack>
  );
}

function Line({
  turn,
  speakers,
  current,
  onSeek,
}: {
  turn: RecordingTurn;
  speakers: Record<string, RecordingSpeaker>;
  current: boolean;
  onSeek: ((ms: number) => void) | undefined;
}) {
  const { t } = useLingui();
  const body = (
    <>
      <span className="w-14 shrink-0 tabular-nums text-xs text-muted-foreground">
        {clock(turn.startMs)}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="text-xs font-medium">
          <SpeakerName speaker={turn.speaker} speakers={speakers} />
        </span>
        <span className="whitespace-pre-wrap break-words text-sm">{turn.text}</span>
      </span>
    </>
  );
  return onSeek ? (
    <button
      type="button"
      aria-current={current ? 'true' : undefined}
      title={t`Play from ${clock(turn.startMs)}`}
      onClick={() => onSeek(turn.startMs)}
      className="flex w-full gap-2 rounded-md px-2 py-1.5 text-start hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-selection"
    >
      {body}
    </button>
  ) : (
    <div className="flex gap-2 px-2 py-1.5">{body}</div>
  );
}

function SpeakerName({
  speaker,
  speakers,
}: {
  speaker: string;
  speakers: Record<string, RecordingSpeaker>;
}) {
  const { i18n } = useLingui();
  const named = speakers[speaker];
  if (named && 'recordId' in named) return <CandidateRecord id={named.recordId} />;
  return <>{speakerName(speaker, speakers) ?? speakerLabel(speaker, i18n)}</>;
}

function Speakers({
  id,
  turns,
  speakers,
  canEdit,
}: {
  id: string;
  turns: RecordingTurn[];
  speakers: Record<string, RecordingSpeaker>;
  canEdit: boolean;
}) {
  const { t, i18n } = useLingui();
  const labels = [...new Set(turns.map((t) => t.speaker))];
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const { session } = useWorkspace();
  const client = useQueryClient();
  const name = useMutation({
    mutationFn: (input: { label: string; name: string }) =>
      api.nameRecordingSpeakers(id, {
        speakers: { [input.label]: input.name.trim() ? { name: input.name.trim() } : null },
      }),
    onSuccess: () => {
      setEditing(null);
      return client.invalidateQueries({
        queryKey: [session.workspace.id, 'recordings', id, 'transcript'],
      });
    },
  });
  if (!labels.length) return null;
  return (
    <Stack gap="small">
      <span className="text-sm font-medium">
        <Trans>Speakers</Trans>
      </span>
      <ul aria-label={t`Speakers`} className="flex flex-col gap-1">
        {labels.map((label) => (
          <li key={label}>
            {editing === label ? (
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  name.mutate({ label, name: draft });
                }}
              >
                <Input
                  aria-label={t`Name for ${speakerLabel(label, i18n)}`}
                  value={draft}
                  placeholder={speakerLabel(label, i18n)}
                  onChange={(e) => setDraft(e.currentTarget.value)}
                  autoFocus
                />
                <Button type="submit" size="small" disabled={name.isPending}>
                  <Trans>Save</Trans>
                </Button>
                <Button size="small" variant="ghost" onClick={() => setEditing(null)}>
                  <Trans>Cancel</Trans>
                </Button>
              </form>
            ) : (
              <Row>
                <Muted small>{speakerLabel(label, i18n)}</Muted>
                <span className="text-sm">
                  {speakers[label] ? (
                    <SpeakerName speaker={label} speakers={speakers} />
                  ) : (
                    <Muted>
                      <Trans>Not named</Trans>
                    </Muted>
                  )}
                </span>
                {canEdit ? (
                  <Button
                    size="small"
                    variant="ghost"
                    aria-label={t`Name ${speakerLabel(label, i18n)}`}
                    onClick={() => {
                      setDraft(speakerName(label, speakers) ?? '');
                      setEditing(label);
                    }}
                  >
                    <Trans>Name</Trans>
                  </Button>
                ) : null}
              </Row>
            )}
          </li>
        ))}
      </ul>
      {name.error ? (
        <Notice error>
          {i18n._(recordWriteFailure(name.error, msg`Couldn’t save the name. Try again.`))}
        </Notice>
      ) : null}
    </Stack>
  );
}
