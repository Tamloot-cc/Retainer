// `blockLayout` is ported from CalendarKit Pro's src/components/EventBlock.tsx
// (https://github.com/Zesor/calendarkit-pro, commit a7794fa).
// Copyright (c) 2024 Zesor, MIT License; see packages/web/THIRD_PARTY.md.

export type BlockLayout = {
  /** xs: the title on one line; sm: "Title · 9:00" on one line; lg: title lines, then the range. */
  size: 'xs' | 'sm' | 'lg';
  narrow: boolean;
  showTime: boolean;
  titleLines: 1 | 2 | 3 | 4;
};

/**
 * How much a timed card shows, from its rendered size in pixels. A card
 * narrower than 92 px drops the time so the title keeps the room.
 */
export function blockLayout(height: number, width?: number): BlockLayout {
  const size = height < 22 ? 'xs' : height < 44 ? 'sm' : 'lg';
  const narrow = width !== undefined && width < 92;
  const lines = Math.max(1, Math.floor((height - 10) / 16) - (narrow ? 0 : 1));
  return {
    size,
    narrow,
    showTime: size !== 'xs' && !narrow,
    titleLines: Math.min(lines, narrow ? 4 : 3) as BlockLayout['titleLines'],
  };
}
