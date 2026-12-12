import type { RecordingConfig, RecordingView, Session as WebSession } from '@retainer/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, canMutate } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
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
import { QueryError } from '../state.js';
import {
  clock,
  ERROR_WORDS,
  outstandingRecordings,
  recordingsMark,
  statusWords,
  uploadMediaType,
} from './parts.js';
import type { Session } from './queue.js';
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
  return {
    mark,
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
            <QueryError
              error={list.error}
              title={
                list.isFetchNextPageError
                  ? 'Couldn’t load more recordings'
                  : recordings
                    ? 'Couldn’t refresh recordings'
                    : 'Couldn’t load recordings'
              }
              stale={
                recordings && !list.isFetchNextPageError
                  ? 'Showing the last loaded recording statuses.'
                  : undefined
              }
              retry={() => void (list.isFetchNextPageError ? list.fetchNextPage() : list.refetch())}
              retrying={list.isFetching}
            />
          ) : list.isPending ? (
            <Loading>Loading recordings…</Loading>
          ) : null
        }
        listStale={!!list.error && !list.isFetchNextPageError}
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

function RecorderPanel({
  recorder,
  config,
  workspaceName,
  recordings,
  more,
  listStatus,
  listStale,
}: {
  recorder: Recorder;
  /** Undefined once Recording is turned off: no new start. */
  config: RecordingConfig | undefined;
  workspaceName: string;
  recordings: RecordingView[] | undefined;
  more: { loading: boolean; load: () => void } | undefined;
  listStatus: React.ReactNode;
  listStale: boolean;
}) {
  const client = useQueryClient();
  const live = useSyncExternalStore(recorder.subscribe, recorder.snapshot);
  const waiting = useSyncExternalStore(recorder.subscribe, recorder.sessions);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: listKey(recorder.workspace) }),
      client.invalidateQueries({ queryKey: [recorder.workspace, 'recordings', 'mine'] }),
    ]);
  async function act(run: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await run();
    } catch (e) {
      setError(friendly(e as Error));
    } finally {
      setBusy(false);
      await refresh();
    }
  }
  useEffect(() => {
    void recorder.refresh();
  }, [recorder]);
  return (
    <>
      <PanelHeader title="Record" />
      <PanelBody>
        <Stack>
          {error ? <Notice error>{error}</Notice> : null}
          {recorder.notice ? <Notice warning>{recorder.notice}</Notice> : null}
          {live.phase === 'recording' || live.phase === 'stopping' ? (
            <LiveRecording recorder={recorder} workspaceName={workspaceName} />
          ) : !config ? (
            <Muted small>Recording is turned off in this workspace.</Muted>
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
              <h3 className="text-sm font-medium">Not sent yet</h3>
              {waiting.map((session) => (
                <Waiting
                  key={session.id}
                  session={session}
                  recorder={recorder}
                  busy={busy}
                  act={act}
                />
              ))}
              {recorder.error ? <Muted small>Trying again: {recorder.error}</Muted> : null}
            </Stack>
          ) : null}
          {listStatus}
          <RecordingList
            recordings={recordings?.filter((r) => !waiting.some((s) => s.id === r.id))}
            more={more}
            stale={listStale}
            busy={busy}
            act={act}
          />
        </Stack>
      </PanelBody>
    </>
  );
}

