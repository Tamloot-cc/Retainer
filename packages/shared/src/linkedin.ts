/**
 * LinkedIn conversation sync (docs/specs/companion-linkedin-sync.md): the
 * profile canonicalizer that Companion and Retainer share, and the snapshot
 * wire contract.
 */

/** Unicode letters, marks and decimal digits, plus hyphen and underscore. */
const SLUG = /^[\p{L}\p{M}\p{Nd}_-]+$/u;

/**
 * An opaque LinkedIn member ID (`/in/ACoAA…`), tested on the decoded slug
 * before any case folding. These IDs are case-sensitive: two that differ
 * only by case are different people, so they keep their exact case. This
 * pattern is the contract with Companion; change it in both repos together.
 */
export const LINKEDIN_OPAQUE_ID = /^ACoAA[A-Za-z0-9_-]{20,}$/;

export type LinkedInProfile = {
  /**
   * The `linkedin` record identifier: an opaque member ID exactly as given,
   * otherwise the vanity handle decoded, NFC-normalized and lowercased.
   */
  slug: string;
  /** `https://www.linkedin.com/in/<slug>`, canonically percent-encoded. */
  url: string;
};

/**
 * The canonical profile behind a LinkedIn `/in/` URL, or null. Browser and
 * stored URLs go through this same function. Any `linkedin.com` host or
 * subdomain is accepted, with no credentials or explicit port; query and
 * fragment are ignored. Stored values often omit the scheme or use http, so
 * both are read as the same profile. Vanity handles compare without case;
 * opaque member IDs ({@link LINKEDIN_OPAQUE_ID}) compare exactly.
 */
export function canonicalLinkedInProfile(raw: string): LinkedInProfile | null {
  const input = raw.trim();
  if (!input) return null;
  let url: URL;
  try {
    url = new URL(
      input.startsWith('//')
        ? `https:${input}`
        : /^[a-z][a-z0-9+.-]*:/i.test(input)
          ? input
          : `https://${input}`,
    );
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    (host !== 'linkedin.com' && !host.endsWith('.linkedin.com'))
  )
    return null;
  const encoded = /^\/in\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  if (!encoded) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  const slug = LINKEDIN_OPAQUE_ID.test(decoded) ? decoded : decoded.normalize('NFC').toLowerCase();
  if (!SLUG.test(slug)) return null;
  return { slug, url: `https://www.linkedin.com/in/${encodeURIComponent(slug)}` };
}

/** Limits of one snapshot request (spec §3). */
export const LINKEDIN_SNAPSHOT_LIMITS = {
  rows: 100,
  /** UTF-16 code units, as JavaScript counts string length. */
  rowText: 8_000,
  requestBytes: 1_048_576,
} as const;

export type LinkedInSnapshotRow = {
  text: string;
  sender?: string;
  /** Displayed day and time, as LinkedIn showed them. Presentation only. */
  displayedAt?: string;
  /** An exact source timestamp with an offset. */
  occurredAt?: string;
  /** Resolved from the displayed date and time in a known zone; not exact. */
  approximateOccurredAt?: string;
};

export type LinkedInSnapshotRequest = {
  threadId: string;
  profileUrl: string;
  captureId: string;
  expectedRevisionId: string | null;
  messages: LinkedInSnapshotRow[];
  truncated?: boolean;
};

export type LinkedInSkipReason = 'truncated' | 'unresolved_overlap' | 'transcript_limit';

export type LinkedInContactResult =
  | { matched: false }
  | { matched: true; revisionId: string | null };

export type LinkedInSnapshotResult =
  | { matched: false }
  | { matched: true; revisionId: string; eventId: string; created: boolean }
  | { matched: true; skipped: LinkedInSkipReason };

/** What `GET /v1/recorder/me` advertises when the server takes thread snapshots. */
export const LINKEDIN_SYNC_MODE = 'thread-snapshot';
