import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Bot, Code, Eye, LayoutDashboard, type LucideIcon } from 'lucide-react';
import { createContext } from 'react';

/**
 * The levels of the View control (agent view spec §3), each adding to the one
 * before: Simple, Standard, Developer, then Agent.
 */
export const VIEW_LEVELS = ['simple', 'off', 'developer', 'agent'] as const;
export type ViewLevel = (typeof VIEW_LEVELS)[number];
export const VIEW_LABELS: Record<ViewLevel, MessageDescriptor> = {
  simple: msg`Simple`,
  off: msg`Standard`,
  developer: msg`Developer`,
  agent: msg`Agent`,
};
export const VIEW_NAMES = {
  simple: msg`Simple view`,
  off: msg`Standard view`,
  developer: msg`Developer view`,
  agent: msg`Agent view`,
};
export const VIEW_ICONS: Record<ViewLevel, LucideIcon> = {
  simple: LayoutDashboard,
  off: Eye,
  developer: Code,
  agent: Bot,
};
/** The level after `level`, back to Simple after Agent: what the shortcut steps through. */
export const nextViewLevel = (level: ViewLevel): ViewLevel =>
  VIEW_LEVELS[(VIEW_LEVELS.indexOf(level) + 1) % VIEW_LEVELS.length] ?? 'simple';
/** The keyboard shortcut that steps to the next level, as shown beside the control. */
export const MODIFIER =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform) ? '⌘' : 'Ctrl+';
export const VIEW_SHORTCUT = `${MODIFIER}.`;
/** `value` as a level, or undefined when it names none. */
export const asViewLevel = (value: string | null | undefined): ViewLevel | undefined =>
  VIEW_LEVELS.find((level) => level === value);

/** Presentation predicates shared by the shell and individual pages. */
export const isSimple = (level: ViewLevel): boolean => level === 'simple';
export const isDeveloper = (level: ViewLevel): boolean =>
  level === 'developer' || level === 'agent';

/** The level in force and how to change it; provided once at the app's root. */
export const DeveloperContext = createContext<{
  level: ViewLevel;
  set: (level: ViewLevel) => void;
}>({ level: 'off', set: () => {} });
