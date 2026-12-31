import { Trans, useLingui } from '@lingui/react/macro';
import {
  AGENT_CHANNELS,
  type AgentChannel,
  type AgentConversation,
  type AgentConversationDetail,
  type AgentConversationMessage,
} from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { api } from '../../api/client.js';
import { useTimeZone } from '../../api/time-zone.js';
import { ChatMessage } from '../../ui/chats.js';
import { Badge, Empty, Loading } from '../../ui/index.js';
import { channelIcons, channelNames } from '../automations/channel.js';
import { Segments } from '../automations/segments.js';
import { linkClass } from '../jobs/decision.js';
import { byDay, timeText, weekdayText } from '../jobs/plain.js';
import { ReadMore } from '../state.js';
import { BackToList, PagesError } from './parts.js';
import { LIST_POLL_MS, useAgentPages } from './state.js';
import { deliveryState } from './words.js';

/** Every email, message and call of an agent, the latest first. */
export function AgentConversations({
  agentId,
  channel,
  onChannel,
}: {
  agentId: string;
  channel: AgentChannel | undefined;
  onChannel: (channel: AgentChannel | undefined) => void;
}) {
  const { t, i18n } = useLingui();
  const { data: timeZone } = useTimeZone();
  const { query, loaded, items } = useAgentPages<AgentConversation>({
    key: ['one', agentId, 'conversations', channel ?? 'all'],
    read: (page) => api.agentConversations(agentId, { ...(channel && { channel }), ...page }),
    poll: LIST_POLL_MS,
  });
  return (
    <section aria-label={t`Conversations`} className="flex min-w-0 flex-col gap-4 text-sm">
      <div className="flex">
        <Segments<AgentChannel | 'all'>
          label={t`Channel to show`}
          value={channel ?? 'all'}
          onChange={(next) => onChannel(next === 'all' ? undefined : next)}
          items={[
            { value: 'all', label: t({ message: 'All', context: 'Conversation channels' }) },
            ...AGENT_CHANNELS.map((value) => ({ value, label: i18n._(channelNames[value]) })),
          ]}
        />
      </div>
      <PagesError
        query={query}
        loaded={loaded}
        title={loaded ? t`Couldn’t refresh the conversations` : t`Couldn’t load the conversations`}
      />
      {query.isPending ? (
        <Loading>
          <Trans>Loading conversations…</Trans>
        </Loading>
      ) : null}
      {loaded && !items.length ? <Empty title={t`No conversations yet`} /> : null}
      {byDay(items, new Date(), timeZone, i18n).map(({ day, items }) => (
        <section key={day} aria-label={day} className="flex flex-col gap-2">
          <h2 className="text-xs font-medium text-muted-foreground">{day}</h2>
          <ConversationRows agentId={agentId} items={items} timeZone={timeZone} />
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

/** The person's name, else their address as it is written. */
function Person({
  of: { person, channel },
}: {
  of: Pick<AgentConversation, 'person' | 'channel'>;
}) {
  const { t } = useLingui();
  if (person.name) return <bdi>{person.name}</bdi>;
  if (person.address) return <bdi dir="ltr">{person.address}</bdi>;
  return channel === 'email' ? t`Unknown address` : t`Hidden number`;
}

export function ConversationRows({
  agentId,
  items,
  timeZone,
  full = false,
}: {
  agentId: string;
  items: readonly AgentConversation[];
  timeZone: string | undefined;
  /** Rows of several days in one list say the day too. */
  full?: boolean;
}) {
  const { t, i18n } = useLingui();
  const now = new Date();
  return (
    <ul className="divide-y divide-border rounded-xl border border-border">
      {items.map((item) => {
        const Icon = channelIcons[item.channel];
        const state = item.state && deliveryState(item.state, i18n);
        return (
          <li
            key={item.key}
            className="relative grid grid-cols-[1rem_minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-4 py-3 hover:bg-hover/50"
          >
            <Icon
              size={16}
              role="img"
              aria-label={i18n._(channelNames[item.channel])}
              className="mt-0.5 text-muted-foreground"
            />
            <div className="min-w-0">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Link
                  to="/agents/$id"
                  params={{ id: agentId }}
                  search={{ tab: 'conversations', conversation: item.key }}
                  className="font-medium wrap-anywhere after:absolute after:inset-0 focus-visible:underline"
                >
                  <Person of={item} />
                </Link>
                {item.record && item.record.label !== item.person.name ? (
                  <bdi className="text-muted-foreground">{item.record.label}</bdi>
                ) : null}
                {state && state.tone !== 'quiet' ? (
                  <Badge tone={state.tone}>{state.label}</Badge>
                ) : null}
              </p>
              <p
                dir="auto"
                className="w-fit max-w-full line-clamp-2 text-muted-foreground wrap-anywhere"
              >
                {item.excerpt || (item.channel === 'phone' ? t`No transcript` : t`Attachment`)}
              </p>
            </div>
            <time dateTime={item.at} className="text-end text-muted-foreground tabular-nums">
              {full ? `${weekdayText(item.at, now, timeZone, i18n)}, ` : ''}
              {timeText(item.at, timeZone)}
            </time>
          </li>
        );
      })}
    </ul>
  );
}

/** One conversation as it was said, with a way to the work it was part of. */
export function OpenConversation({
  agentId,
  conversation,
  onBack,
}: {
  agentId: string;
  conversation: string;
  onBack: () => void;
}) {
  const { t, i18n } = useLingui();
  const { data: timeZone } = useTimeZone();
  const { query, pages } = useAgentPages<AgentConversationMessage, AgentConversationDetail>({
    key: ['one', agentId, 'conversation', conversation],
    read: (page) => api.agentConversation(agentId, conversation, page),
    poll: LIST_POLL_MS,
  });
  const head = pages?.[0];
  // Each page is in the order it was said, and a later page has what came before.
  const messages = pages?.toReversed().flatMap(({ items }) => items) ?? [];
  const now = new Date();
  const event = head?.eventId;
  let day: string | undefined;
  return (
    <section aria-label={t`Conversation`} className="flex min-w-0 flex-col gap-4 text-sm">
      <BackToList onClick={onBack}>
        <Trans>Conversations</Trans>
      </BackToList>
      <PagesError query={query} loaded={!!head} title={t`Couldn’t load the conversation`} />
      {query.isPending ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : null}
      {head ? (
        <>
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold">
              <Person of={head} />
            </h2>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
              <span>
                {i18n._(channelNames[head.channel])}
                {head.channel === 'phone' && head.state
                  ? ` · ${deliveryState(head.state, i18n).label}`
                  : ''}
              </span>
              {head.record ? (
                <Link to="/r/$id" params={{ id: head.record.id }} className={linkClass}>
                  <bdi>{head.record.label}</bdi>
                </Link>
              ) : null}
              <Link
                to="/agents/$id"
                params={{ id: agentId }}
                search={{ assignment: head.assignment.id }}
                className={linkClass}
              >
                <Trans>Open the assignment</Trans>
              </Link>
              {event ? (
                <Link to="/e/$id" params={{ id: event }} className={linkClass}>
                  <Trans>Open in the timeline</Trans>
                </Link>
              ) : null}
            </div>
          </div>
          <ReadMore
            query={query}
            label={t`Earlier messages`}
            failure={t`Couldn’t load earlier messages`}
          />
          <div className="flex max-w-3xl flex-col gap-2.5">
            {messages.map((message) => {
              const today = weekdayText(message.at, now, timeZone, i18n);
              const first = today !== day;
              day = today;
              const state = message.state && deliveryState(message.state, i18n);
              return (
                <ChatMessage
                  key={message.id}
                  day={first ? today : undefined}
                  out={message.direction === 'out'}
                  text={[message.title, message.text].filter(Boolean).join('\n\n') || null}
                  buttons={[]}
                  time={
                    <>
                      <time dateTime={message.at} className="tabular-nums">
                        {timeText(message.at, timeZone)}
                      </time>
                      {state && head.channel !== 'phone' ? (
                        <Badge tone={state.tone}>{state.label}</Badge>
                      ) : null}
                    </>
                  }
                />
              );
            })}
          </div>
          {messages.length ? null : (
            <Empty title={head.channel === 'phone' ? t`No transcript` : t`No messages`} />
          )}
        </>
      ) : null}
    </section>
  );
}
