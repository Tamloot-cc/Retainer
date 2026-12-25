import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  ReviewCard,
  ReviewCardBody,
  ReviewCardFooter,
  ReviewCardHeader,
  ReviewIcon,
} from '../../ui/review.js';

/** The same card anatomy used in the workspace review inbox. */
export function ExtensionCard(
  props: {
    title: string;
    /** Guidance behind an info button beside the title. */
    hint?: string | undefined;
    children: ReactNode;
    actions?: ReactNode;
  } & ({ icon: LucideIcon } | { leading: ReactNode }),
) {
  const { title, hint, children, actions } = props;
  const leading = 'icon' in props ? <ReviewIcon icon={props.icon} /> : props.leading;
  return (
    <ReviewCard>
      <ReviewCardHeader title={title} hint={hint} leading={leading} />
      <ReviewCardBody>{children}</ReviewCardBody>
      {actions ? <ReviewCardFooter>{actions}</ReviewCardFooter> : null}
    </ReviewCard>
  );
}

export function ExtensionFacts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2 text-sm">
      {items.map(([label, value]) => (
        <div key={label} className="min-w-0 space-y-1 rounded-md bg-muted/50 px-3 py-2">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="font-medium [overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
