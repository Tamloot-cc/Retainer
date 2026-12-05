import { cn } from './core.js';

// The same geometry as the standalone logo and animated mark.
export const RING_PATH =
  'M 528 128.67731389 A 300 300 0 1 0 665.32998323 260 L 549.74979132 260 A 205 205 0 1 1 528 239.87192626 Z';

/** Decorative beside a brand or workspace name. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 800 800"
      width={32}
      height={32}
      className={cn('shrink-0', className)}
    >
      <path className="mark-ring" d={RING_PATH} />
      <rect className="mark-square" x="565" y="129" width="96" height="96" />
    </svg>
  );
}
