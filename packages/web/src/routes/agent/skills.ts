import {
  AudioLines,
  ChartNoAxesCombined,
  ListFilter,
  type LucideIcon,
  Workflow,
} from 'lucide-react';
import type { StarterKind } from './chats-search.js';

type ChatSkill = {
  command: string;
  label: string;
  description: string;
  placeholder: string;
  instruction: string;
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
  job: {
    command: '/job',
    label: 'Job',
    description: 'Hand off one-time or recurring work',
    placeholder: 'Describe what you want done…',
    instruction: 'Help me prepare a job for review using the jobs guide.',
    icon: Workflow,
  },
  voice_agent: {
    command: '/voice-agent',
    label: 'Voice agent',
    description: 'Build an agent that talks to customers',
    placeholder: 'Describe a voice agent…',
    instruction: 'Help me build a voice agent using the voice agents guide.',
    icon: AudioLines,
  },
};

export type SkillSelection = {
  kind: StarterKind;
  object?: { name: string; label: string };
};

export function skillMessage(skill: SkillSelection, text: string): string {
  const instruction = CHAT_SKILLS[skill.kind].instruction;
  const object = skill.object ? ` Use the ${JSON.stringify(skill.object.name)} record type.` : '';
  return `${text}\n\n${instruction}${object}`;
}
