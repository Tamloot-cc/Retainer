import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown } from 'lucide-react';
import { Fragment, type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { Badge, WithHint } from '../../ui/index.js';
import { useAgentView } from '../view.js';
import { linkClass } from './decision.js';
import type { changedRows, VersionRow } from './plain.js';

/** A label in a 180px column beside its value, stacked on narrow screens. */
export function Fact({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="grid gap-1 text-sm md:grid-cols-[180px_minmax(0,1fr)] md:gap-x-6">
      <dt className="font-medium wrap-anywhere">{label}</dt>
      <dd className="min-w-0 text-muted-foreground">{children}</dd>
    </div>
  );
}

export function Group({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div className="border-b border-border pb-2">
        <WithHint label={title} hint={hint}>
          <h2 className="text-base font-semibold">{title}</h2>
        </WithHint>
      </div>
      <dl className="flex flex-col gap-5">{children}</dl>
    </section>
  );
}

/** One line as text, several as a list. */
export function Lines({ items }: { items: string[] }) {
  if (items.length === 1)
    return (
      <p dir="auto" className="whitespace-pre-line wrap-anywhere">
        {items[0]}
      </p>
    );
  return (
    <ul className="flex list-disc flex-col gap-1 ps-4.5">
      {items.map((item) => (
        <li key={item} className="whitespace-pre-line wrap-anywhere">
          {item}
        </li>
      ))}
    </ul>
  );
}

/** Long text clamped to three lines, with Show all when it overflows. */
export function Clamped({ text }: { text: string }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  const id = useId();
  // biome-ignore lint/correctness/useExhaustiveDependencies: measure again when the text changes.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [text, open]);
  return (
    <div className="flex flex-col items-start gap-2">
      <p
        ref={ref}
        id={id}
        dir="auto"
        className={`whitespace-pre-line wrap-anywhere ${open ? '' : 'line-clamp-3'}`}
      >
        {text}
      </p>
      {overflows || open ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className={linkClass}
        >
          {open ? t`Show less` : t`Show all`}
        </button>
      ) : null}
    </div>
  );
}

type Changes = ReturnType<typeof changedRows>;

/**
 * "What it does" and "What it can do", one plain row per question. A changed
 * row says so, with what it was.
 */
export function VersionGroups({
  rows,
  changes,
  start,
  extra = {},
}: {
  rows: VersionRow[];
  changes?: Changes | undefined;
  /** Rows between the goal and the rest, such as when it starts. */
  start?: ReactNode;
  /** What follows a row's text, such as a link. */
  extra?: Partial<Record<VersionRow['key'], ReactNode>>;
}) {
  const { t } = useLingui();
  const group = (name: VersionRow['group']) => {
    const shown = rows.filter((row) => row.group === name);
    const removed = [...(changes ?? [])].filter(
      ([key, change]) => change.group === name && !rows.some((row) => row.key === key),
    );
    return [
      ...shown.map((row) => {
        const change = changes?.get(row.key);
        return (
          <Fragment key={row.key}>
            <Fact label={row.label}>
              <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
                <div className="min-w-0 max-w-full">
                  {row.key === 'goal' ? (
                    <Clamped text={row.lines.join('\n')} />
                  ) : (
                    <Lines items={row.lines} />
                  )}
                </div>
                {change ? (
                  <Badge tone="pending">
                    <Trans>Changed</Trans>
                  </Badge>
                ) : null}
              </div>
              {change ? <Was text={change.was} /> : null}
              {extra[row.key]}
            </Fact>
            {row.key === 'goal' ? start : null}
          </Fragment>
        );
      }),
      ...removed.map(([key, change]) => (
        <Fact key={key} label={change.label}>
          <div className="flex flex-wrap items-center gap-2">
            <Trans>Nothing</Trans>{' '}
            <Badge tone="pending">
              <Trans>Changed</Trans>
            </Badge>
          </div>
          <Was text={change.was} />
        </Fact>
      )),
    ];
  };
  const does = group('does');
  return (
    <>
      {does.length ? <Group title={t`What it does`}>{does}</Group> : null}
      <Group title={t({ message: 'What it can do', context: 'Job capabilities' })}>
        {group('can')}
      </Group>
    </>
  );
}

function Was({ text }: { text: string }) {
  return (
    <p dir="auto" className="text-[13px] line-through wrap-anywhere">
      <Trans>Was:</Trans> {text}
    </p>
  );
}

/** A plan's code, closed until asked for. Agent view only: the groups above it say what it does. */
export function PlanCode({ source }: { source: string | null | undefined }) {
  const agentView = useAgentView();
  if (!source || !agentView) return null;
  return (
    <details className="group border-t border-border pt-3 text-sm">
      <summary className="flex cursor-pointer list-none items-center justify-between font-medium focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        <Trans>Plan code</Trans>
        <ChevronDown size={16} aria-hidden className="shrink-0 group-open:rotate-180" />
      </summary>
      <pre
        dir="ltr"
        className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap text-xs wrap-anywhere"
      >
        <code>{source}</code>
      </pre>
    </details>
  );
}
