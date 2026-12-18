import { ChartNoAxesCombined, ListFilter, type LucideIcon, Workflow } from 'lucide-react';
import type { StarterKind } from './chats-search.js';

type ChatSkill = {
  command: string;
  label: string;
  description: string;
  placeholder: string;
  /** Sent after the person's words. Without one, their words are the whole message. */
  instruction?: string;
  icon: LucideIcon;
};

export const CHAT_SKILLS: Record<StarterKind, ChatSkill> = {
  dashboard: {
    command: '/dashboard',
    label: 'Dashboard',
    description: 'Build a dashboard from workspace data',
    placeholder: 'Describe a dashboard…',
    instruction: 'Help me build a dashboard using the dashboards guide.',
    icon: ChartNoAxesCombined,
  },
  view: {
    command: '/view',
    label: 'View',
    description: 'Filter, sort or group records',
    placeholder: 'Describe a view…',
    instruction: 'Help me build a saved view using the views guide.',
    icon: ListFilter,
  },
  automation: {
    command: '/automation',
    label: 'Automation',
    description: 'Hand off work or set up incoming calls',
    placeholder: 'Describe what you want done…',
    icon: Workflow,
  },
};

export type SkillSelection = {
  kind: StarterKind;
  object?: { name: string; label: string };
};

export function skillMessage(skill: SkillSelection, text: string): string {
  const instruction = CHAT_SKILLS[skill.kind].instruction;
  if (!instruction) return text;
  const object = skill.object ? ` Use the ${JSON.stringify(skill.object.name)} record type.` : '';
  return `${text}\n\n${instruction}${object}`;
}
