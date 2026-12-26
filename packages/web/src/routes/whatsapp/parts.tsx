import { Trans, useLingui } from '@lingui/react/macro';
import type { WhatsAppChat } from '@retainer/shared';
import type { ComponentProps } from 'react';
import { Button, ChatNote, ContactAvatar, Inset, ReachEnd } from '../../ui/index.js';
import { failedToLoad, ReadMore } from '../state.js';
import { contactName } from './words.js';

/** Whose chat it is. */
export function ChatAvatar({ chat }: { chat: WhatsAppChat | undefined }) {
  const { i18n } = useLingui();
  return (
    <ContactAvatar
      name={chat ? contactName(chat, i18n) : null}
      object={chat?.records[0]?.object}
      several={(chat?.records.length ?? 0) > 1}
    />
  );
}

/** Reads the next part when it comes near, or offers a button after that failed. */
export function MoreOnReach({
  query,
  ...words
}: Omit<ComponentProps<typeof ReadMore>, 'compact'> & { query: { isFetching: boolean } }) {
  if (query.isFetchNextPageError)
    return (
      <Inset>
        <ReadMore compact query={query} {...words} />
      </Inset>
    );
  if (!query.hasNextPage) return null;
  return <ReachEnd busy={query.isFetching} onReach={() => void query.fetchNextPage()} />;
}

/** What is on screen stays when a refresh fails, and says so. */
export function RefreshFailed({
  query,
}: {
  query: Parameters<typeof failedToLoad>[0] & {
    error: Error | null;
    isFetchNextPageError: boolean;
    isFetching: boolean;
    refetch: () => unknown;
  };
}) {
  const { t } = useLingui();
  if (!query.error || query.isFetchNextPageError || failedToLoad(query)) return null;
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
