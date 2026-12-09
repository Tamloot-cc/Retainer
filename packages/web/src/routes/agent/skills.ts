import {
  AudioLines,
  ChartNoAxesCombined,
  ListFilter,
  type LucideIcon,
  Play,
  Repeat,
  UsersRound,
  Workflow,
} from 'lucide-react';
import type { SkillKind } from './chats-search.js';

type ChatSkill = {
  command: string;
  label: string;
  description: string;
  placeholder: string;
  instruction: string;
  icon: LucideIcon;
};

export const CHAT_SKILLS: Record<SkillKind, ChatSkill> = {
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
  routine: {
    command: '/routine',
    label: 'Routine',
    description: 'Set up recurring or triggered work',
    placeholder: 'Describe a routine…',
    instruction: 'Help me build a routine using the routines guide.',
    icon: Repeat,
  },
  job: {
    command: '/job',
    label: 'Job',
    description: 'Hand off work that may take several steps',
    placeholder: 'Describe what you want done…',
    instruction: 'Help me prepare a job for review using the jobs guide.',
    icon: Workflow,
  },
  customer_agent: {
    command: '/customer-agent',
    label: 'Customer agent',
    description: 'Build an agent that talks to customers',
    placeholder: 'Describe a customer agent…',
    instruction: 'Help me build a customer agent using the customer agents guide.',
    icon: AudioLines,
  },
  run_routine: {
    command: '/run-routine',
    label: 'Run routine',
    description: 'Choose an approved manual routine',
    placeholder: 'Which records should it run on?',
    instruction: 'Prepare a manual routine run for me to review.',
    icon: Play,
  },
  enrollment: {
    command: '/enrollment',
    label: 'Enrollment',
    description: 'Add records to an approved routine',
    placeholder: 'Which records and routine should I use?',
    instruction: 'Help me prepare a routine enrollment for review using the routines guide.',
    icon: UsersRound,
  },
};

export type SkillSelection = {
  kind: SkillKind;
  object?: { name: string; label: string };
  routine?: { id: string; name: string };
};

export function skillMessage(skill: SkillSelection, text: string): string {
  const instruction = CHAT_SKILLS[skill.kind].instruction;
  const object = skill.object ? ` Use the ${JSON.stringify(skill.object.name)} record type.` : '';
  const routine = skill.routine
    ? ` Use ${JSON.stringify(skill.routine.name)} (routine ID: ${skill.routine.id}).`
    : '';
  return `${text}\n\n${instruction}${object}${routine}`;
}
