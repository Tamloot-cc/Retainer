import { Trans, useLingui } from '@lingui/react/macro';
import type { RecordingConfig } from '@retainer/shared';
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Disc, Eye, Mic, Square, Upload } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { isolate, useUiFormat } from '../../locales/format.js';
import { cn } from '../../ui/core.js';
import { ActionGroup, Button, Empty, Loading, Muted, Notice, Page, Radio } from '../../ui/index.js';
import { QueryError, useReport } from '../state.js';
import { RecordingList } from './list.js';
import {
  clock,
  RECORDINGS_TITLE,
  RecordingLocalError,
  recordingActionMessage,
  uploadMediaType,
} from './parts.js';
import type { Session } from './queue.js';
import { isCapturing, type Recorder, type RecorderNotice } from './recorder.js';
import { recordingListKey, recordingMineKey, recordingOwner, useRecorder } from './use-recorder.js';

/**
 * The Recordings page (recording spec §12): start a recording of a meeting
 * in the room or upload an audio file, and the member's recordings with
 * what can be done with each. Admins see everyone's.
 */

const PAGE = 20;
const CARD = 'rounded-lg border border-border bg-card p-4 md:p-5';
type Act = (run: () => Promise<unknown>) => Promise<void>;

export function RecordingsPage() {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const workspace = session.workspace.id;
  const { allowed, config, usable, recorder, live, waiting, finishing } = useRecorder(session);
  const admin = session.scopes.includes('admin');
  const client = useQueryClient();
  const report = useReport();
  const [busy, setBusy] = useState(false);
  const list = useInfiniteQuery({
    queryKey: [...recordingListKey(workspace), recordingOwner(session), admin],
    initialPageParam: null as string | null,
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.recordings(
          { all: admin, limit: PAGE, ...(context.pageParam ? { before: context.pageParam } : {}) },
          context.signal,
        ),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
    enabled: !!recorder,
    refetchInterval: 5000,
  });
  useEffect(() => {
    void recorder?.refresh();
  }, [recorder]);
  const act: Act = async (run) => {
    const page = window.location.pathname;
    setBusy(true);
    try {
      await run();
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      // Kept to this page, unless the member left it while the action ran.
      report(<ActionError error={error} />, {
        error: true,
        ...(window.location.pathname === page ? { page } : {}),
      });
    } finally {
      try {
        await Promise.all([
          client.invalidateQueries({ queryKey: recordingListKey(workspace) }),
          client.invalidateQueries({ queryKey: recordingMineKey(workspace) }),
        ]);
      } finally {
        setBusy(false);
      }
    }
  };
  const recordings =
    !list.error || isTransientReadError(list.error)
      ? list.data?.pages.flatMap((page) => page.recordings)
      : undefined;
  const recording = isCapturing(live);
  const liveId = isCapturing(live) ? live.id : undefined;
  return (
    <Page title={i18n._(RECORDINGS_TITLE)} icon={<Disc size={16} aria-hidden />}>
      {!recorder ? (
        allowed && config.isPending ? (
          <Loading>
            <Trans>Loading recordings…</Trans>
          </Loading>
        ) : allowed && config.error ? (
          <QueryError
            error={config.error}
            title={t`Couldn’t load recordings`}
            retry={() => void config.refetch()}
            retrying={config.isFetching}
          />
        ) : !allowed ? (
          <Empty
            title={t`You can’t record in this workspace.`}
            description={t`Recording is for workspace members who can make changes.`}
          />
        ) : !config.data?.available ? (
          <Empty
            title={t`Recording isn’t available on this server.`}
            description={t`Set up file storage with RETAINER_FILE_STORAGE to enable recording.`}
          />
        ) : (
          <Empty
            title={t`Recording is turned off in this workspace.`}
            description={
              admin
                ? t`Turn it on in Settings to record meetings and upload audio.`
                : t`A workspace admin can turn it on in Settings.`
            }
            action={
              admin ? (
                <Button asChild touch>
                  <Link to="/settings" search={{ tab: 'recording' }}>
                    <Trans>Open settings</Trans>
                  </Link>
                </Button>
              ) : undefined
            }
          />
        )
      ) : (
        <div className="flex flex-col gap-8">
          <div className="flex flex-col gap-3">
            {recorder.notice ? (
              <Notice warning>
                <RecorderNoticeText notice={recorder.notice} />
              </Notice>
            ) : null}
            {recording ? (
              <LiveRecording recorder={recorder} workspaceName={session.workspace.name} />
            ) : usable && config.data ? (
              <StartRecording
                recorder={recorder}
                config={config.data}
                workspaceName={session.workspace.name}
                busy={busy || live.phase === 'starting'}
                act={act}
              />
            ) : (
              <section className={CARD}>
                <Muted small>
                  <Trans>Recording is turned off in this workspace.</Trans>
                </Muted>
              </section>
            )}
          </div>
          {waiting.length ? (
            <section className="flex flex-col gap-2">
              <h2 className="text-sm font-medium">
                <Trans>Not sent yet</Trans>
              </h2>
              <ul className="divide-y divide-border rounded-lg border border-border">
                {waiting.map((session_) => (
                  <Waiting
                    key={session_.id}
                    session={session_}
                    recorder={recorder}
                    busy={busy}
                    act={act}
                  />
                ))}
              </ul>
              {recorder.error ? (
                <Muted small>
                  {recorder.error === 'save_local' ? (
                    <Trans>
                      Couldn’t save the recording status on this device. Check the recordings below
                      before finishing or discarding.
                    </Trans>
                  ) : (
                    <Trans>Retainer is trying to send the saved recording again.</Trans>
                  )}
                </Muted>
              ) : null}
            </section>
          ) : null}
          <div className="flex flex-col gap-3">
            {list.error ? (
              <QueryError
                error={list.error}
                title={
                  list.isFetchNextPageError
                    ? t`Couldn’t load more recordings`
                    : recordings
                      ? t`Couldn’t refresh recordings`
                      : t`Couldn’t load recordings`
                }
                stale={
                  recordings && !list.isFetchNextPageError
                    ? t`Showing the last loaded recording statuses.`
                    : undefined
                }
                retry={() =>
                  void (list.isFetchNextPageError ? list.fetchNextPage() : list.refetch())
                }
                retrying={list.isFetching}
              />
            ) : list.isPending ? (
              <Loading>
                <Trans>Loading recordings…</Trans>
              </Loading>
            ) : null}
            <RecordingList
              // The recording under way has its card above; saved ones have their own list.
              recordings={recordings?.filter(
                (r) => r.id !== liveId && !waiting.some((s) => s.id === r.id),
              )}
              everyone={admin}
              more={
                recordings && list.hasNextPage && !list.isFetchNextPageError
                  ? { loading: list.isFetchingNextPage, load: () => void list.fetchNextPage() }
                  : undefined
              }
              stale={!!list.error && !list.isFetchNextPageError}
              partial={
                list.hasNextPage || !!list.error || recording || finishing || waiting.length > 0
              }
              busy={busy}
              act={act}
            />
          </div>
        </div>
      )}
    </Page>
  );
}

