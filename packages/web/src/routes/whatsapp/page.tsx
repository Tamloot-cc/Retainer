import { Trans, useLingui } from '@lingui/react/macro';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Suspense, useEffect } from 'react';
import { canMutate, useWorkspace } from '../../api/client.js';
import { linkClass } from '../../ui/decision.js';
import { ChatBlank, ChatSplit, Empty, Loading, Page, SheetPresence } from '../../ui/index.js';
import { RecordSheet } from '../records/record-view.js';
import { ChatView } from './chat.js';
import { ChatFinder, ChatList } from './list.js';
import { chatFilters, isPageOff, useChats, useWhatsAppPage, type WhatsAppSearch } from './state.js';

/** Every chat on the workspace's WhatsApp numbers, to read (docs/specs/whatsapp-page-v0.md §5). */
export function WhatsAppPage() {
  const { t } = useLingui();
  const { session, accounts, staff } = useWorkspace();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as WhatsAppSearch;
  const { chat: id } = useParams({ strict: false }) as { chat?: string };
  const page = useWhatsAppPage();
  const filters = chatFilters(search);
  const chats = useChats(filters, page.data?.on !== false);
  const off = isPageOff(chats.error);
  const { refetch } = page;
  // Turned off while it was open: ask again, so the sidebar follows.
  useEffect(() => {
    if (off) void refetch();
  }, [off, refetch]);
  if (off || page.data?.on === false)
    return (
      <Page title={t`WhatsApp`}>
        <Empty
          title={t`The WhatsApp page is off`}
          description={canMutate(session, 'admin') ? undefined : t`An Admin can turn it on.`}
          action={
            accounts && !staff && canMutate(session, 'admin') ? (
              <Link to="/settings" search={{ tab: 'connections' }} className={linkClass}>
                <Trans>Turn it on in Settings</Trans>
              </Link>
            ) : undefined
          }
        />
      </Page>
    );
  const numbers = page.data?.numbers.map(({ number }) => number) ?? [];
  const closeRecord = () =>
    void navigate({
      to: '.',
      search: (prev: WhatsAppSearch) => ({ ...prev, record: undefined }),
    });
  return (
    <Page
      layout="fill"
      title={t`WhatsApp`}
      hint={t`This page shows what was sent, not what arrived.`}
      bareOnPhone={!!id}
    >
      <ChatSplit
        open={!!id}
        list={
          <>
            <ChatFinder search={search} numbers={numbers} />
            <ChatList
              key={JSON.stringify(filters)}
              query={chats}
              search={search}
              numbers={numbers}
            />
          </>
        }
        chat={
          id ? (
            <ChatView
              key={id}
              id={id}
              search={search}
              listed={chats.data?.pages.flatMap((part) => part.chats).find((c) => c.id === id)}
            />
          ) : (
            <ChatBlank>
              <Trans>Choose a chat</Trans>
            </ChatBlank>
          )
        }
      />
      <SheetPresence item={search.record}>
        {(record) => (
          <Suspense
            fallback={
              <Loading>
                <Trans>Loading record…</Trans>
              </Loading>
            }
          >
            <RecordSheet id={record} onClose={closeRecord} />
          </Suspense>
        )}
      </SheetPresence>
    </Page>
  );
}
