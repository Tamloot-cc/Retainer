import { Link } from '@tanstack/react-router';
import { ChevronRight, MessageSquarePlus, Sparkles } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { Button } from '../../ui/index.js';

export function NewAutomation({ kind }: { kind: 'job' | 'voice_agent' }) {
  return (
    <Button variant="primary" asChild touch>
      <Link to="/chat" search={{ new: kind }}>
        <MessageSquarePlus size={15} aria-hidden />
        {kind === 'job' ? 'New job' : 'New voice agent'}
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

export function AutomationRow({
  target,
  name,
  description,
  children,
}: {
  target:
    | { to: '/jobs/plans/$planId'; params: { planId: string } }
    | { to: '/voice-agents/$id'; params: { id: string } };
  name: string;
  description?: string | null;
  children: ReactNode;
}) {
  return (
    <Link
      {...target}
      className="flex min-h-11 items-center gap-3 px-4 py-3 hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <div className="min-w-0 flex-1">
          <h3 dir="auto" className="wrap-anywhere font-medium">
            {name}
          </h3>
          {description && (
            <p
              dir="auto"
              className="mt-0.5 line-clamp-2 wrap-anywhere text-sm text-muted-foreground"
            >
              {description}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 sm:max-w-[45%] sm:justify-end">
          {children}
        </div>
      </div>
      <ChevronRight
        size={16}
        className="shrink-0 text-muted-foreground rtl:rotate-180"
        aria-hidden
      />
    </Link>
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