/** Translated where it shows, so an error already on screen follows the language. */
function ActionError({ error }: { error: Error }) {
  const { i18n } = useLingui();
  return <>{i18n._(recordingActionMessage(error))}</>;
}

function RecorderNoticeText({ notice }: { notice: RecorderNotice }) {
  const { t } = useLingui();
  if (notice.kind === 'local_save_failed')
    return (
      <>{t`Saving the audio on this device failed. The first ${clock(notice.savedMs)} was saved. Finish or discard it below.`}</>
    );
  if (notice.kind === 'remote_limit')
    return notice.code === 'storage_quota_exceeded' ? (
      <Trans>
        The workspace audio storage limit was reached. The recording stopped and the audio already
        sent is kept.
      </Trans>
    ) : (
      <Trans>
        The recording reached the server’s size limit. The recording stopped and the audio already
        sent is kept.
      </Trans>
    );
  switch (notice.limit) {
    case 'duration':
      return <>{t`The recording stopped at the ${clock(notice.durationMs)} duration limit.`}</>;
    case 'size':
      return <Trans>The recording stopped at the size limit for one recording.</Trans>;
    case 'parts':
      return <Trans>The recording stopped at the limit on audio parts for one recording.</Trans>;
  }
}

const MINUTE = 60_000;
const CALENDAR_STEP = 5 * MINUTE;

