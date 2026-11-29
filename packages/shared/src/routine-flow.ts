import { z } from 'zod';

const KINDS = ['read', 'write', 'tool', 'model', 'decision', 'end'] as const;
const ID = /^[a-zA-Z0-9_-]{1,32}$/;

export type RoutineFlowLink = { to: string; label?: string };
export type RoutineFlowStep = {
  id: string;
  kind: (typeof KINDS)[number];
  label: string;
  next: RoutineFlowLink[];
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function shortLabel(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return;
  const label = value.trim();
  if (label && label.length <= max) return label;
}

/** A small, rooted DAG. Invalid diagrams are omitted independently of the draft. */
export function parseRoutineFlow(value: unknown): RoutineFlowStep[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 12) return;
  const steps = new Map<string, RoutineFlowStep>();
  for (const step of value) {
    if (!isObject(step)) return;
    const { id, kind, next } = step;
    const validKind = KINDS.find((candidate) => candidate === kind);
    const label = shortLabel(step.label, 56);
    if (typeof id !== 'string' || !ID.test(id) || steps.has(id) || !validKind || !label) return;
    if (!Array.isArray(next) || next.length >= value.length) return;
    if (kind === 'decision' ? next.length < 2 : next.length !== (kind === 'end' ? 0 : 1)) return;
    const links: RoutineFlowLink[] = [];
    for (const link of next) {
      if (!isObject(link) || typeof link.to !== 'string') return;
      const to = link.to;
      if (links.some((previous) => previous.to === to)) return;
      // Only a decision's links carry labels, and each one is distinct.
      const branch = kind === 'decision' ? shortLabel(link.label, 20) : undefined;
      if (
        kind === 'decision'
          ? !branch || links.some((previous) => previous.label === branch)
          : link.label !== undefined
      )
        return;
      links.push(branch ? { to, label: branch } : { to });
    }
    steps.set(id, { id, kind: validKind, label, next: links });
  }

  const active = new Set<string>();
  const ordered = new Set<RoutineFlowStep>();
  function visit(id: string | undefined): boolean {
    const step = id === undefined ? undefined : steps.get(id);
    if (!step || active.has(step.id)) return false;
    if (ordered.has(step)) return true;
    active.add(step.id);
    // Reverse postorder keeps the entry first and preserves branch order
    // where possible when the paths join again.
    for (const link of step.next.toReversed()) {
      if (!visit(link.to)) return false;
    }
    active.delete(step.id);
    ordered.add(step);
    return true;
  }
  if (visit(steps.keys().next().value) && ordered.size === steps.size) {
    return [...ordered].reverse();
  }
}

/**
 * A flow chart as a builder sends it, parsed into entry-first order; a chart
 * that breaks the rules above is refused with one message.
 */
export const routineFlowSchema = z
  .array(z.unknown())
  .transform((value, ctx) => {
    const flow = parseRoutineFlow(value);
    if (flow) return flow;
    ctx.addIssue({
      code: 'custom',
      message:
        'flow is not a valid chart: 1 to 12 steps, the entry first, every step reachable and no cycles (see the routines guide)',
    });
    return z.NEVER;
  })
  .describe(
    'Your flow chart of the code, shown with the routine: steps { id, kind (read, write, tool, model, decision or end), label, next }, as the routines guide describes.',
  );
