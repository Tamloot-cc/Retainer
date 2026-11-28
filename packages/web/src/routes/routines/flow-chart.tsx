import type { RoutineDraft } from '@retainer/shared';
import { ArrowDown } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { layoutFlow, roundedPath } from '../../ui/diagram-layout.js';
import { type FlowStep, routineFlowStart } from './routine-flow.js';

const TITLES = {
  read: 'Read',
  write: 'Write',
  tool: 'Tool',
  model: 'Model',
  decision: 'Decision',
  end: 'End',
};
const NODE = 'rounded-md border border-border px-2 py-1.5 [overflow-wrap:anywhere]';

export function FlowChart({ draft, flow }: { draft: RoutineDraft; flow: FlowStep[] }) {
  const start = routineFlowStart(draft);
  const hasStart = !!start;
  const arrow = useId();
  const body = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = body.current;
    if (!hasStart || !element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasStart]);
  const layout = useMemo(
    () =>
      layoutFlow(
        flow.map(({ id, label }) => ({
          id,
          width: 120,
          height: label.length <= 12 ? 52 : label.length <= 24 ? 68 : label.length <= 32 ? 80 : 144,
        })),
        flow.flatMap((step) => step.next.map((link) => ({ ...link, from: step.id }))),
      ),
    [flow],
  );
  const names = new Map(flow.map((step) => [step.id, step]));
  // A wide graph reads as connected steps on a narrow card, at the same text size.
  const graphicFits = layout.width <= width;
  if (!start) return null;

  return (
    <section aria-label="Routine flow" className="flex min-w-0 flex-col gap-2">
      <h4 className="text-xs font-medium">Routine flow</h4>
      <div className="flex min-w-0 flex-col items-center rounded-lg border border-border p-2">
        <h5 className="mb-2 text-xs font-medium">In Retainer’s words</h5>
        {start.map(({ kind, label }) => (
          <div key={kind} className="flex w-full max-w-xs flex-col items-center">
            <div className={`${NODE} w-full bg-muted text-center text-xs`}>
              <div className="font-medium text-muted-foreground">{kind}</div>
              <div>{label}</div>
            </div>
            <ArrowDown aria-hidden className="my-0.5 size-4 text-muted-foreground" />
          </div>
        ))}
        <div ref={body} className="w-full">
          <h5 className="mb-1 text-center text-xs font-medium">Written by the agent</h5>
          {graphicFits ? (
            <div
              aria-hidden="true"
              className="relative mx-auto"
              style={{ width: layout.width, height: layout.height }}
            >
              <svg
                aria-hidden
                className="absolute inset-0 text-muted-foreground"
                width={layout.width}
                height={layout.height}
              >
                <defs>
                  <marker
                    id={arrow}
                    markerWidth="7"
                    markerHeight="7"
                    refX="6"
                    refY="3"
                    orient="auto"
                  >
                    <path d="M0 0 L6 3 L0 6 Z" fill="currentColor" />
                  </marker>
                </defs>
                {layout.links.map(({ from, to, points }) => (
                  <path
                    key={`${from}:${to}`}
                    d={roundedPath(points)}
                    fill="none"
                    stroke="currentColor"
                    markerEnd={`url(#${arrow})`}
                  />
                ))}
              </svg>
              {layout.links.map(({ from, to, label, x, y }) =>
                label ? (
                  <span
                    key={`${from}:${to}`}
                    className="absolute -translate-1/2 bg-background px-1 text-xs text-muted-foreground"
                    style={{ left: x, top: y }}
                  >
                    {label}
                  </span>
                ) : null,
              )}
              {layout.boxes.map(({ id, x, y, width, height }) => {
                const step = names.get(id);
                if (!step) return null;
                return (
                  <div
                    key={id}
                    className={`${NODE} absolute flex flex-col justify-center gap-0.5 bg-background text-center text-xs`}
                    style={{ left: x, top: y, width, height }}
                  >
                    <div className="font-medium text-muted-foreground">{TITLES[step.kind]}</div>
                    <div>{step.label}</div>
                  </div>
                );
              })}
            </div>
          ) : null}
          <ol
            aria-label="Routine steps"
            className={`mx-auto flex max-w-xs list-decimal flex-col gap-2 pl-6 text-xs ${graphicFits ? 'sr-only' : ''}`}
          >
            {flow.map((step) => (
              <li key={step.id} className={NODE}>
                <div className="font-medium text-muted-foreground">{TITLES[step.kind]}</div>
                <div>{step.label}</div>
                {step.next.map(({ to, label }) => (
                  <div key={to} className="mt-1 text-muted-foreground">
                    {label ? `${label} → ` : 'Next → '}
                    {names.get(to)?.label}
                  </div>
                ))}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
