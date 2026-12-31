import { Trans } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { MessageSquarePlus } from 'lucide-react';
import type { ReactNode } from 'react';
import { useWorkspace } from '../../api/client.js';
import { Button } from '../../ui/index.js';
import { useAutomationCopy } from '../automations/copy.js';
import type { AutomationsSearch } from '../automations/search.js';
import { newWorkKind } from './chats-search.js';

export function NewAutomation({ origin }: { origin: AutomationsSearch }) {
  const copy = useAutomationCopy();
  const { session } = useWorkspace();
  if (newWorkKind(session) === 'agent') return <NewAgent />;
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

/** Starts an agent in a chat with the Assistant. */
export function NewAgent() {
  return (
    <Button variant="primary" asChild touch>
      <Link to="/chat" search={{ new: 'agent' }}>
        <MessageSquarePlus size={15} aria-hidden />
        <Trans>New agent</Trans>
      </Link>
    </Button>
  );
}

export function ReviewFields({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm wrap-anywhere [&>dt]:max-w-24 [&>dt]:text-muted-foreground [&>dd]:min-w-0 sm:[&>dt]:max-w-40">
      {children}
    </dl>
  );
}
