import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import {
  Bot,
  ChartNoAxesCombined,
  FileText,
  ListFilter,
  type LucideIcon,
  Workflow,
} from 'lucide-react';
import type { StarterKind } from './chats-search.js';

type ChatSkill = {
  command: string;
  label: MessageDescriptor;
  description: MessageDescriptor;
  placeholder: MessageDescriptor;
  /** Sent after the person's words. Without one, their words are the whole message. */
  instruction?: string;
  icon: LucideIcon;
};

export const CHAT_SKILLS: Record<StarterKind, ChatSkill> = {
  dashboard: {
    command: '/dashboard',
    label: msg`Dashboard`,
    description: msg`Build a dashboard from workspace data`,
    placeholder: msg`Describe a dashboard…`,
    instruction: 'Help me build a dashboard using the dashboards guide.',
    icon: ChartNoAxesCombined,
  },
  view: {
    command: '/view',
    label: msg`View`,
    description: msg`Filter, sort or group records`,
    placeholder: msg`Describe a view…`,
    instruction: 'Help me build a saved view using the views guide.',
    icon: ListFilter,
  },
  page: {
    command: '/page',
    label: msg`Page`,
    description: msg`Make a page to share by link`,
    placeholder: msg`Describe a page…`,
    instruction: 'Make me a page using the pages guide.',
    icon: FileText,
  },
  agent: {
    command: '/agent',
    label: msg`Agent`,
    description: msg`Build an agent that works on its own`,
    placeholder: msg`Describe what it should do…`,
    instruction: 'Help me build an agent using the agents guide.',
    icon: Bot,
  },
  automation: {
    command: '/automation',
    label: msg`Automation`,
    description: msg`Hand off work or set up incoming calls`,
    placeholder: msg`Describe what you want done…`,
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
