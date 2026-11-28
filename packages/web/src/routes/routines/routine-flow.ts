import type { RoutineDraft } from '@retainer/shared';

const KINDS = ['read', 'write', 'tool', 'model', 'decision', 'end'] as const;
const ID = /^[a-zA-Z0-9_-]{1,32}$/;

type FlowLink = { to: string; label?: string };
export type FlowStep = {
  id: string;
  kind: (typeof KINDS)[number];
  label: string;
  next: FlowLink[];
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function shortLabel(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return;
  const label = value.trim();
  if (label && label.length <= max) return label;
}

/** A small, rooted DAG. Invalid diagrams are omitted independently of the draft. */
export function parseRoutineFlow(value: unknown): FlowStep[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 12) return;
  const steps = new Map<string, FlowStep>();
  for (const step of value) {
    if (!isObject(step)) return;
    const { id, kind, next } = step;
    const validKind = KINDS.find((candidate) => candidate === kind);
    const label = shortLabel(step.label, 56);
    if (typeof id !== 'string' || !ID.test(id) || steps.has(id) || !validKind || !label) return;
    if (!Array.isArray(next) || next.length >= value.length) return;
    if (kind === 'decision' ? next.length < 2 : next.length !== (kind === 'end' ? 0 : 1)) return;
    const links: FlowLink[] = [];
    for (const link of next) {
      if (!isObject(link) || typeof link.to !== 'string') return;
      const to = link.to;
      if (links.some((previous) => previous.to === to)) return;
      const branch = shortLabel(link.label, 20);
      if (kind === 'decision') {
        if (!branch || links.some((previous) => previous.label === branch)) return;
        links.push({ to, label: branch });
      } else {
        if (link.label !== undefined) return;
        links.push({ to });
      }
    }
    steps.set(id, { id, kind: validKind, label, next: links });
  }

  const active = new Set<string>();
  const ordered = new Set<FlowStep>();
  function visit(id: unknown): boolean {
    const step = typeof id === 'string' ? steps.get(id) : undefined;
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

/** routineFacts emits the trigger first and the manifest condition next, when present. */
export function routineFlowStart({ manifest, facts }: Pick<RoutineDraft, 'manifest' | 'facts'>) {
  const [trigger, condition] = facts;
  if (!trigger || (manifest.if && !condition)) return;
  return [
    { kind: 'Trigger', label: trigger },
    ...(manifest.if && condition ? [{ kind: 'Condition', label: condition }] : []),
  ];
}
