import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { api } from '../../api/client.js';
import { cn } from '../../ui/core.js';
import { Button, Notice } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { useRefreshJobs } from './model.js';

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

/** A job that started: a way to it and, right after starting it, Undo, which stops it. */
export function JobStarted({
  jobId,
  label,
  undoable,
}: {
  jobId: string;
  label?: string;
  undoable: boolean;
}) {
  const { t } = useLingui();
  const refresh = useRefreshJobs();
  const stop = useMutation({ mutationFn: () => api.stopJob(jobId), onSettled: refresh });
  if (stop.isSuccess)
    return (
      <DoneStrip>
        <Trans>Stopped. Anything it already sent stays sent.</Trans>
      </DoneStrip>
    );
  return (
    <DoneStrip
      undo={
        undoable
          ? { run: () => stop.mutate(), pending: stop.isPending, error: stop.error }
          : undefined
      }
      after={
        <Link className={linkClass} to="/jobs/$jobId" params={{ jobId }}>
          <Trans>Open job</Trans>
        </Link>
      }
    >
      {label ?? t`Started`}
      {undoable ? t` just now.` : '.'}
    </DoneStrip>
  );
}

/** What a check found, each problem once. */
export function ProblemList({ problems = [] }: { problems?: readonly string[] | undefined }) {
  if (!problems.length) return null;
  return (
    <Notice error>
      <Trans>
        The job draft needs corrections. Ask the agent to fix it using the details below.
      </Trans>
      <details>
        <summary>
          <Trans>Technical details</Trans>
        </summary>
        <ul className="list-disc space-y-1 ps-5 wrap-anywhere">
          {[...new Set(problems)].map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      </details>
    </Notice>
  );
}

export type DecisionRow = { label: string; value: ReactNode };

/** A decision's rows, each label beside its value. */
export function DecisionRows({ rows }: { rows: readonly DecisionRow[] }) {
  if (!rows.length) return null;
  return (
    <dl className="flex flex-col gap-3">
      {rows.map(({ label, value }) => (
        <div key={label} className="grid gap-y-0.5 sm:grid-cols-[90px_minmax(0,1fr)] sm:gap-x-6">
          <dt className="font-medium">{label}</dt>
          <dd
            dir="auto"
            className="min-w-0 whitespace-pre-wrap text-muted-foreground wrap-anywhere"
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A decision on its own, in a chat or on the decision page. */
export function DecisionCard({
  eyebrow,
  title,
  text,
  rows = [],
  children,
  actions,
}: {
  eyebrow?: ReactNode;
  title: string;
  text?: ReactNode;
  rows?: readonly DecisionRow[];
  /** What follows the rows, such as a notice or the status once decided. */
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-background p-4 text-sm sm:p-5"
    >
      {eyebrow ? (
        <p className="text-xs font-medium text-muted-foreground wrap-anywhere">{eyebrow}</p>
      ) : null}
      <h2 dir="auto" className="text-base font-semibold wrap-anywhere">
        {title}
      </h2>
      {text ? (
        <div dir="auto" className="wrap-anywhere">
          {text}
        </div>
      ) : null}
      <DecisionRows rows={rows} />
      {children}
      {actions ? <div className={cn(choicesClass, 'gap-x-4 gap-y-3 pt-1')}>{actions}</div> : null}
    </section>
  );
}

/** The one thing to do, at the same size whatever it says. */
export function Decide({
  children,
  disabled,
  onClick,
}: {
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button touch variant="primary" disabled={disabled} onClick={onClick}>
      {children}
    </Button>
  );
}

/** The status line under a page's title: a badge, then short facts. */
export function StatusLine({ children }: { children: ReactNode }) {
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-muted-foreground">
      {children}
    </span>
  );
}
