import { type RoutineFlowStep, type RoutineManifest, routineFactsStart } from '@retainer/shared';
import { ArrowDown } from 'lucide-react';
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { layoutFlow, roundedPath } from '../../ui/diagram-layout.js';

function Node({
  title,
  label,
  className = '',
  style,
  children,
}: {
  title: string;
  label: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}) {
  return (
    <div
      className={`rounded-md border border-border px-2 py-1.5 text-xs [overflow-wrap:anywhere] ${className}`}
      style={style}
    >
      <div className="font-medium text-muted-foreground capitalize">{title}</div>
      <div>{label}</div>
      {children}
    </div>
  );
}

/** Whether the facts include the trigger (and condition, if any) a chart starts from. */
export const hasFlowStart = (version: { manifest: RoutineManifest; facts: string[] }) =>
  !!routineFactsStart(version.manifest, version.facts);

/**
 * The trigger and condition in Retainer's words, then the agent's steps. The
 * caller frames and titles it; it draws nothing unless `hasFlowStart`.
 */
export function FlowChart({
  manifest,
  facts,
  flow,
}: {
  manifest: RoutineManifest;
  facts: string[];
  flow: RoutineFlowStep[];
}) {
  const start = routineFactsStart(manifest, facts) ?? [];
  const arrow = useId();
  const body = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = body.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const layout = useMemo(
    () =>
      layoutFlow(
        flow.map((step) => ({
          ...step,
          width: 116,
          height:
            step.label.length <= 12
              ? 52
              : step.label.length <= 24
                ? 68
                : step.label.length <= 32
                  ? 80
                  : 144,
        })),
        flow.flatMap((step) => step.next.map((link) => ({ ...link, from: step.id }))),
      ),
    [flow],
  );
  // A wide graph reads as connected steps on a narrow card, at the same text size.
  const graphicFits = layout.width <= width;

  return (
    <section aria-label="Routine flow" className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-col items-center">
        <h5 className="mb-2 text-xs font-medium">In Retainer’s words</h5>
        {start.map(({ kind, label }) => (
          <div key={kind} className="flex w-full max-w-xs flex-col items-center">
            <Node title={kind} label={label} className="w-full bg-muted text-center" />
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
              {layout.boxes.map(({ id, kind, label, x, y, width, height }) => (
                <Node
                  key={id}
                  title={kind}
                  label={label}
                  className="absolute flex flex-col justify-center gap-0.5 bg-background text-center"
                  style={{ left: x, top: y, width, height }}
                />
              ))}
            </div>
          ) : null}
          <ol
            aria-label="Routine steps"
            className={`mx-auto flex max-w-xs list-decimal flex-col gap-2 pl-6 text-xs ${graphicFits ? 'sr-only' : ''}`}
          >
            {flow.map((step) => (
              <li key={step.id}>
                <Node title={step.kind} label={step.label}>
                  {step.next.map(({ to, label }) => (
                    <div key={to} className="mt-1 text-muted-foreground">
                      {label ? `${label} → ` : 'Next → '}
                      {flow.find((target) => target.id === to)?.label}
                    </div>
                  ))}
                </Node>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
