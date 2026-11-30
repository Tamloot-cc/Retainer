import type { RoutineTrigger } from '@retainer/shared';
import { Clock, GitFork, type LucideIcon, Play, Workflow, Zap } from 'lucide-react';
import { cn } from '../../ui/core.js';

const triggers = {
  record: { Icon: Zap, color: 'violet' },
  schedule: { Icon: Clock, color: 'blue' },
  manual: { Icon: Play, color: 'amber' },
  enrollment: { Icon: GitFork, color: 'teal' },
} satisfies Record<RoutineTrigger['kind'], { Icon: LucideIcon; color: string }>;

export function RoutineTriggerIcon({
  kind,
  large = false,
}: {
  kind?: RoutineTrigger['kind'];
  large?: boolean;
}) {
  const trigger = kind ? triggers[kind] : undefined;
  const Icon = trigger?.Icon ?? Workflow;
  return (
    <span
      aria-hidden
      data-routine-trigger={kind ?? 'unknown'}
      data-color={trigger?.color}
      className={cn(
        'grid shrink-0 place-items-center rounded-lg',
        trigger ? 'category-tag' : 'bg-muted text-muted-foreground',
        large ? 'size-11' : 'size-9',
      )}
    >
      <Icon size={large ? 28 : 22} />
    </span>
  );
}
