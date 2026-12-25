import type { ComponentProps, ReactNode } from 'react';
import { NativeSelect } from './native-select.js';
import { WithHint } from './tooltip.js';

export function SettingsSection({
  title,
  hint,
  actions,
  children,
}: {
  title: string;
  /** Guidance behind an info button beside the title. */
  hint?: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <WithHint label={title} hint={hint}>
          <h2 className="text-sm font-semibold">{title}</h2>
        </WithHint>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Compact native picker for the short schema and field names in Settings. */
export function SettingsSelect({
  label,
  ...props
}: Omit<ComponentProps<typeof NativeSelect>, 'className' | 'controlSize'> & { label: string }) {
  return (
    <div className="w-full min-w-0 max-w-60">
      <label className="flex flex-col gap-1.5 text-sm font-medium">
        <span className="wrap-anywhere">{label}</span>
        <NativeSelect {...props} />
      </label>
    </div>
  );
}
