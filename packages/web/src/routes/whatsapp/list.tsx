import { Trans, useLingui } from '@lingui/react/macro';
import type { WhatsAppChat } from '@retainer/shared';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import { actorName } from '../../provenance/actor.js';
import {
  Badge,
  Button,
  ChatBlank,
  ChatFilters,
  ChatGhosts,
  ChatNote,
  ChatRow,
  ChatRows,
  ChatSearch,
  ChatTools,
  ContactAvatar,
  Inset,
  NewChats,
  ReachEnd,
  SelectMenu,
} from '../../ui/index.js';
import { failedToLoad, QueryError, ReadMore, useDebounced } from '../state.js';
import { type useChats, useSteadyChats, type WhatsAppSearch } from './state.js';
import {
  chatObjects,
  chatTitle,
  contactName,
  messageSummary,
  messageTrouble,
  rowTime,
} from './words.js';

const EVERYONE = '';
/** Not an object's name: those start with a letter. */
const UNMATCHED = '-';

type Chats = ReturnType<typeof useChats>;

/** The search box and filters. The address holds them, so a chat's link keeps the list as it was. */
export function ChatFinder({ search, numbers }: { search: WhatsAppSearch; numbers: string[] }) {
  const { t } = useLingui();
  const { schema } = useWorkspace();
  const navigate = useNavigate();
  const [typed, setTyped] = useState(search.q ?? '');
  const settled = useDebounced(typed.trim(), 250);
  // The address changed elsewhere, such as by "Clear search".
  const [asked, setAsked] = useState(search.q);
  if (asked !== search.q) {
    setAsked(search.q);
    if ((search.q ?? '') !== typed.trim()) setTyped(search.q ?? '');
  }
  const narrow = (change: Partial<WhatsAppSearch>) =>
    void navigate({
      to: '.',
      search: (prev: WhatsAppSearch) => ({ ...prev, ...change }),
      replace: true,
    });
  const current = useRef(search.q ?? '');
  current.current = search.q ?? '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: only typing that settled searches.
  useEffect(() => {
    if (settled !== current.current) narrow({ q: settled || undefined });
  }, [settled]);
  const objects = schema.objects.filter(
    (object) => object.class === 'entity' && object.fields.some(({ type }) => type === 'phones'),
  );
  return (
    <ChatTools>
      <ChatSearch
        label={t`Search names and numbers`}
        value={typed}
        maxLength={200}
        onChange={(event) => setTyped(event.target.value)}
      />
      <ChatFilters>
        <SelectMenu
          fill
          label={t`Filter by object`}
          value={search.unmatched ? UNMATCHED : (search.object ?? EVERYONE)}
          options={[
            { value: EVERYONE, label: t`Everyone` },
            ...objects.map(({ nameSingular, labelPlural }) => ({
              value: nameSingular,
              label: labelPlural,
            })),
            { value: UNMATCHED, label: t`Not in Retainer` },
          ]}
          onChange={(value) =>
            narrow({
              object: value === UNMATCHED ? undefined : value || undefined,
              unmatched: value === UNMATCHED ? true : undefined,
            })
          }
        />
        {numbers.length > 1 || search.number ? (
          <SelectMenu
            fill
            label={t`Filter by number`}
            value={search.number ?? EVERYONE}
            fallback={<bdi dir="ltr">{search.number}</bdi>}
            options={[
              { value: EVERYONE, label: t`All numbers` },
              ...numbers.map((number) => ({
                value: number,
                label: number,
                content: <bdi dir="ltr">{number}</bdi>,
              })),
            ]}
            onChange={(value) => narrow({ number: value || undefined })}
          />
        ) : null}
      </ChatFilters>
    </ChatTools>
  );
}