function StartRecording({
  recorder,
  config,
  workspaceName,
  busy,
  act,
}: {
  recorder: Recorder;
  config: RecordingConfig;
  workspaceName: string;
  busy: boolean;
  act: Act;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  const timeOptions = { hour: 'numeric', minute: '2-digit' } as const;
  const file = useRef<HTMLInputElement>(null);
  // The page can stay open from one meeting to the next.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, 15_000);
    window.addEventListener('focus', tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  }, []);
  const step = Math.floor(now / CALENDAR_STEP) * CALENDAR_STEP;
  const calendar = useQuery({
    queryKey: [recorder.workspace, 'recordings', 'calendar-now', step],
    queryFn: ({ signal }) =>
      api.getCalendar(
        {
          from: new Date(step - 3 * 60 * MINUTE).toISOString(),
          to: new Date(step + 60 * MINUTE).toISOString(),
        },
        signal,
      ),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: MINUTE,
  });
  // The calendar entries on now (§7.1): one is offered first.
  const entries = useMemo(() => {
    const seen = new Map<string, { id: string; title: string; startsAt: string; endsAt: string }>();
    for (const calendar_ of calendar.data?.calendars ?? [])
      for (const entry of calendar_.entries ?? [])
        if (
          !entry.allDay &&
          entry.status !== 'cancelled' &&
          Date.parse(entry.startsAt) <= now + 10 * MINUTE &&
          Date.parse(entry.endsAt) >= now
        )
          seen.set(entry.id, entry);
    return [...seen.values()];
  }, [calendar.data, now]);
  // A choice lasts while its meeting is offered; "not on the calendar", while
  // any meeting it was chosen over is.
  const [chosen, setChosen] = useState<{ id: string | null; over: string[] }>();
  const offered = (id: string) => entries.some((e) => e.id === id);
  const holds = chosen && (chosen.id ? offered(chosen.id) : chosen.over.some(offered));
  const entry = holds ? chosen.id : (entries[0]?.id ?? null);
  const choose = (id: string | null) => setChosen({ id, over: entries.map((e) => e.id) });
  const active = useQuery({
    queryKey: [recorder.workspace, 'recordings', 'active', entry],
    queryFn: ({ signal }) => api.activeRecordings({ calendarEntry: entry as string }, signal),
    enabled: !!entry,
    refetchInterval: 15_000,
  });
  const others = active.data?.recordings ?? [];
  const title = entries.find((e) => e.id === entry)?.title;
  const heading = useId();
  return (
    <section className={cn(CARD, 'flex flex-col gap-4')} aria-labelledby={heading}>
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="flex size-10 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive"
        >
          <Mic size={18} />
        </span>
        <div className="min-w-0">
          <h2 id={heading} className="text-base font-semibold">
            <Trans>Record a meeting</Trans>
          </h2>
          <p className="mt-0.5 text-sm text-secondary-foreground">
            <Trans>
              Records the microphone, for a meeting in the room. The recording goes to{' '}
              <strong>
                <bdi>{workspaceName}</bdi>
              </strong>
              .
            </Trans>
          </p>
        </div>
      </div>
      {entries.length ? (
        <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
          <legend className="mb-1.5 text-sm font-medium">
            <Trans>Which meeting is this?</Trans>
          </legend>
          {entries.map((e) => (
            <Radio
              key={e.id}
              name="recording-entry"
              checked={entry === e.id}
              onChange={() => choose(e.id)}
              label={<bdi dir="auto">{e.title || t`Untitled meeting`}</bdi>}
              description={
                <bdi dir="auto">
                  {format.time(new Date(e.startsAt), timeOptions)}
                  {' – '}
                  {format.time(new Date(e.endsAt), timeOptions)}
                </bdi>
              }
            />
          ))}
          <Radio
            name="recording-entry"
            checked={entry === null}
            onChange={() => choose(null)}
            label={t`Not on the calendar`}
          />
        </fieldset>
      ) : null}
      {others.length ? (
        <Notice warning>
          {others.map((o) => {
            const name = isolate(o.owner.name ?? t`Someone`);
            return (
              <p key={o.id}>
                {o.mine
                  ? t`You are already recording this meeting.`
                  : t`${name} is already recording this meeting.`}
              </p>
            );
          })}
          <Trans>A second recording becomes a second event.</Trans>
        </Notice>
      ) : null}
      <ActionGroup>
        <Button
          variant="primary"
          touch
          disabled={busy}
          onClick={() =>
            void act(() =>
              recorder.start({
                ...(title ? { title } : {}),
                ...(entry ? { calendarEntry: entry } : {}),
              }),
            )
          }
        >
          <span aria-hidden className="size-2 rounded-full bg-current" />
          <Trans>Start recording</Trans>
        </Button>
        <Button touch disabled={busy} onClick={() => file.current?.click()}>
          <Upload size={14} aria-hidden />
          <Trans>Upload audio</Trans>
        </Button>
        <input
          ref={file}
          type="file"
          accept={config.uploadMediaTypes.join(',')}
          aria-label={t`Audio file to upload`}
          hidden
          onChange={(e) => {
            const chosenFile = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (!chosenFile) return;
            const type = uploadMediaType(chosenFile, config.uploadMediaTypes);
            void act(async () => {
              if (!type)
                throw new RecordingLocalError(
                  'UnsupportedAudioFormat',
                  'That file is not an audio format Retainer takes.',
                );
              if (chosenFile.size > config.limits.bytes)
                throw new RecordingLocalError(
                  'AudioFileTooLarge',
                  'That file is too large to upload.',
                );
              await recorder.upload(chosenFile, type, entry ? { calendarEntry: entry } : {});
            });
          }}
        />
      </ActionGroup>
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <Eye size={14} aria-hidden className="mt-px shrink-0" />
        {config.transcription
          ? t`The text of this meeting will be visible to your workspace.`
          : t`This recording will be visible to your workspace.`}
      </p>
    </section>
  );
}

