/** The first day of the week where the viewer is (0 Sunday … 6 Saturday). */
export function weekStartsOn(locale = navigator.language): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  try {
    // `getWeekInfo()` in current browsers, the `weekInfo` getter in older ones.
    const loc = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    // `firstDay` counts Monday as 1 and Sunday as 7.
    if (info) return (info.firstDay % 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  } catch {
    /* An unknown locale falls back to Sunday. */
  }
  return 0;
}
