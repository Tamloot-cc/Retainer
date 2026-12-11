export const CATEGORY_COLORS = ['forest', 'teal', 'coral', 'sage', 'amber', 'olive'] as const;
export type CategoryColor = (typeof CATEGORY_COLORS)[number];

/** Every hue in the palette, including blue and violet, which hashed categories never take. */
export type PaletteColor = CategoryColor | 'blue' | 'violet';

/**
 * Calendar colours in the order they are handed out: the first four are easy
 * to tell apart side by side. The member's own calendar takes the first
 * (calendar-display spec §6).
 */
export const CALENDAR_COLORS = [
  'blue',
  'coral',
  'teal',
  'violet',
  'amber',
  'olive',
  'forest',
  'sage',
] as const satisfies readonly PaletteColor[];
export type CalendarColor = (typeof CALENDAR_COLORS)[number];

/** A stable number for an identity, so its colour doesn't depend on order. */
export function identityHash(identity: string) {
  let hash = 0;
  for (const character of identity)
    hash = (Math.imul(hash, 31) + (character.codePointAt(0) ?? 0)) >>> 0;
  return hash;
}

/** Color follows identity rather than display labels or position in a list. */
export function categoryColor(identity: string): CategoryColor {
  return CATEGORY_COLORS[identityHash(identity) % CATEGORY_COLORS.length] ?? 'forest';
}

const OBJECT_COLORS: Record<string, CategoryColor> = {
  person: 'forest',
  company: 'teal',
  deal: 'coral',
  task: 'olive',
  project: 'sage',
};

export function objectColor(name: string): CategoryColor {
  return Object.hasOwn(OBJECT_COLORS, name)
    ? (OBJECT_COLORS[name] ?? 'forest')
    : categoryColor(name);
}
