import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { RecordingView } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { ArrowRight } from 'lucide-react';
import { api } from '../../api/client.js';
import { isolate, useUiFormat } from '../../locales/format.js';
import { ActionGroup, Badge, Button, Empty, Muted } from '../../ui/index.js';
import { commonMessages } from '../../ui/messages.js';
import { clock, ERROR_WORDS, statusWords } from './parts.js';

export function RecordingList({
  recordings,
  everyone = false,
  more,
  stale,
  partial = !!more,
  busy,
  act,
}: {
  recordings: RecordingView[] | undefined;
  /** An admin's list holds every member's recordings. */
  everyone?: boolean;
  more: { loading: boolean; load: () => void } | undefined;
  stale: boolean;
  /** Some recordings are not in these rows: unread pages, or shown elsewhere on the page. */
  partial?: boolean;
  busy: boolean;
  act: (run: () => Promise<unknown>) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const format = useUiFormat();
  const date = (value: string) =>
    format.timestamp(new Date(value), { dateStyle: 'medium' }, { timeStyle: 'short' });
  const shown = recordings?.filter((r) => r.status !== 'discarded');
  // "Nothing recorded yet" is only said when the whole list is known to be empty.
  if (!shown || (!shown.length && (stale || partial))) return null;
  const count = shown.length;
  const heading = everyone ? t`All recordings` : t`Your recordings`;
  // An untitled recording already shows its date as the title.
  const details = (r: RecordingView) =>
    [
      r.mine ? null : (
        <bdi key="owner" dir="auto">
          {r.owner.name ?? t`Someone`}
        </bdi>
      ),
      r.title ? (
        <bdi key="date" dir="auto">
          {date(r.startedAt)}
        </bdi>
      ) : null,
      r.durationMs ? (
        <bdi key="length" dir="ltr">
          {clock(r.durationMs)}
        </bdi>
      ) : null,
      r.partial ? <Trans key="partial">Part of the audio</Trans> : null,
    ].filter(Boolean);
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-medium">{heading}</h2>
        {count ? (
          <span role="status">
            <Muted small>
              {partial ? (
                <Plural value={count} one="# recording shown" other="# recordings shown" />
              ) : (
                <Plural value={count} one="# recording" other="# recordings" />
              )}
            </Muted>
          </span>
        ) : null}
      </div>
      {count ? (
        <ul aria-label={heading} className="divide-y divide-border rounded-lg border border-border">
          {shown.map((r) => {
            const title = r.title ?? date(r.startedAt);
            return (
              <li
                key={r.id}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  {r.eventId && r.status === 'done' ? (
                    <Link
                      to="/e/$id"
                      params={{ id: r.eventId }}
                      className="self-start wrap-anywhere text-sm font-medium hover:underline focus-visible:underline"
                    >
                      <bdi dir="auto">{title}</bdi>
                    </Link>
                  ) : (
                    <span className="wrap-anywhere text-sm font-medium">
                      <bdi dir="auto">{title}</bdi>
                    </span>
                  )}
                  {details(r).length ? (
                    <Muted small>
                      {details(r).flatMap((part, index) => (index ? [' · ', part] : [part]))}
                    </Muted>
                  ) : null}
                  {r.error ? (
                    <span className="text-xs text-destructive">{i18n._(ERROR_WORDS[r.error])}</span>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-3">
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
                  {r.eventId && r.status === 'done' ? (
                    <Button asChild size="small" variant="ghost">
                      <Link
                        to="/e/$id"
                        params={{ id: r.eventId }}
                        aria-label={t`Open: ${isolate(title)}`}
                      >
                        <Trans>Open</Trans>
                        <ArrowRight size={12} aria-hidden className="rtl:rotate-180" />
                      </Link>
                    </Button>
                  ) : null}
                  {stale ? null : <Actions recording={r} title={title} busy={busy} act={act} />}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty
          title={t`Nothing recorded yet`}
          description={t`Recordings appear here. When one is done, it opens as an event with its text.`}
        />
      )}
      {more ? (
        <div>
          <Button size="small" variant="ghost" disabled={more.loading} onClick={more.load}>
            {more.loading ? t`Loading…` : t`Show more`}
          </Button>
        </div>
      ) : null}
    </section>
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
    <ActionGroup>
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
