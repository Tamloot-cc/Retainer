import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { RecordingConfig, RecordingView, Session as WebSession } from '@retainer/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, canMutate } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { isolate, useUiFormat } from '../../locales/format.js';
import {
  ActionGroup,
  Badge,
  Button,
  Loading,
  Muted,
  Notice,
  PanelBody,
  PanelHeader,
  Radio,
  Row,
  Stack,
} from '../../ui/index.js';
import type { ShellRecorder } from '../../ui/shell.js';
import { LocalizedQueryError } from '../state.js';
import { RecordingList } from './list.js';
import {
  clock,
  outstandingRecordings,
  RECORD_ACTION,
  RecordingLocalError,
  recordingActionMessage,
  recordingsMark,
  uploadMediaType,
} from './parts.js';
import type { Session } from './queue.js';
import type { RecorderNotice } from './recorder.js';
import { existingRecorder, type Recorder, recorderFor } from './recorder.js';

/**
 * The Record button's panel (recording spec §12): start a recording of a
 * meeting in the room or upload an audio file, and the member's recordings
 * with what can be done with each. Admins see everyone's.
 */

const configKey = (workspace: string) => [workspace, 'recordings', 'config'] as const;
const listKey = (workspace: string) => [workspace, 'recordings', 'list'] as const;
const PAGE = 20;
/** Whose recordings these are on this browser (§12): never another member's. */
export const recordingOwner = (session: WebSession) => `${session.actor.type}:${session.actor.id}`;

const MARK_WORDS = {
  recording: {
    label: msg({ message: 'Recording', context: 'recording status' }),
    description: msg`Recording now`,
  },
  busy: { label: msg`Processing`, description: msg`A recording is being processed` },
  failed: { label: msg`Needs attention`, description: msg`A recording needs attention` },
};

