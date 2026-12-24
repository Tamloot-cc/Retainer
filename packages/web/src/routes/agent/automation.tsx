import { Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { MessageSquarePlus } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '../../ui/index.js';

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

export function EditWithAgent({ pending, onEdit }: { pending: boolean; onEdit: () => void }) {
  const { t } = useLingui();
  return (
    <Button touch disabled={pending} onClick={onEdit}>
      {pending ? t`Opening chat…` : t`Edit with agent`}
    </Button>
  );
}

/** The chat that edits an automation, beside its page, or over it on a phone. */
export function AutomationChatPanel({
  id,
  name,
  note,
  onClose,
}: {
  id: string;
  name: string;
  note?: string | null | undefined;
  onClose: () => void;
}) {
  const { t } = useLingui();
  return (
    <aside
      aria-label={t`${name} chat`}
      className="fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:sticky md:top-0 md:h-screen md:w-[420px] md:shrink-0"
    >
      <div className="flex justify-end border-b border-border p-2">
        <Button touch onClick={onClose}>
          <Trans>Close chat</Trans>
        </Button>
      </div>
      {note ? (
        <p dir="auto" className="max-h-24 overflow-auto px-3 py-2 text-sm text-muted-foreground">
          {note}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden [--page-height:100%]">
        <ChatThread id={id} panelTitle={name} />
      </div>
    </aside>
  );
}

export function ReviewFields({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm wrap-anywhere [&>dt]:max-w-24 [&>dt]:text-muted-foreground [&>dd]:min-w-0 sm:[&>dt]:max-w-40">
      {children}
    </dl>
  );
}
