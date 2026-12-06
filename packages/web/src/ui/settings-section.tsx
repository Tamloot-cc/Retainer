import { ChevronDown } from 'lucide-react';
import { type ReactNode, type SelectHTMLAttributes, useId } from 'react';
import { Muted } from './index.js';

export function SettingsSection({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          {description ? (
            <p>
              <Muted>{description}</Muted>
            </p>
          ) : null}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Compact native picker for the short schema and field names in Settings. */
export function SettingsSelect({
  label,
  description,
  children,
  ...props
}: Omit<SelectHTMLAttributes<HTMLSelectElement>, 'aria-describedby' | 'className'> & {
  label: string;
  description?: string | undefined;
}) {
  const descriptionId = useId();
  return (
    <div className="w-full min-w-0 max-w-60">
      <label className="flex flex-col gap-1.5 text-sm font-medium">
        <span className="wrap-anywhere">{label}</span>
        <span className="relative block">
          <select
            {...props}
            aria-describedby={description ? descriptionId : undefined}
            className="min-h-9 w-full appearance-none truncate rounded-md border border-input bg-background ps-3 pe-9 text-sm font-normal outline-hidden hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 pointer-coarse:min-h-11 forced-colors:appearance-auto"
          >
            {children}
          </select>
          <ChevronDown
            size={14}
            aria-hidden
            className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-muted-foreground forced-colors:hidden"
          />
        </span>
      </label>
      {description ? (
        <p id={descriptionId} className="mt-1.5 wrap-anywhere text-sm text-muted-foreground">
          {description}
        </p>
      ) : null}
    </div>
  );
}
