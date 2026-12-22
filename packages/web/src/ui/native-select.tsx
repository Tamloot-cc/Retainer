import { ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from './core.js';

const SIZE = {
  small: 'min-h-8',
  default: 'min-h-9',
  large: 'min-h-11',
};

/**
 * The one way to draw a native `<select>`: for short forms and grouped options on touch screens.
 * `SelectMenu` is the default picker elsewhere. The browser's own arrow sits against the border
 * and ignores padding, so this hides it and draws ours inset. `className` sizes and places the
 * whole control.
 */
export function NativeSelect({
  className,
  controlSize = 'default',
  ...props
}: Omit<ComponentProps<'select'>, 'size' | 'multiple'> & { controlSize?: keyof typeof SIZE }) {
  return (
    <span className={cn('relative block min-w-0 max-w-full', className)}>
      {/* biome-ignore lint/correctness/noRestrictedElements: the shared control the rule points to. */}
      <select
        {...props}
        className={cn(
          'block w-full min-w-0 appearance-none truncate rounded-md border border-input bg-background ps-3 pe-9 text-sm font-normal text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:text-base forced-colors:appearance-auto',
          SIZE[controlSize],
        )}
      />
      <ChevronDown
        size={14}
        aria-hidden
        className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-muted-foreground forced-colors:hidden"
      />
    </span>
  );
}
