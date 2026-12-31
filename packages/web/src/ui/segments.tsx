import type { ReactNode } from 'react';

/** A choice between a few lists, each with its count, one shown at a time. */
export function Segments<T extends string>({
  label,
  value,
  onChange,
  items,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  items: readonly { value: T; label: ReactNode; count?: number | undefined }[];
}) {
  return (
    <fieldset className="flex w-full min-w-0 overflow-x-auto rounded-lg bg-muted p-0.5 sm:w-auto">
      <legend className="sr-only">{label}</legend>
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
          aria-pressed={value === item.value}
          onClick={() => onChange(item.value)}
          className={`min-h-8 flex-auto whitespace-nowrap rounded-md border px-2 text-sm font-medium sm:px-3 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11 sm:flex-none ${value === item.value ? 'border-border bg-background text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
        >
          {item.label}
          {item.count === undefined ? null : (
            <>
              {' '}
              <span className="tabular-nums">{item.count}</span>
            </>
          )}
        </button>
      ))}
    </fieldset>
  );
}