function Row({
  chat,
  search,
  showNumber,
}: {
  chat: WhatsAppChat;
  search: WhatsAppSearch;
  showNumber: boolean;
}) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace();
  const last = chat.lastMessage;
  const objects = chatObjects(chat, schema);
  return (
    <ChatRow
      link={{
        to: '/whatsapp/$chat',
        params: { chat: chat.id },
        search: { ...search, record: undefined },
      }}
      avatar={
        <ContactAvatar
          name={contactName(chat, i18n)?.replace(/^~/, '') ?? null}
          object={objects[0]?.name}
          several={chat.records.length > 1}
        />
      }
      name={chatTitle(chat, i18n)}
      time={<time dateTime={chat.lastMessageAt}>{rowTime(chat.lastMessageAt, i18n)}</time>}
      author={last?.author ? actorName(last.author, i18n) : undefined}
      text={last ? messageSummary(last, i18n) : ''}
      tags={
        <>
          {objects.length ? (
            objects.map(({ name, label }) => <Badge key={name}>{label}</Badge>)
          ) : (
            <Badge>{t`Not in Retainer`}</Badge>
          )}
          {showNumber ? (
            <Badge tone="quiet">
              <bdi dir="ltr">{chat.number}</bdi>
            </Badge>
          ) : null}
        </>
      }
      trouble={last ? messageTrouble(last, i18n) : undefined}
    />
  );
}

/** Mount one for each search: a new search starts a new order. */
export function ChatList({
  query,
  search,
  numbers,
}: {
  query: Chats;
  search: WhatsAppSearch;
  numbers: string[];
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  const navigate = useNavigate();
  const [using, setUsing] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const live = useMemo(() => query.data?.pages.flatMap((page) => page.chats) ?? [], [query.data]);
  const { chats, waiting, accept } = useSteadyChats(live, using);
  if (failedToLoad(query))
    return (
      <Inset>
        <QueryError
          error={query.error}
          title={t`Couldn’t load the chats`}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </Inset>
    );
  if (!query.data) return <ChatGhosts label={t`Loading chats…`} />;
  const filtered = !!(search.object || search.unmatched || search.number);
  const waitingShown = format.number(waiting);
  return (
    <>
      {chats.length ? (
        <ChatRows
          ref={scroller}
          label={t`Chats`}
          onUse={setUsing}
          fresh={
            waiting ? (
              <NewChats
                onClick={() => {
                  accept();
                  scroller.current?.scrollTo({ top: 0 });
                  // The button goes, so a keyboard continues from the first row.
                  scroller.current?.querySelector<HTMLElement>('[data-chat-row]')?.focus();
                }}
              >
                <Trans>{waitingShown} new</Trans>
              </NewChats>
            ) : null
          }
          after={
            query.isFetchNextPageError ? (
              <Inset>
                <ReadMore
                  compact
                  query={query}
                  label={t`Show more`}
                  failure={t`Couldn’t load more chats`}
                />
              </Inset>
            ) : query.hasNextPage ? (
              <ReachEnd busy={query.isFetching} onReach={() => void query.fetchNextPage()} />
            ) : null
          }
        >
          {chats.map((chat) => (
            <Row key={chat.id} chat={chat} search={search} showNumber={numbers.length > 1} />
          ))}
        </ChatRows>
      ) : search.q || filtered ? (
        <ChatBlank>
          <p>
            <Trans>No matching chats</Trans>
          </p>
          <Button
            touch
            onClick={() =>
              void navigate({
                to: '.',
                search: ({ record }: WhatsAppSearch) => ({ record }),
                replace: true,
              })
            }
          >
            {search.q ? t`Clear search` : t`Clear filters`}
          </Button>
        </ChatBlank>
      ) : (
        <ChatBlank>
          <p>
            <Trans>No chats yet</Trans>
          </p>
          {numbers.length ? (
            <div>
              <p>
                <Trans>When someone writes to one of these numbers, the chat appears here:</Trans>
              </p>
              {numbers.map((number) => (
                <p key={number}>
                  <bdi dir="ltr">{number}</bdi>
                </p>
              ))}
            </div>
          ) : null}
        </ChatBlank>
      )}
      <RefreshFailed query={query} />
    </>
  );
}

/** What is on screen stays when a refresh fails, and says so. */
export function RefreshFailed({
  query,
}: {
  query: {
    error: Error | null;
    isFetchNextPageError: boolean;
    isFetching: boolean;
    refetch: () => unknown;
  };
}) {
  const { t } = useLingui();
  if (!query.error || query.isFetchNextPageError) return null;
  return (
    <ChatNote>
      <span>
        <Trans>Couldn’t refresh. These chats may be out of date.</Trans>
      </span>
      <Button
        variant="ghost"
        size="small"
        touch
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        {t`Try again`}
      </Button>
    </ChatNote>
  );
}
