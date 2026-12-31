const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
});

/** Read both clock formats. An explicit AM or PM always wins over a bare time. */
export function mentionsTime(text: string, when: string) {
  if (!when) return false;
  const expected = clock.format(Date.parse(when));
  for (const match of text.matchAll(
    /\b([01]?\d|2[0-3])(?::([0-5]\d))?(?:[ \u00a0\u202f]*([ap])\.?m\.?)?(?![\w:])/gi,
  )) {
    const [, hour, minute, meridiem] = match;
    if (!meridiem && (hour?.length !== 2 || !minute)) continue;
    let value = Number(hour);
    if (meridiem) {
      if (value === 0 || value > 12) continue;
      value = (value % 12) + (meridiem.toLowerCase() === 'p' ? 12 : 0);
    }
    if (`${String(value).padStart(2, '0')}:${minute ?? '00'}` === expected) return true;
  }
  return false;
}
