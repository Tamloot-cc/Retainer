import type { ReactNode, SelectHTMLAttributes } from 'react';
import { Muted } from './index.js';
import { NativeSelect } from './native-select.js';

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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          {description ? (
            <p>
              <Muted>{description}</Muted>
            </p>
          ) : null}
        </div>
        {description ? null : actions}
      </div>
      {description ? actions : null}
      {children}
    </section>
  );
}

/** Compact native picker for the short schema and field names in Settings. */
export function SettingsSelect({
  label,
  children,
  ...props
}: Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className'> & { label: string }) {
  return (
    <div className="w-full min-w-0 max-w-60">
      <label className="flex flex-col gap-1.5 text-sm font-medium">
        <span className="wrap-anywhere">{label}</span>
        <NativeSelect {...props}>{children}</NativeSelect>
      </label>
    </div>
  );
}