function friendly(error: Error) {
  if (error.name === 'NotAllowedError')
    return 'The browser was not allowed to use the microphone. Allow it in the address bar, then try again.';
  if (error.name === 'NotFoundError') return 'No microphone was found.';
  return error.message;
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
        Records the microphone, for a meeting in the room. The recording goes to{' '}
        <strong>{workspaceName}</strong>.
      </Muted>
      <Notice announce={false}>
        {config.transcription
          ? 'The text of this meeting will be visible to your workspace.'
          : 'This recording will be visible to your workspace.'}
      </Notice>
      {entries.length ? (
        <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
          <legend className="mb-1.5 text-sm font-medium">Which meeting is this?</legend>
          {entries.map((e) => (
            <Radio
              key={e.id}
              name="recording-entry"
              checked={entry === e.id}
              onChange={() => setChosen(e.id)}
              label={e.title || 'Untitled meeting'}
              description={`${new Date(e.startsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} – ${new Date(e.endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
            />
          ))}
          <Radio
            name="recording-entry"
            checked={entry === null}
            onChange={() => setChosen(null)}
            label="Not on the calendar"
          />
        </fieldset>
      ) : null}
      {others.length ? (
        <Notice warning>
          {others
            .map(
              (o) =>
                `${o.mine ? 'You are' : `${o.owner.name ?? 'Someone'} is`} already recording this meeting`,
            )
            .join('. ')}
          . A second recording becomes a second event.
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
          Start recording
        </Button>
        <Button disabled={busy} onClick={() => file.current?.click()}>
          Upload audio
        </Button>
        <input
          ref={file}
          type="file"
          accept={config.uploadMediaTypes.join(',')}
          aria-label="Audio file to upload"
          hidden
          onChange={(e) => {
            const chosenFile = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (!chosenFile) return;
            const type = uploadMediaType(chosenFile, config.uploadMediaTypes);
            void act(async () => {
              if (!type) throw new Error('That file is not an audio format Retainer takes.');
              if (chosenFile.size > config.limits.bytes)
                throw new Error('That file is too large to upload.');
              await recorder.upload(chosenFile, type, entry ? { calendarEntry: entry } : {});
            });
          }}
        />
      </ActionGroup>
    </Stack>
  );
}

function LiveRecording({ recorder, workspaceName }: { recorder: Recorder; workspaceName: string }) {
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
        <Badge tone="error">Recording</Badge>
        {live.phase === 'recording' ? (
          <span role="timer" className="tabular-nums" aria-label="Recording time">
            {clock(now - live.startedAt)}
          </span>
        ) : (
          <Muted>Saving…</Muted>
        )}
      </Row>
      <Muted small>
        Going to <strong>{workspaceName}</strong>. You can close this panel; the recording goes on.
      </Muted>
      {live.phase === 'recording' && live.alsoRecording.length ? (
        <Notice warning>
          {live.alsoRecording.map((o) => o.owner.name ?? 'Someone').join(', ')} is also recording
          this meeting.
        </Notice>
      ) : null}
      <ActionGroup>
        <Button
          variant="primary"
          disabled={live.phase !== 'recording'}
          onClick={() => recorder.stop()}
        >
          Stop recording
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
  return (
    <div className="flex flex-col gap-3 rounded-md border p-2.5">
      <Row>
        <span className="min-w-0 flex-1 truncate text-sm">
          {session.title ?? new Date(session.startedAt).toLocaleString()}
        </span>
        <Muted small>{clock(session.durationMs)}</Muted>
      </Row>
      <Muted small>
        {session.discard
          ? 'Discarding: Retainer has not confirmed it yet, and sends nothing more of it.'
          : session.source === 'upload'
            ? 'Part of this file has not been sent.'
            : 'This recording stopped before it was all sent. It is saved on this device.'}
      </Muted>
      <ActionGroup>
        {session.discard ? null : (
          <Button
            size="small"
            disabled={busy}
            onClick={() => void act(() => recorder.finishWaiting(session.id))}
          >
            Finish
          </Button>
        )}
        <Button
          size="small"
          variant="ghost"
          disabled={busy}
          onClick={() => void act(() => recorder.discardWaiting(session.id))}
        >
          {session.discard ? 'Retry discard' : 'Discard'}
        </Button>
      </ActionGroup>
    </div>
  );
}

function RecordingList({
  recordings,
  more,
  stale,
  busy,
  act,
}: {
  recordings: RecordingView[] | undefined;
  more: { loading: boolean; load: () => void } | undefined;
  stale: boolean;
  busy: boolean;
  act: (run: () => Promise<unknown>) => Promise<void>;
}) {
  if (!recordings || (stale && !recordings.length)) return null;
  const shown = recordings.filter((r) => r.status !== 'discarded');
  return (
    <Stack gap="small">
      <h3 className="text-sm font-medium">Recordings</h3>
      {!shown.length ? <Muted small>Nothing recorded yet.</Muted> : null}
      <ul aria-label="Recordings" className="flex flex-col gap-1.5">
        {shown.map((r) => (
          <li key={r.id} className="flex flex-col gap-3 rounded-md border p-2.5">
            <Row>
              {r.eventId && r.status === 'done' ? (
                <Link
                  to="/e/$id"
                  params={{ id: r.eventId }}
                  className="min-w-0 flex-1 truncate text-sm hover:underline"
                >
                  {r.title ?? new Date(r.startedAt).toLocaleString()}
                </Link>
              ) : (
                <span className="min-w-0 flex-1 truncate text-sm">
                  {r.title ?? new Date(r.startedAt).toLocaleString()}
                </span>
              )}
              <Badge
                tone={
                  r.status === 'failed'
                    ? 'error'
                    : r.status === 'done' && r.transcript !== 'pending'
                      ? 'success'
                      : 'pending'
                }
              >
                {statusWords(r)}
              </Badge>
            </Row>
            <Muted small>
              {r.mine ? '' : `${r.owner.name ?? 'Someone'} · `}
              {new Date(r.startedAt).toLocaleString()}
              {r.durationMs ? ` · ${clock(r.durationMs)}` : ''}
              {r.partial ? ' · Part of the audio' : ''}
            </Muted>
            {r.error ? <Muted small>{ERROR_WORDS[r.error]}</Muted> : null}
            {stale ? null : <Actions recording={r} busy={busy} act={act} />}
          </li>
        ))}
      </ul>
      {more ? (
        <Row>
          <Button size="small" variant="ghost" disabled={more.loading} onClick={more.load}>
            {more.loading ? 'Loading…' : 'Show more'}
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}

function Actions({
  recording: r,
  busy,
  act,
}: {
  recording: RecordingView;
  busy: boolean;
  act: (run: () => Promise<unknown>) => Promise<void>;
}) {
  const { finishNow, retry, addWithoutText, discard } = r.actions;
  if (!finishNow && !retry && !addWithoutText && !discard) return null;
  return (
    <ActionGroup>
      {finishNow ? (
        <Button
          size="small"
          disabled={busy}
          onClick={() => void act(() => api.finishRecording(r.id))}
        >
          Finish now
        </Button>
      ) : null}
      {retry ? (
        <Button
          size="small"
          disabled={busy}
          onClick={() => void act(() => api.retryRecording(r.id))}
        >
          Retry
        </Button>
      ) : null}
      {addWithoutText ? (
        <Button
          size="small"
          disabled={busy}
          onClick={() => void act(() => api.logRecordingWithoutText(r.id))}
        >
          Add without text
        </Button>
      ) : null}
      {discard ? (
        <Button
          size="small"
          variant="ghost"
          disabled={busy}
          onClick={() => void act(() => api.discardRecording(r.id))}
        >
          Discard
        </Button>
      ) : null}
    </ActionGroup>
  );
}
