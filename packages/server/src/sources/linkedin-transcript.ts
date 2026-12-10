import type { LinkedInSnapshotRow } from '@retainer/shared';

/**
 * The deterministic transcript rules of LinkedIn conversation sync
 * (companion-linkedin-sync.md §§3–4): how rows compare, how an observed
 * window aligns with the stored transcript, and how a delta renders.
 */

/** How a delta event's time was known. */
export type TimeQuality = 'exact' | 'approximate' | 'observed';

/** A row as stored with its delta: what Companion sent, plus when Retainer first saw it. */
export type StoredRow = LinkedInSnapshotRow & { observedAt: string };

/** Line endings and Unicode normalized, so the same message compares equal across captures. */
function normalizeText(text: string) {
  return text.replace(/\r\n?/g, '\n').normalize('NFC');
}

/**
 * What identifies a row when windows are compared: its text, sender,
 * direction (always unknown in v1) and exact source time. Displayed labels,
 * approximate times and observation time never count.
 */
export function rowKey(row: LinkedInSnapshotRow): string {
  return JSON.stringify([
    normalizeText(row.text),
    row.sender === undefined ? null : normalizeText(row.sender),
    'unknown',
    row.occurredAt === undefined ? null : new Date(row.occurredAt).toISOString(),
  ]);
}

export type Alignment =
  | { kind: 'contained' }
  | { kind: 'extend'; prefix: number; suffix: number }
  | { kind: 'unresolved' };

/**
 * Aligns an observed window with the stored transcript. A window already
 * inside the transcript is `contained`. Otherwise it may extend one or both
 * ends: every overlapping row must agree, the overlap must hold two distinct
 * rows or one with an exact source time, and exactly one placement may
 * qualify. Anything else is `unresolved`, so repeated or edited messages
 * never guess where they belong.
 */
export function alignWindow(
  stored: readonly string[],
  incoming: readonly string[],
  exact: readonly boolean[],
): Alignment {
  const m = stored.length;
  const n = incoming.length;
  // An empty transcript takes the whole window as its first delta.
  if (m === 0) return { kind: 'extend', prefix: 0, suffix: n };
  for (let start = 0; start + n <= m; start++) {
    if (incoming.every((key, i) => key === stored[start + i])) return { kind: 'contained' };
  }
  const found: { prefix: number; suffix: number }[] = [];
  // incoming[i] sits at stored[i + offset]; the window overlaps the transcript
  // and reaches past at least one end.
  for (let offset = 1 - n; offset <= m - 1; offset++) {
    const prefix = Math.max(0, -offset);
    const suffix = Math.max(0, offset + n - m);
    if (prefix === 0 && suffix === 0) continue;
    const from = Math.max(0, offset);
    const to = Math.min(m, offset + n);
    let agrees = true;
    const distinct = new Set<string>();
    let timed = false;
    for (let s = from; s < to; s++) {
      const i = s - offset;
      if (incoming[i] !== stored[s]) {
        agrees = false;
        break;
      }
      distinct.add(incoming[i] as string);
      timed ||= exact[i] === true;
    }
    if (agrees && (distinct.size >= 2 || timed)) found.push({ prefix, suffix });
  }
  const [only] = found;
  return found.length === 1 && only ? { kind: 'extend', ...only } : { kind: 'unresolved' };
}

/**
 * The plain text of one delta: per row, a header line with the sender (or
 * "Unknown sender") and the displayed time when known, then the verbatim
 * text; rows separated by a blank line.
 */
export function renderDelta(rows: readonly LinkedInSnapshotRow[]): string {
  return rows
    .map((row) => {
      const header = [row.sender ?? 'Unknown sender', row.displayedAt].filter(Boolean).join(' · ');
      return `${header}\n${row.text}`;
    })
    .join('\n\n');
}

/**
 * When a delta happened: the last row's exact time, else its approximate
 * time, else when Retainer first observed it. A time ahead of the server
 * clock (a skewed client) is held at the observation time.
 */
export function deltaTime(rows: readonly StoredRow[]): {
  occurredAt: string;
  quality: TimeQuality;
} {
  const last = rows.at(-1);
  if (!last) throw new Error('A LinkedIn delta has no rows');
  const observed = last.observedAt;
  const pick = (value: string | undefined) =>
    value && new Date(value) <= new Date(observed) ? new Date(value).toISOString() : undefined;
  const exact = pick(last.occurredAt);
  if (exact) return { occurredAt: exact, quality: 'exact' };
  const approximate = pick(last.approximateOccurredAt);
  if (approximate) return { occurredAt: approximate, quality: 'approximate' };
  return { occurredAt: observed, quality: 'observed' };
}
