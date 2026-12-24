import { Trans, useLingui } from '@lingui/react/macro';
import type { AutomationChannel, AutomationContact, AutomationOverview } from '@retainer/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Badge, Loading } from '../../ui/index.js';
import { useSimple } from '../developer.js';
import { linkClass } from '../jobs/decision.js';
import { useJobWords } from '../jobs/model.js';
import { weekdayText } from '../jobs/plain.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { LoadedTrace } from '../voice-agents/conversation-trace.js';
import { channelIcons, channelNames, contactText } from './channel.js';
import { Segments } from './segments.js';

/** Every email, message and call, whoever began it, newest first. */
export function AutomationConversations({
  overview,
  channel,
  onChannel,
}: {
  overview: AutomationOverview;
  channel: AutomationChannel | undefined;
  onChannel: (channel: AutomationChannel | undefined) => void;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { timeZone } = useJobWords(session.jobsAvailable);
  const query = useInfiniteQuery({
    ...byCursor,
    queryKey: [
      session.workspace.id,
      'automations',
      'one',
      overview.id,
      'conversations',
      channel ?? 'all',
    ],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.automationConversations(overview.id, {
          channel,
          cursor: context.pageParam,
          signal: context.signal,
        }),
      ),
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const items = data?.pages.flatMap((page) => page.items) ?? [];
  const counts = data?.pages[0]?.counts ?? overview.conversations;
  const kinds = (['email', 'whatsapp', 'phone'] as const).filter(
    (kind) => counts[kind] > 0 || overview.channels.some((own) => own.kind === kind),
  );
  const now = new Date();
  const days: { day: string; items: AutomationContact[] }[] = [];
  for (const item of items) {
    const day = weekdayText(item.at, now, timeZone, i18n);
    const last = days.at(-1);
    if (last?.day === day) last.items.push(item);
    else days.push({ day, items: [item] });
  }
  return (
    <section aria-label={t`Conversations`} className="flex min-w-0 flex-col gap-4 text-sm">
      <p className="text-muted-foreground">
        <Trans>Everything said in every channel, including people who got in touch first.</Trans>
      </p>
      {kinds.length > 1 ? (
        <div className="flex">
          <Segments
            label={t`Channel to show`}
            value={channel ?? 'all'}
            onChange={(next) => onChannel(next === 'all' ? undefined : next)}
            items={[
              {
                value: 'all' as const,
                label: t({ message: 'All', context: 'Conversation channels' }),
                count: counts.email + counts.whatsapp + counts.phone,
              },
              ...kinds.map((kind) => ({
                value: kind,
                label: i18n._(channelNames[kind]),
                count: counts[kind],
              })),
            ]}
          />
        </div>
      ) : null}
      {query.error && !query.isFetchNextPageError ? (
        <QueryError
          error={query.error}
          title={data ? t`Couldn’t refresh the conversations` : t`Couldn’t load the conversations`}
          stale={data ? t`Showing what was last loaded.` : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.isPending ? (
        <Loading>
          <Trans>Loading conversations…</Trans>
        </Loading>
      ) : null}
      {query.isSuccess && !items.length ? (
        <p className="text-muted-foreground">
          <Trans>No conversations yet.</Trans>
        </p>
      ) : null}
      {days.map(({ day, items }) => (
        <section key={day} aria-label={day} className="flex flex-col gap-2">
          <h2 className="text-xs font-medium text-muted-foreground">{day}</h2>
          <ul className="divide-y divide-border rounded-xl border border-border">
            {items.map((item) => (
              <ContactRow key={`${item.source}:${item.id}`} item={item} timeZone={timeZone} />
            ))}
          </ul>
        </section>
      ))}
      <ReadMore
        query={query}
        label={t`Earlier conversations`}
        failure={t`Couldn’t load earlier conversations`}
      />
    </section>
  );
}

function ContactRow({ item, timeZone }: { item: AutomationContact; timeZone: string | undefined }) {
  const { t, i18n } = useLingui();
  const simple = useSimple();
  const [open, setOpen] = useState(false);
  const trace = useId();
  const Icon = channelIcons[item.channel];
  const name = item.person?.label;
  const time = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(item.at));
  const label =
    item.channel === 'email'
      ? t`Open email`
      : item.channel === 'phone'
        ? t`Open call`
        : t`Open chat`;
  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <div className="grid grid-cols-[1rem_minmax(0,1fr)_auto] gap-x-3 gap-y-1">
        <Icon size={16} aria-hidden className="mt-0.5 text-muted-foreground" />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {item.person && name ? (
              <Link
                to="/r/$id"
                params={{ id: item.person.id }}
                className="font-medium hover:underline focus-visible:underline"
              >
                <bdi>{name}</bdi>
              </Link>
            ) : (
              <span className="font-medium">
                {item.handle ? (
                  <bdi dir="ltr">{item.handle}</bdi>
                ) : item.channel === 'email' ? (
                  t`Unknown address`
                ) : (
                  t`Unknown number`
                )}
              </span>
            )}
            <span className="text-muted-foreground">
              {contactText(item, name?.trim().split(/\s+/)[0], i18n)}
            </span>
            {item.questionId ? (
              <Badge tone="pending">
                <Trans>Needs you</Trans>
              </Badge>
            ) : null}
            {item.newPerson ? (
              <Badge>{item.channel === 'phone' ? t`New caller` : t`New person`}</Badge>
            ) : null}
            {item.trouble ? (
              <Badge tone={item.trouble === 'unanswered' ? 'error' : 'pending'}>
                {item.trouble === 'unanswered'
                  ? t`A message was not answered`
                  : t`Something to check`}
              </Badge>
            ) : null}
          </p>
          {item.summary ? (
            <p dir="auto" className="whitespace-pre-line wrap-anywhere">
              {item.summary}
            </p>
          ) : null}
        </div>
        <div className="flex flex-col items-end gap-1 text-end">
          <time dateTime={item.at} className="text-muted-foreground tabular-nums">
            {time}
          </time>
        </div>
        <span className="col-start-2 flex flex-wrap items-center gap-x-4">
          {item.eventId ? (
            <Link className={linkClass} to="/e/$id" params={{ id: item.eventId }}>
              {label}
            </Link>
          ) : null}
          {item.questionId ? (
            <Link className={linkClass} to="/review/questions/$id" params={{ id: item.questionId }}>
              <Trans>Answer</Trans>
            </Link>
          ) : item.jobId ? (
            <Link className={linkClass} to="/jobs/$jobId" params={{ jobId: item.jobId }}>
              <Trans>See the whole story</Trans>
            </Link>
          ) : null}
          {item.source === 'conversation' && (!simple || item.trouble || open) ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={trace}
              className={linkClass}
              onClick={() => setOpen(!open)}
            >
              <Trans>What it did</Trans>
            </button>
          ) : null}
        </span>
      </div>
      {open ? (
        <div id={trace} className="border-t border-border pt-3">
          <LoadedTrace id={item.id} />
        </div>
      ) : null}
    </li>
  );
}
