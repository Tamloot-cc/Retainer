import { useLingui } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import { MessageSquare } from 'lucide-react';
import { useState } from 'react';
import { Button, SidePanel, SidePanelToggle } from '../../ui/index.js';
import { ChatThread } from './chat.js';

/** The chat that edits what a page shows, beside it: whether it is open, and which chat it is. */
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
  label: own,
}: {
  chat: EditChat;
  canStart: boolean | undefined;
  /** What the button is called instead of "Edit with agent". */
  label?: string;
}) {
  const edit = useEditLabel(chat.pending);
  const label = chat.pending ? edit : (own ?? edit);
  if (!canStart && !chat.isOpen) return null;
  return (
    <SidePanelToggle open={chat.isOpen} pending={chat.pending} onClick={chat.toggle}>
      {label}
    </SidePanelToggle>
  );
}

/** The same chat, in a panel beside its page. */
export function EditChatPanel({
  chat,
  name,
  note,
  label,
}: {
  chat: EditChat;
  name: string;
  /** The same label its toggle has. */
  label?: string;
  note?: string | null | undefined;
}) {
  const { t } = useLingui();
  return (
    <SidePanel
      open={chat.isOpen}
      label={t`${name} chat`}
      toggleLabel={label ?? t`Edit with agent`}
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
