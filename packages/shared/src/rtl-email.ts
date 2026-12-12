const rtlLetter =
  /[\p{Script_Extensions=Hebrew}\p{Script_Extensions=Arabic}\p{Script_Extensions=Syriac}\p{Script_Extensions=Thaana}]/u;

/** A line's direction, from its first letter; none without one, such as a phone number. */
function lineDirection(line: string) {
  const letter = /\p{L}/u.exec(line)?.[0];
  return letter && (rtlLetter.test(letter) ? 'rtl' : 'ltr');
}

/**
 * A plain-text email body as HTML when any line reads right to left, such as Hebrew: plain
 * text cannot say so, and mail apps show it left-aligned. Each line takes its
 * own direction, and a line without letters the message's.
 */
export function rtlEmailHtml(body: string): string | undefined {
  const lines = body.split(/\r?\n/);
  const directions = lines.map(lineDirection);
  if (!directions.includes('rtl')) return undefined;
  const messageDirection = directions.find((direction) => direction !== undefined);
  const escapeHtml = (line: string) =>
    line.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const html = lines.map((line, index) => {
    const direction = directions[index] ?? messageDirection;
    return `<div dir="${direction}">${escapeHtml(line) || '<br>'}</div>`;
  });
  return `<div dir="${messageDirection}" style="white-space:pre-wrap">${html.join('')}</div>`;
}
