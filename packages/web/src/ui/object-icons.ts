import {
  Box,
  BriefcaseBusiness,
  Building2,
  CalendarDays,
  CircleCheck,
  Eye,
  FileSignature,
  FileText,
  FolderKanban,
  Handshake,
  House,
  type LucideIcon,
  MessageSquareDot,
  MessageSquareMore,
  MessageSquareQuote,
  MessageSquareText,
  MessagesSquare,
  SquarePen,
  UserRound,
} from 'lucide-react';

/** Icons for the objects the built-in templates define; any other object gets a box. */
const OBJECT_ICONS = {
  person: 'UserRound',
  company: 'Building2',
  deal: 'Handshake',
  task: 'CircleCheck',
  project: 'FolderKanban',
  property: 'House',
  viewing: 'Eye',
  job: 'BriefcaseBusiness',
  application: 'FileText',
  proposal: 'FileSignature',
  appointment: 'CalendarDays',
  calendarEntry: 'CalendarDays',
} as const;
/**
 * Event types draw from one family (squared speech marks), so Activity reads
 * apart from Records at a glance; any other event type gets the plain one.
 */
const EVENT_ICONS = {
  conversation: 'MessagesSquare',
  note: 'SquarePen',
  meeting: 'MessageSquareMore',
  call: 'MessageSquareDot',
  email: 'MessageSquareText',
  message: 'MessageSquareText',
} as const;
const EVENT_ICON = 'MessageSquareQuote';
const DEFAULT_ICON = 'Box';

export type ObjectIconName =
  | (typeof OBJECT_ICONS)[keyof typeof OBJECT_ICONS]
  | (typeof EVENT_ICONS)[keyof typeof EVENT_ICONS]
  | typeof EVENT_ICON
  | typeof DEFAULT_ICON;

const STATIC_ICONS: Record<ObjectIconName, LucideIcon> = {
  Box,
  BriefcaseBusiness,
  Building2,
  CalendarDays,
  CircleCheck,
  Eye,
  FileSignature,
  FileText,
  FolderKanban,
  Handshake,
  House,
  MessageSquareDot,
  MessageSquareMore,
  MessageSquareQuote,
  MessageSquareText,
  MessagesSquare,
  SquarePen,
  UserRound,
};

/** The icon for an object or event type, by its singular API name and class. */
export function objectIconName(
  name: string,
  objectClass: 'entity' | 'event' | 'calendar' = 'entity',
): ObjectIconName {
  if (objectClass === 'event') {
    return Object.hasOwn(EVENT_ICONS, name)
      ? EVENT_ICONS[name as keyof typeof EVENT_ICONS]
      : EVENT_ICON;
  }
  return Object.hasOwn(OBJECT_ICONS, name)
    ? OBJECT_ICONS[name as keyof typeof OBJECT_ICONS]
    : DEFAULT_ICON;
}

export function objectIcon(
  name: string,
  objectClass?: 'entity' | 'event' | 'calendar',
): LucideIcon {
  return STATIC_ICONS[objectIconName(name, objectClass)];
}
