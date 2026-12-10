import { Link } from '@tanstack/react-router';
import { Check, ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { cn } from './core.js';
import { Section } from './property.js';

/**
 * The steps of a flow that takes a page, such as setting up an extension:
 * a numbered list beside the current step (from `md`), or a wrapping row above it.
 * A finished step can be picked to go back to it; later steps cannot.
 */
export function StepFlow({
  label,
  steps,
  current,
  onBack,
  children,
}: {
  label: string;
  steps: string[];
  current: number;
  onBack: (step: number) => void;
  children: ReactNode;
}) {
  const previousStep = useRef(current);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (previousStep.current === current) return;
    previousStep.current = current;
    content.current?.querySelector<HTMLElement>('[data-step-heading]')?.focus();
  }, [current]);
  return (
    <div className="grid gap-5 md:grid-cols-[12rem_minmax(0,1fr)] md:gap-10">
      <nav aria-label={label} className="min-w-0 md:sticky md:top-16 md:self-start">
        <ol className="flex flex-wrap gap-1.5 md:flex-col md:gap-1">
          {steps.map((step, index) => {
            const done = index < current,
              active = index === current;
            return (
              <li key={step} className="max-w-full">
                <button
                  type="button"
                  disabled={!done}
                  aria-current={active ? 'step' : undefined}
                  onClick={() => onBack(index)}
                  className={cn(
                    'flex h-9 w-full items-center gap-2.5 rounded-md px-1.5 text-left text-sm md:px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active
                      ? 'bg-hover font-medium text-foreground'
                      : done
                        ? 'text-foreground hover:bg-hover'
                        : 'text-muted-foreground',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-medium tabular-nums',
                      active
                        ? 'border-accent bg-accent text-accent-foreground'
                        : done
                          ? 'border-accent text-accent'
                          : 'border-border',
                    )}
                  >
                    {done ? <Check size={12} /> : index + 1}
                  </span>
                  <span className="truncate">{step}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>
      <div ref={content} className="flex min-w-0 max-w-2xl flex-col gap-5">
        {children}
      </div>
    </div>
  );
}

/** The heading and plain-words introduction of the current step. */
export function StepHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div>
      <h2
        data-step-heading
        tabIndex={-1}
        className="scroll-mt-16 text-xl font-semibold tracking-tight focus:outline-none"
      >
        {title}
      </h2>
      {children ? <p className="mt-1 text-sm text-muted-foreground">{children}</p> : null}
    </div>
  );
}

/** Back and continue under a step: the primary action last, at the end. */
export function StepActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2 pt-1">{children}</div>;
}

/**
 * One item in a list of cards: an icon, the name with a short status beside
 * it and a line of description. With `link` the whole card opens the item and
 * ends in a chevron; otherwise `action` (such as a button) sits at its end.
 */
export function ItemCard({
  icon,
  title,
  status,
  description,
  action,
  link,
}: {
  icon: ReactNode;
  title: string;
  status?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  link?: { to: string; params?: Record<string, string> };
}) {
  const body = (
    <>
      {icon}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">{title}</span>
          {status}
        </span>
        {description ? (
          <span className="line-clamp-2 text-sm text-muted-foreground">{description}</span>
        ) : null}
      </span>
    </>
  );
  const frame = 'flex items-center gap-3 rounded-lg border border-border bg-card p-3';
  return (
    <li>
      {link ? (
        <Link
          to={link.to as never}
          params={link.params as never}
          className={cn(
            frame,
            'transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          )}
        >
          {body}
          <ChevronRight size={16} aria-hidden className="shrink-0 text-muted-foreground" />
        </Link>
      ) : (
        <div className={frame}>
          {body}
          {action ? <span className="shrink-0">{action}</span> : null}
        </div>
      )}
    </li>
  );
}

/** A list of `ItemCard`s under an optional small heading. */
export function ItemCards({
  label,
  columns = 1,
  children,
}: {
  label: string;
  columns?: 1 | 2;
  children: ReactNode;
}) {
  return (
    <Section title={label}>
      <ul aria-label={label} className={cn('grid gap-2', columns === 2 && 'sm:grid-cols-2')}>
        {children}
      </ul>
    </Section>
  );
}

/**
 * A group in a list, such as a plan with its jobs: a header that opens the
 * group, a line of status and description, then its items and a footer.
 * `tone` "attention" marks a group that needs a person.
 */
export function GroupCard({
  title,
  link,
  status,
  description,
  tone = 'neutral',
  footer,
  children,
}: {
  title: string;
  link: { to: string; params?: Record<string, string> };
  status?: ReactNode;
  description?: ReactNode;
  tone?: 'neutral' | 'attention';
  footer?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={cn(
        'rounded-lg border bg-card',
        tone === 'attention' ? 'border-warning/50' : 'border-border',
      )}
    >
      <div className="flex flex-col gap-1.5 p-3">
        <Link
          to={link.to as never}
          params={link.params as never}
          className="flex min-w-0 items-center gap-2 rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="min-w-0 break-words">{title}</span>
          <ChevronRight size={16} aria-hidden className="shrink-0 text-muted-foreground" />
        </Link>
        {status ? <div className="flex flex-wrap items-center gap-1.5">{status}</div> : null}
        {description ? (
          <p className="line-clamp-2 text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {children ? <div className="border-t border-border px-3">{children}</div> : null}
      {footer ? <div className="border-t border-border px-3 py-2 text-sm">{footer}</div> : null}
    </section>
  );
}
