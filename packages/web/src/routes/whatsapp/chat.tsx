import { Trans, useLingui } from '@lingui/react/macro';
import type { WhatsAppChat } from '@retainer/shared';
import { useEffect, useRef } from 'react';
import { useWorkspace } from '../../api/client.js';
import { actorName } from '../../provenance/actor.js';
import {
  Badge,
  ChatFoot,
  ChatHead,
  ChatMessage,
  ContactAvatar,
  Inset,
  Loading,
  ReachEnd,
  RecordLink,
} from '../../ui/index.js';
import { MessageScroller, MessageScrollerItem } from '../../ui/message.js';
import { usePhoneLayout } from '../../ui/phone-layout.js';
import { failedToLoad, objectLabel, QueryError, ReadMore } from '../state.js';
import { RefreshFailed } from './list.js';
import { useChat, type WhatsAppSearch } from './state.js';
import {
  attachmentLabel,
  chatTitle,
  contactName,
  messageDay,
  messageTime,
  messageTrouble,
  unsavedLabel,
} from './words.js';

function Head({ chat, search }: { chat: WhatsAppChat | undefined; search: WhatsAppSearch }) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace();
  const phone = usePhoneLayout();
  const title = useRef<HTMLHeadingElement>(null);
  // On a phone the chat replaces the list, and with it the row that was tapped.
  useEffect(() => {
    if (phone) title.current?.focus();
  }, [phone]);
  const name = chat && contactName(chat, i18n);
  return (
    <ChatHead
      ref={title}
      back={{ to: '/whatsapp', search: { ...search, record: undefined } }}
      avatar={
        <ContactAvatar
          name={name?.replace(/^~/, '') ?? null}
          object={chat?.records[0]?.object}
          several={(chat?.records.length ?? 0) > 1}
        />
      }
      title={
        !chat ? (
          t`Chat`
        ) : chat.records.length ? (
          chat.records.map(({ id, object, label }) => (
            <span key={id} className="inline-flex min-w-0 items-center gap-2">
              <RecordLink id={id} inSheet>
                <bdi>{label || t`Untitled record`}</bdi>
              </RecordLink>
              <Badge>{objectLabel(schema, object)}</Badge>
            </span>
          ))
        ) : (
          <>
            <bdi className="min-w-0 truncate">{chatTitle(chat, i18n)}</bdi>
            <Badge>{t`Not in Retainer`}</Badge>
          </>
        )
      }
      detail={
        chat ? (
          <>
            {name ? (
              chat.contact.phone ? (
                <bdi dir="ltr">{chat.contact.phone}</bdi>
              ) : (
                t`Hidden number`
              )
            ) : null}{' '}
            <Trans>
              writes to <bdi dir="ltr">{chat.number}</bdi>
            </Trans>
          </>
        ) : undefined
      }
    />
  );
}

/** Mount one for each chat. `listed` names it until its messages arrive. */
export function ChatView({
  id,
  listed,
  search,
}: {
  id: string;
  listed: WhatsAppChat | undefined;
  search: WhatsAppSearch;
}) {
  const { t, i18n } = useLingui();
  const query = useChat(id);
  const chat = query.data?.pages[0]?.chat ?? listed;
  // The server's parts run from the newest message back; a chat reads down to it.
  const messages = query.data?.pages.flatMap((page) => page.messages).reverse() ?? [];
  return (
    <>
      <Head chat={chat} search={search} />
      {failedToLoad(query) ? (
        <Inset>
          <QueryError
            error={query.error}
            title={t`Couldn’t load this chat`}
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        </Inset>
      ) : !query.data ? (
        <Inset>
          <Loading>
            <Trans>Loading messages…</Trans>
          </Loading>
        </Inset>
      ) : (
        <div className="min-h-0 flex-1">
          <MessageScroller
            label={t`Messages`}
            opensAt="end"
            contentClassName="gap-2.5 px-3 py-4 md:px-5 [&>:first-child]:mt-auto"
            before={
              query.isFetchNextPageError ? (
                <Inset>
                  <ReadMore
                    compact
                    query={query}
                    label={t`Show older messages`}
                    failure={t`Couldn’t load older messages`}
                  />
                </Inset>
              ) : query.hasNextPage ? (
                <ReachEnd busy={query.isFetching} onReach={() => void query.fetchNextPage()} />
              ) : null
            }
          >
            {messages.map((message, i) => {
              const day = messageDay(message.sentAt, i18n);
              const previous = messages[i - 1];
              const type = message.attachment?.type ?? null;
              return (
                <MessageScrollerItem key={message.id} messageId={message.id}>
                  <ChatMessage
                    day={previous && messageDay(previous.sentAt, i18n) === day ? undefined : day}
                    out={message.direction === 'out'}
                    text={message.text}
                    attachment={
                      message.attachment
                        ? {
                            image: !!type?.startsWith('image/'),
                            label: attachmentLabel(type, i18n),
                          }
                        : undefined
                    }
                    buttons={message.buttons}
                    author={message.author ? actorName(message.author, i18n) : undefined}
                    time={
                      <time dateTime={message.sentAt}>{messageTime(message.sentAt, i18n)}</time>
                    }
                    trouble={messageTrouble(message, i18n)}
                  />
                </MessageScrollerItem>
              );
            })}
          </MessageScroller>
        </div>
      )}
      <RefreshFailed query={query} />
      <ChatFoot>
        {chat?.unsavedMessages ? <p>{unsavedLabel(chat.unsavedMessages, i18n)}</p> : null}
        <p>
          <Trans>This page is read-only</Trans>
        </p>
      </ChatFoot>
    </>
  );
}
