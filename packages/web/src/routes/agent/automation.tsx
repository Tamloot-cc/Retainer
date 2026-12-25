import { useLingui } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { MessageSquare, MessageSquarePlus } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button, SidePanel, SidePanelToggle } from '../../ui/index.js';
import { useAutomationCopy } from '../automations/copy.js';
import type { AutomationsSearch } from '../automations/search.js';
import { ChatThread } from './chat.js';

export function NewAutomation({ origin }: { origin: AutomationsSearch }) {
  const copy = useAutomationCopy();
  return (
    <Button variant="primary" asChild touch>
      <Link
        to="/chat"
        search={{ new: 'automation' }}
        state={{ automationsSearch: origin }}
        aria-label={copy.create}
      >
        <MessageSquarePlus size={15} aria-hidden />
        <span className="min-[375px]:hidden">{copy.createShort}</span>
        <span className="hidden min-[375px]:inline">{copy.create}</span>
      </Link>
    </Button>
  );
}

/** The chat that edits an automation, beside its page: whether it is open, and which chat it is. */
export function useEditChat(start: () => Promise<{ id: string }>, initial?: string) {
  // The chat stays known after closing, so it is still drawn while its panel slides out.
  const [chatId, setChatId] = useState(initial);
  const [isOpen, setOpen] = useState(!!initial);
  const edit = useMutation({
    mutationFn: start,
    onSuccess: (chat) => {
      setChatId(chat.id);
      setOpen(true);
    },
  });
  // An open chat stays as it is, so a late answer can't reopen one that was closed meanwhile.
  const open = () => {
    if (!isOpen) edit.mutate();
  };
  const close = () => setOpen(false);
  return {
    chatId,
    isOpen,
    pending: edit.isPending,
    error: edit.error,
    open,
    close,
    toggle: isOpen ? close : open,
  };
}

type EditChat = ReturnType<typeof useEditChat>;

function useEditLabel(pending: boolean) {
  const { t } = useLingui();
  return pending ? t`Opening chat…` : t`Edit with agent`;
}

/** Goes to the chat page to edit something. Beside its own page, use `EditChatToggle`. */
export function EditWithAgent({ pending, onClick }: { pending: boolean; onClick: () => void }) {
  const label = useEditLabel(pending);
  return (
    <Button touch disabled={pending} onClick={onClick}>
      <MessageSquare size={15} aria-hidden />
      {label}
    </Button>
  );
}

/**
 * Opens and closes the chat beside the page. `canStart` says whether the person can open it now; an
 * open one can always be closed, even after the page failed to refresh or edit access was lost.
 */
export function EditChatToggle({
  chat,
  canStart,
}: {
  chat: EditChat;
  canStart: boolean | undefined;
}) {
  const label = useEditLabel(chat.pending);
  if (!canStart && !chat.isOpen) return null;
  return (
    <SidePanelToggle open={chat.isOpen} pending={chat.pending} onClick={chat.toggle}>
      {label}
    </SidePanelToggle>
  );
}

/** The chat that edits an automation, in a panel beside its page. */
export function AutomationChatPanel({
  chat,
  name,
  note,
}: {
  chat: EditChat;
  name: string;
  note?: string | null | undefined;
}) {
  const { t } = useLingui();
  return (
    <SidePanel
      open={chat.isOpen}
      label={t`${name} chat`}
      toggleLabel={t`Edit with agent`}
      onClose={chat.close}
    >
      {note ? (
        <p dir="auto" className="max-h-24 overflow-auto px-3 py-2 text-sm text-muted-foreground">
          {note}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden [--page-height:100%]">
        {chat.chatId ? <ChatThread id={chat.chatId} panelTitle={name} /> : null}
      </div>
    </SidePanel>
  );
}

export function ReviewFields({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm wrap-anywhere [&>dt]:max-w-24 [&>dt]:text-muted-foreground [&>dd]:min-w-0 sm:[&>dt]:max-w-40">
      {children}
    </dl>
  );
}
