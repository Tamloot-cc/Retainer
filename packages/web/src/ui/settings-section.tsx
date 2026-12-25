import type { ComponentProps, ReactNode } from 'react';
import { NativeSelect } from './native-select.js';
import { WithHint } from './tooltip.js';

/**
 * One group of settings. Groups follow each other under a thin line, with no
 * box around them. Leave the title out when the group's own button or switch
 * already says it.
 */
export function SettingsSection({
  title,
  hint,
  actions,
  children,
  ...props
}: Omit<ComponentProps<'section'>, 'title' | 'className'> & {
  title?: string;
  /** Guidance behind an info button beside the title. */
  hint?: string;
  actions?: ReactNode;
}) {
  return (
    <section
      {...props}
      className="flex min-w-0 flex-col gap-4 border-border pt-2 pb-3 [:not([hidden])~&]:border-t [:not([hidden])~&]:pt-6"
    >
      {title ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <WithHint label={title} hint={hint}>
            <h2 className="text-sm font-semibold">{title}</h2>
          </WithHint>
          {actions}
        </div>
      ) : null}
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
