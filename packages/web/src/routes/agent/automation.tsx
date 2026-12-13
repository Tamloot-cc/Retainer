import { Link } from '@tanstack/react-router';
import { MessageSquarePlus, Sparkles } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { Button } from '../../ui/index.js';

import { automationCopy } from '../automations/copy.js';
import type { AutomationsSearch } from '../automations/search.js';

export function NewAutomation({ origin }: { origin: AutomationsSearch }) {
  const copy = automationCopy();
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
  return (
    <Button touch disabled={pending} onClick={onEdit}>
      <Sparkles size={15} aria-hidden />
      {pending ? 'Opening chat…' : 'Edit with agent'}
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

/** Keep short instructions in place. Long ones can expand without a nested scroll area. */
export function Instructions({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  if (text.length <= 220 && text.split('\n').length <= 4) return <>{text}</>;
  return (
    <>
      <p id={id} dir="auto" className={expanded ? undefined : 'line-clamp-3'}>
        {text}
      </p>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
        className="font-medium underline underline-offset-4 pointer-coarse:min-h-11"
      >
        {expanded ? 'Show less' : 'Show full instructions'}
      </button>
    </>
  );
}
