import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { RecordingView } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { api } from '../../api/client.js';
import { isolate, useUiFormat } from '../../locales/format.js';
import { ActionGroup, Badge, Button, Muted, Row, Stack } from '../../ui/index.js';
import { commonMessages } from '../../ui/messages.js';
import { clock, ERROR_WORDS, statusWords } from './parts.js';

export function RecordingList({
  recordings,
  more,
  stale,
  partial = !!more,
  showCount = true,
  busy,
  act,
}: {
  recordings: RecordingView[] | undefined;
  more: { loading: boolean; load: () => void } | undefined;
  stale: boolean;
  partial?: boolean;
  showCount?: boolean;
  busy: boolean;
  act: (run: () => Promise<unknown>) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const format = useUiFormat();
  const date = (value: string) => format.timestamp(new Date(value));
  if (!recordings || (stale && !recordings.length)) return null;
  const shown = recordings.filter((r) => r.status !== 'discarded');
  const count = shown.length;
  return (
    <Stack gap="small">
      <Row>
        <h3 className="text-sm font-medium">
          <Trans>Recordings</Trans>
        </h3>
        {showCount ? (
          <span role="status">
            <Muted small>
              {partial ? (
                <Plural
                  value={count}
                  _0="No recordings shown"
                  one="# recording shown"
                  other="# recordings shown"
                />
              ) : (
                <Plural value={count} _0="No recordings" one="# recording" other="# recordings" />
              )}
            </Muted>
          </span>
        ) : null}
      </Row>
      {!shown.length && !showCount ? (
        <Muted small>
          <Trans>Nothing recorded yet.</Trans>
        </Muted>
      ) : null}
      <ul aria-label={t`Recordings`} className="flex flex-col gap-1.5">
        {shown.map((r) => (
          <li key={r.id} className="flex flex-col gap-3 rounded-md border p-2.5">
            <Row>
              {r.eventId && r.status === 'done' ? (
                <Link
                  to="/e/$id"
                  params={{ id: r.eventId }}
                  className="min-w-0 flex-1 wrap-anywhere text-sm underline underline-offset-2"
                >
                  <bdi dir="auto">{r.title ?? date(r.startedAt)}</bdi>
                </Link>
              ) : (
                <span className="min-w-0 flex-1 wrap-anywhere text-sm">
                  <bdi dir="auto">{r.title ?? date(r.startedAt)}</bdi>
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
                {i18n._(statusWords(r))}
              </Badge>
            </Row>
            <Muted small>
              {r.mine ? null : (
                <>
                  <bdi dir="auto">{r.owner.name ?? t`Someone`}</bdi>
                  {/* i18n-lint-ignore: separator between metadata values */}
                  {' · '}
                </>
              )}
              <bdi dir="auto">{date(r.startedAt)}</bdi>
              {r.durationMs ? (
                <>
                  {' '}
                  {/* i18n-lint-ignore: separator between metadata values */}·{' '}
                  <bdi dir="ltr">{clock(r.durationMs)}</bdi>
                </>
              ) : null}
              {r.partial ? (
                <>
                  {' '}
                  {/* i18n-lint-ignore: separator between metadata values */}·{' '}
                  <Trans>Part of the audio</Trans>
                </>
              ) : null}
            </Muted>
            {r.error ? <Muted small>{i18n._(ERROR_WORDS[r.error])}</Muted> : null}
            {stale ? null : (
              <Actions recording={r} title={r.title ?? date(r.startedAt)} busy={busy} act={act} />
            )}
          </li>
        ))}
      </ul>
      {more ? (
        <Row>
          <Button size="small" variant="ghost" disabled={more.loading} onClick={more.load}>
            {more.loading ? t`Loading…` : t`Show more`}
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}

function Actions({
  recording: r,
  title,
  busy,
  act,
}: {
  recording: RecordingView;
  title: string;
  busy: boolean;
  act: (run: () => Promise<unknown>) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const name = isolate(title);
  const { finishNow, retry, addWithoutText, discard } = r.actions;
  if (!finishNow && !retry && !addWithoutText && !discard) return null;
  return (
    <ActionGroup stack>
      {finishNow ? (
        <Button
          size="small"
          disabled={busy}
          aria-label={t`Finish now: ${name}`}
          onClick={() => void act(() => api.finishRecording(r.id))}
        >
          <Trans>Finish now</Trans>
        </Button>
      ) : null}
      {retry ? (
        <Button
          size="small"
          disabled={busy}
          aria-label={t`Retry: ${name}`}
          onClick={() => void act(() => api.retryRecording(r.id))}
        >
          {i18n._(commonMessages.retry)}
        </Button>
      ) : null}
      {addWithoutText ? (
        <Button
          size="small"
          disabled={busy}
          aria-label={t`Add without text: ${name}`}
          onClick={() => void act(() => api.logRecordingWithoutText(r.id))}
        >
          <Trans>Add without text</Trans>
        </Button>
      ) : null}
      {discard ? (
        <Button
          size="small"
          variant="ghost"
          disabled={busy}
          aria-label={t`Discard: ${name}`}
          onClick={() => void act(() => api.discardRecording(r.id))}
        >
          <Trans>Discard</Trans>
        </Button>
      ) : null}
    </ActionGroup>
  );
}
