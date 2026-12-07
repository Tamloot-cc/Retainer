/** The same bounds apply to model output and to suggestions received by a client. */
export function suggestedReplies(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 3) return [];
  const replies = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length > 80 || /[\r\n\u2028\u2029]/u.test(entry))
      return [];
    const reply = entry.trim();
    if (!reply) return [];
    replies.push(reply);
  }
  return [...new Set(replies)];
}
