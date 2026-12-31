import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { cn } from './core.js';
import { OperationFailure } from './failure.js';
import { Button, Notice } from './index.js';

/** A quiet text link or button in these pages: underlined, 44px tall under a finger. */
export const linkClass =
  'inline-flex items-center font-medium text-foreground underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11';

/** A link that leads to a decision, at a button's size. */
export const buttonLinkClass =
  'inline-flex h-8 shrink-0 items-center justify-center rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11';

/** Buttons side by side; on a phone they share the row's full width. */
const choicesClass =
  'flex shrink-0 flex-wrap items-center gap-2 max-sm:[&>a[class*=border-input]]:flex-1 max-sm:[&>button]:flex-1';

/** A decision: a short question, one plain sentence, and what can be done about it. */
export function Strip({
  title,
  text,
  details,
  children,
}: {
  title: string;
  text: ReactNode;
  /** What else to know or choose before deciding. */
  details?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-3 rounded-xl bg-muted p-4 text-sm">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <div className="min-w-0 wrap-anywhere">
          <h2 className="font-semibold">{title}</h2>
          <div className="text-muted-foreground">{text}</div>
        </div>
        {children ? <div className={choicesClass}>{children}</div> : null}
      </div>
      {details}
    </section>
  );
}

export type Undo = {
  label?: string;
  run: () => void;
  pending?: boolean;
  error?: Error | null;
};

/** What was just done, with a way back and a way on. */
export function DoneStrip({
  children,
  undo,
  after,
}: {
  children: ReactNode;
  undo?: Undo | undefined;
  after?: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl bg-muted px-4 py-3 text-sm">
      <p role="status" className="min-w-0 wrap-anywhere">
        {children}
      </p>
      {undo ? (
        <button type="button" className={linkClass} disabled={undo.pending} onClick={undo.run}>
          {undo.label ?? t`Undo`}
        </button>
      ) : null}
      {after}
      {undo?.error ? (
        <p role="alert" className="basis-full text-destructive">
          {<OperationFailure error={undo.error} />}
        </p>
      ) : null}
    </div>
  );
}