function LiveRecording({ recorder, workspaceName }: { recorder: Recorder; workspaceName: string }) {
  const { t } = useLingui();
  const live = useSyncExternalStore(recorder.subscribe, recorder.snapshot);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  if (live.phase !== 'recording' && live.phase !== 'stopping') return null;
  return (
    <section
      className={cn(CARD, 'flex flex-col gap-4 border-destructive/30 bg-destructive/5')}
      aria-label={t`Recording now`}
    >
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <div className="flex min-w-0 flex-1 items-center gap-4">
          {live.phase === 'recording' ? (
            <span
              role="timer"
              dir="ltr"
              className="text-4xl font-semibold tabular-nums tracking-tight"
              aria-label={t`Recording time`}
            >
              {clock(now - live.startedAt)}
            </span>
          ) : (
            <span className="text-2xl font-semibold text-muted-foreground">
              <Trans>Saving…</Trans>
            </span>
          )}
          {live.phase === 'recording' ? <MicLevel recorder={recorder} /> : null}
        </div>
        <Button
          variant="destructive"
          touch
          disabled={live.phase !== 'recording'}
          onClick={() => recorder.stop()}
        >
          <Square size={12} aria-hidden fill="currentColor" />
          <Trans>Stop recording</Trans>
        </Button>
      </div>
      <Muted small>
        <Trans>
          Going to{' '}
          <strong>
            <bdi>{workspaceName}</bdi>
          </strong>
          . You can leave this page; the recording goes on.
        </Trans>
      </Muted>
      {live.phase === 'recording' && live.alsoRecording.length ? (
        <Notice warning>
          {live.alsoRecording.map((o) => {
            const name = isolate(o.owner.name ?? t`Someone`);
            return (
              <p key={o.id}>
                <Trans>{name} is also recording this meeting.</Trans>
              </p>
            );
          })}
        </Notice>
      ) : null}
    </section>
  );
}

const BARS = [0.55, 0.8, 1, 0.8, 0.55];
const LEVEL_MS = 100;
/**
 * How loud the microphone is now, so a silent room or a muted microphone
 * shows. Only a help: without it the recording and its Stop go on.
 */
function MicLevel({ recorder }: { recorder: Recorder }) {
  const bars = useRef<HTMLSpanElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const stream = recorder.input();
    if (!stream || typeof AudioContext === 'undefined') return setFailed(true);
    let context: AudioContext | undefined;
    const close = () => void context?.close().catch(() => {});
    try {
      context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      let shown = '';
      const timer = setInterval(() => {
        analyser.getByteTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128) / 128);
        const level = Math.min(1, peak * 2.5).toFixed(2);
        if (level === shown) return;
        shown = level;
        bars.current?.style.setProperty('--level', level);
      }, LEVEL_MS);
      return () => {
        clearInterval(timer);
        close();
      };
    } catch {
      close();
      setFailed(true);
    }
  }, [recorder]);
  if (failed) return null;
  return (
    <span ref={bars} aria-hidden dir="ltr" className="flex h-8 items-center gap-1 text-destructive">
      {BARS.map((weight, index) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed bars
          key={index}
          className="h-full w-1 rounded-full bg-current motion-safe:transition-transform motion-safe:duration-100"
          style={{ transform: `scaleY(calc(0.15 + 0.85 * var(--level, 0) * ${weight}))` }}
        />
      ))}
    </span>
  );
}

function Waiting({
  session,
  recorder,
  busy,
  act,
}: {
  session: Session;
  recorder: Recorder;
  busy: boolean;
  act: Act;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="wrap-anywhere text-sm font-medium">
          <bdi dir="auto">
            {session.title ??
              format.timestamp(
                new Date(session.startedAt),
                { dateStyle: 'medium' },
                { timeStyle: 'short' },
              )}
          </bdi>
        </span>
        <Muted small>
          <bdi dir="ltr">{clock(session.durationMs)}</bdi>
          {' · '}
          {session.discard
            ? t`Discarding: Retainer has not confirmed it yet, and sends nothing more of it.`
            : session.source === 'upload'
              ? t`Part of this file has not been sent.`
              : t`This recording stopped before it was all sent. It is saved on this device.`}
        </Muted>
      </div>
      <ActionGroup>
        {session.discard ? null : (
          <Button
            size="small"
            disabled={busy}
            onClick={() => void act(() => recorder.finishWaiting(session.id))}
          >
            <Trans>Finish</Trans>
          </Button>
        )}
        <Button
          size="small"
          variant="ghost"
          disabled={busy}
          onClick={() => void act(() => recorder.discardWaiting(session.id))}
        >
          {session.discard ? t`Retry discard` : t`Discard`}
        </Button>
      </ActionGroup>
    </li>
  );
}
