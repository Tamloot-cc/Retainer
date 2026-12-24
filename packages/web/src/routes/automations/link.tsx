import type { AutomationRef } from '@retainer/shared';
import { Link, useLocation } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import type { AutomationsSearch } from './search.js';

/** A link to whatever an automation reference names, keeping the way back to the list. */
export function AutomationLink({
  target,
  origin,
  chatId,
  className,
  children,
}: {
  target: AutomationRef;
  origin?: AutomationsSearch;
  /** The chat that goes on beside the automation once it opens. */
  chatId?: string | undefined;
  className?: string;
  children: ReactNode;
}) {
  const previous = useLocation({ select: (location) => location.state });
  const id = origin ? `automation-${target.kind}-${target.id}` : undefined;
  const state = {
    automationsSearch: origin ?? previous?.automationsSearch,
    automationItem: id ?? previous?.automationItem,
    ...(chatId && { automationChatId: chatId }),
  };
  switch (target.kind) {
    case 'job':
      return (
        <Link
          to="/jobs/$jobId"
          params={{ jobId: target.id }}
          state={state}
          id={id}
          className={className}
        >
          {children}
        </Link>
      );
    case 'plan':
    case 'voice_agent':
      return (
        <Link
          to="/automations/$id"
          params={{ id: target.id }}
          state={state}
          id={id}
          className={className}
        >
          {children}
        </Link>
      );
    case 'question':
      return (
        <Link
          to="/review/questions/$id"
          params={{ id: target.id }}
          state={state}
          id={id}
          className={className}
        >
          {children}
        </Link>
      );
  }
}