/** Whether the workspace records, read once a session; shared by Settings. */
export function useRecordingConfig(workspace: string, enabled = true) {
  return useQuery({
    queryKey: configKey(workspace),
    queryFn: ({ signal }) => api.recordingConfig(signal),
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

/** What the shell needs for the Record button, or undefined when the member cannot record here. */
export function useRecorderButton(session: WebSession): ShellRecorder | undefined {
  const { t, i18n } = useLingui();
  const workspace = session.workspace.id;
  const owner = recordingOwner(session);
  const allowed = canMutate(session);
  const config = useRecordingConfig(workspace, allowed);
  const usable = allowed && !!config.data?.available && !!config.data.enabled;
  const [open, setOpen] = useState(false);
  // Turning Recording off blocks new starts. A recording under way keeps its
  // Stop, and recordings saved on this device are still sent and finished.
  const kept =
    allowed && config.data?.available
      ? recorderFor(workspace, owner, config.data.limits)
      : existingRecorder(workspace, owner);
  const live = useSyncExternalStore(kept?.subscribe ?? noSubscribe, kept?.snapshot ?? idle);
  const waiting = useSyncExternalStore(kept?.subscribe ?? noSubscribe, kept?.sessions ?? none);
  useEffect(() => kept?.run(), [kept]);
  const recorder =
    usable || live.phase === 'recording' || live.phase === 'stopping' || waiting.length
      ? kept
      : undefined;
  const admin = session.scopes.includes('admin');
  // The mark follows the member's own outstanding recordings, however old.
  const mine = useQuery({
    queryKey: [workspace, 'recordings', 'mine'],
    queryFn: ({ signal }) =>
      outstandingRecordings((before) =>
        api.recordings({ outstanding: true, limit: 200, ...(before ? { before } : {}) }, signal),
      ),
    enabled: !!recorder,
    refetchInterval: (query) =>
      open || recordingsMark(query.state.data?.recordings ?? []) === 'busy' ? 5000 : 60_000,
  });
  const list = useInfiniteQuery({
    queryKey: [...listKey(workspace), owner, admin],
    initialPageParam: null as string | null,
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.recordings(
          { all: admin, limit: PAGE, ...(context.pageParam ? { before: context.pageParam } : {}) },
          context.signal,
        ),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
    enabled: allowed && !!recorder && open,
    refetchInterval: open ? 5000 : false,
  });
  if (!recorder) return undefined;
  const recordings =
    allowed && (!list.error || isTransientReadError(list.error))
      ? list.data?.pages.flatMap((page) => page.recordings)
      : undefined;
  const mark =
    live.phase === 'recording' || live.phase === 'stopping'
      ? 'recording'
      : recordingsMark(mine.data?.recordings ?? []);
  const words = mark ? MARK_WORDS[mark] : undefined;
  return {
    mark,
    label: i18n._(RECORD_ACTION),
    markLabel: words && i18n._(words.label),
    markDescription: words && i18n._(words.description),
    open,
    onOpenChange: setOpen,
    panel: (
      <RecorderPanel
        recorder={recorder}
        config={usable ? config.data : undefined}
        workspaceName={session.workspace.name}
        recordings={recordings}
        more={
          recordings && list.hasNextPage && !list.isFetchNextPageError
            ? { loading: list.isFetchingNextPage, load: () => void list.fetchNextPage() }
            : undefined
        }
        listStatus={
          !allowed ? null : list.error ? (
            <LocalizedQueryError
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
              retry={() => void (list.isFetchNextPageError ? list.fetchNextPage() : list.refetch())}
              retrying={list.isFetching}
            />
          ) : list.isPending ? (
            <Loading>
              <Trans>Loading recordings…</Trans>
            </Loading>
          ) : null
        }
        listStale={!!list.error && !list.isFetchNextPageError}
        listIncomplete={list.hasNextPage || !!list.error}
      />
    ),
  };
}
const noSubscribe = () => () => {};
/** One object, so the snapshot stays equal between renders. */
const IDLE = { phase: 'idle' } as const;
const idle = () => IDLE;
const NONE: never[] = [];
const none = () => NONE;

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

function RecorderPanel({
  recorder,
  config,
  workspaceName,
  recordings,
  more,
  listStatus,
  listStale,
  listIncomplete,
}: {
  recorder: Recorder;
  /** Undefined once Recording is turned off: no new start. */
  config: RecordingConfig | undefined;
  workspaceName: string;
  recordings: RecordingView[] | undefined;
  more: { loading: boolean; load: () => void } | undefined;
  listStatus: React.ReactNode;
  listStale: boolean;
  listIncomplete: boolean;
}) {
  const { i18n } = useLingui();
  const client = useQueryClient();
  const live = useSyncExternalStore(recorder.subscribe, recorder.snapshot);
  const waiting = useSyncExternalStore(recorder.subscribe, recorder.sessions);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: listKey(recorder.workspace) }),
      client.invalidateQueries({ queryKey: [recorder.workspace, 'recordings', 'mine'] }),
    ]);
  async function act(run: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      try {
        await refresh();
      } finally {
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    void recorder.refresh();
  }, [recorder]);
  return (
    <>
      <PanelHeader title={i18n._(RECORD_ACTION)} />
      <div className="min-h-0 overflow-y-auto">
        <PanelBody>
          <Stack>
            {error ? <Notice error>{i18n._(recordingActionMessage(error))}</Notice> : null}
            {recorder.notice ? (
              <Notice warning>
                <RecorderNoticeText notice={recorder.notice} />
              </Notice>
            ) : null}
            {live.phase === 'recording' || live.phase === 'stopping' ? (
              <LiveRecording recorder={recorder} workspaceName={workspaceName} />
            ) : !config ? (
              <Muted small>
                <Trans>Recording is turned off in this workspace.</Trans>
              </Muted>
            ) : (
              <StartRecording
                recorder={recorder}
                config={config}
                workspaceName={workspaceName}
                busy={busy || live.phase === 'starting'}
                act={act}
              />
            )}
            {waiting.length ? (
              <Stack gap="small">
                <h3 className="text-sm font-medium">
                  <Trans>Not sent yet</Trans>
                </h3>
                {waiting.map((session) => (
                  <Waiting
                    key={session.id}
                    session={session}
                    recorder={recorder}
                    busy={busy}
                    act={act}
                  />
                ))}
                {recorder.error ? (
                  <Muted small>
                    {recorder.error === 'save_local' ? (
                      <Trans>
                        Couldn’t save the recording status on this device. Check the recordings
                        below before finishing or discarding.
                      </Trans>
                    ) : (
                      <Trans>Retainer is trying to send the saved recording again.</Trans>
                    )}
                  </Muted>
                ) : null}
              </Stack>
            ) : null}
            {listStatus}
            <RecordingList
              recordings={recordings?.filter((r) => !waiting.some((s) => s.id === r.id))}
              more={more}
              stale={listStale}
              partial={listIncomplete || waiting.length > 0}
              busy={busy}
              act={act}
            />
          </Stack>
        </PanelBody>
      </div>
    </>
  );
}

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
  act: (run: () => Promise<unknown>) => Promise<void>;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  const timeOptions = { hour: 'numeric', minute: '2-digit' } as const;
  const file = useRef<HTMLInputElement>(null);
  const now = useMemo(() => Date.now(), []);
  const calendar = useQuery({
    queryKey: [recorder.workspace, 'recordings', 'calendar-now'],
    queryFn: ({ signal }) =>
      api.getCalendar(
        {
          from: new Date(now - 3 * 3600_000).toISOString(),
          to: new Date(now + 3600_000).toISOString(),
        },
        signal,
      ),
    retry: false,
    staleTime: 60_000,
  });
  // The calendar entries on now (§7.1): one is offered first.
  const entries = useMemo(() => {
    const seen = new Map<string, { id: string; title: string; startsAt: string; endsAt: string }>();
    for (const calendar_ of calendar.data?.calendars ?? [])
      for (const entry of calendar_.entries ?? [])
        if (
          !entry.allDay &&
          entry.status !== 'cancelled' &&
          Date.parse(entry.startsAt) <= now + 10 * 60_000 &&
          Date.parse(entry.endsAt) >= now
        )
          seen.set(entry.id, entry);
    return [...seen.values()];
  }, [calendar.data, now]);
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  const entry = chosen === undefined ? (entries[0]?.id ?? null) : chosen;
  const active = useQuery({
    queryKey: [recorder.workspace, 'recordings', 'active', entry],
    queryFn: ({ signal }) => api.activeRecordings({ calendarEntry: entry as string }, signal),
    enabled: !!entry,
    refetchInterval: 15_000,
  });
  const others = active.data?.recordings ?? [];
  const title = entries.find((e) => e.id === entry)?.title;
  return (
    <Stack>
      <Muted small>
        <Trans>
          Records the microphone, for a meeting in the room. The recording goes to{' '}
          <strong>
            <bdi>{workspaceName}</bdi>
          </strong>
          .
        </Trans>
      </Muted>
      <Notice announce={false}>
        {config.transcription
          ? t`The text of this meeting will be visible to your workspace.`
          : t`This recording will be visible to your workspace.`}
      </Notice>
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
              onChange={() => setChosen(e.id)}
              label={<bdi dir="auto">{e.title || t`Untitled meeting`}</bdi>}
              description={
                <bdi dir="auto">
                  {format.time(new Date(e.startsAt), timeOptions)}
                  {/* i18n-lint-ignore: separator within a clock range */}
                  {' – '}
                  {format.time(new Date(e.endsAt), timeOptions)}
                </bdi>
              }
            />
          ))}
          <Radio
            name="recording-entry"
            checked={entry === null}
            onChange={() => setChosen(null)}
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
          <Trans>Start recording</Trans>
        </Button>
        <Button disabled={busy} onClick={() => file.current?.click()}>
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
    </Stack>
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
    <Stack>
      <Row>
        <Badge tone="error">
          <Trans context="recording status">Recording</Trans>
        </Badge>
        {live.phase === 'recording' ? (
          <span role="timer" dir="ltr" className="tabular-nums" aria-label={t`Recording time`}>
            {clock(now - live.startedAt)}
          </span>
        ) : (
          <Muted>
            <Trans>Saving…</Trans>
          </Muted>
        )}
      </Row>
      <Muted small>
        <Trans>
          Going to{' '}
          <strong>
            <bdi>{workspaceName}</bdi>
          </strong>
          . You can close this panel; the recording goes on.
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
      <ActionGroup>
        <Button
          variant="primary"
          disabled={live.phase !== 'recording'}
          onClick={() => recorder.stop()}
        >
          <Trans>Stop recording</Trans>
        </Button>
      </ActionGroup>
    </Stack>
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
  act: (run: () => Promise<unknown>) => Promise<void>;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  return (
    <div className="flex flex-col gap-3 rounded-md border p-2.5">
      <Row>
        <span className="min-w-0 flex-1 truncate text-sm">
          <bdi dir="auto">{session.title ?? format.timestamp(new Date(session.startedAt))}</bdi>
        </span>
        <Muted small>
          <bdi dir="ltr">{clock(session.durationMs)}</bdi>
        </Muted>
      </Row>
      <Muted small>
        {session.discard
          ? t`Discarding: Retainer has not confirmed it yet, and sends nothing more of it.`
          : session.source === 'upload'
            ? t`Part of this file has not been sent.`
            : t`This recording stopped before it was all sent. It is saved on this device.`}
      </Muted>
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
    </div>
  );
}
