import {
  type AddressValue,
  canonicalLinkedInProfile,
  type EmailsValue,
  type FullNameValue,
  type LinksValue,
  normalizeEmail,
  type PhonesValue,
} from '@retainer/shared';
import { type CountryCode, parsePhoneNumberFromString } from 'libphonenumber-js';
import type { IdentifierKind } from '../db/schema.js';
import type { FieldState } from '../schema/types.js';

/**
 * Values derived from a record's field values in the same transaction that
 * writes them: identifiers (1.2), the label and the search text (5.1). One
 * function per concern, shared by writes and lookups so both normalize
 * the same way.
 */

export { normalizeEmail };

/** E.164 when the number parses; otherwise its digits, with a leading + kept. */
export function normalizePhone(raw: string, countryCode?: string): string {
  // "00" is the international dialing prefix in most countries.
  const number = raw.trim().replace(/^00(?=[1-9])/, '+');
  const parsed = parsePhoneNumberFromString(
    number,
    countryCode ? { defaultCountry: countryCode.toUpperCase() as CountryCode } : undefined,
  );
  if (parsed?.isPossible()) return parsed.number;
  const digits = number.replace(/[^\d]/g, '');
  return number.trim().startsWith('+') ? `+${digits}` : digits;
}

/** The last digits of a normalized number, the same with or without a country code. Null when too short to tell people apart. */
export function phoneTail(phone: string): string | null {
  const digits = phone.replace(/\D/g, '');
  return digits.length < 7 ? null : digits.slice(-7);
}

const withoutZeros = (digits: string) => digits.replace(/^0+/, '');

/** How a normalized number can be read: with its country code, and as dialed inside its country. */
function phoneReadings(phone: string) {
  const international = phone.startsWith('+');
  const digits = phone.replace(/\D/g, '');
  // A number saved without its plus sign may still start with a country code.
  const parsed = digits.startsWith('0') ? undefined : parsePhoneNumberFromString(`+${digits}`);
  const full = international || parsed?.isValid() ? digits : null;
  const national = full && parsed ? withoutZeros(parsed.nationalNumber) : null;
  return { international, full, national, local: international ? null : withoutZeros(digits) };
}

/**
 * Whether two normalized numbers are the same line when either may lack its
 * country code or plus sign: +972501234567, 972501234567 and 0501234567.
 * Two numbers that both have a country code must match in full.
 */
export function samePhone(a: string, b: string): boolean {
  if (a === b) return true;
  if (!phoneTail(a) || !phoneTail(b)) return false;
  const [x, y] = [phoneReadings(a), phoneReadings(b)];
  if (x.full && x.full === y.full) return true;
  if (x.international && y.international) return false;
  return (
    (!!x.local && (x.local === y.local || x.local === y.national)) ||
    (!!y.local && y.local === x.national)
  );
}

/** The host of a URL, lowercased and without a leading "www.". */
export function normalizeDomain(url: string): string | null {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
  try {
    const host = new URL(withScheme).hostname.toLowerCase();
    return host.replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

/** Shared services whose bare homepages do not identify their users. */
const SHARED_LINK_HOSTS = new Set([
  'linkedin.com',
  'facebook.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'github.com',
  'gitlab.com',
  'medium.com',
  'notion.so',
  'notion.site',
  'google.com',
  'docs.google.com',
  'drive.google.com',
  'linktr.ee',
]);

/**
 * Duplicate evidence only; lookup/search deliberately keep normalizeDomain.
 * Keep path case, non-default ports, query identities and fragments. Only
 * known tracking parameters are discarded; unknown parameters stay significant.
 */
export function duplicateUrlKey(raw: string): string | null {
  const input = raw.trim();
  if (!input) return null;
  try {
    const url = new URL(
      input.startsWith('//')
        ? `https:${input}`
        : /^[a-z][a-z0-9+.-]*:\/\//i.test(input)
          ? input
          : `https://${input}`,
    );
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname.replace(/^www\./, '');
    // URLSearchParams.delete() rewrites unrelated encodings (%20 -> +,
    // ~ -> %7E). Filter raw segments so an ignored tracker cannot change identity.
    const query = url.search
      .slice(1)
      .split('&')
      .filter((part) => {
        if (!part) return false;
        const key = new URLSearchParams(`?${part}`).keys().next().value ?? '';
        return !(
          /^utm_/i.test(key) ||
          ['fbclid', 'gclid', 'msclkid'].includes(key.toLowerCase()) ||
          (host === 'linkedin.com' && key === 'trk')
        );
      })
      .join('&');
    let path = url.pathname;
    // LinkedIn's profile slash is optional. Don't assume that for arbitrary sites.
    if (host === 'linkedin.com' && /^\/(company|in|school)\/[^/]+\/$/.test(path)) {
      path = path.slice(0, -1);
    }
    if (SHARED_LINK_HOSTS.has(host) && path === '/') return null;
    return `${host}${url.port ? `:${url.port}` : ''}${path}${query ? `?${query}` : ''}${url.hash}`;
  } catch {
    return null;
  }
}

/**
 * A unique value keeps its JSON type, so number 1 and text "1" never
 * collide. Text is trimmed; case is significant.
 */
export function canonicalUniqueValue(value: unknown): string {
  return JSON.stringify(typeof value === 'string' ? value.trim() : value);
}

export type Identifier = { kind: IdentifierKind; value: string };

/**
 * The identifiers a field value contributes: every email, phone and website
 * domain, the slug of every LinkedIn profile link, plus the canonical value
 * of a unique field. Null contributes none.
 */
export function identifiersFor(field: FieldState, value: unknown): Identifier[] {
  if (value === null || value === undefined) return [];
  const found = new Map<string, Identifier>();
  const add = (kind: IdentifierKind, raw: string | null) => {
    if (raw) found.set(`${kind}:${raw}`, { kind, value: raw });
  };

  switch (field.type) {
    case 'emails': {
      const emails = value as EmailsValue;
      for (const email of [emails.primary, ...(emails.additional ?? [])]) {
        if (email) add('email', normalizeEmail(email));
      }
      break;
    }
    case 'phones': {
      const phones = value as PhonesValue;
      for (const phone of [phones.primary, ...(phones.additional ?? [])]) {
        if (phone) add('phone', normalizePhone(phone.number, phone.countryCode));
      }
      break;
    }
    case 'links': {
      const links = value as LinksValue;
      for (const link of [links.primary, ...(links.additional ?? [])]) {
        if (!link) continue;
        add('domain', normalizeDomain(link.url));
        add('linkedin', canonicalLinkedInProfile(link.url)?.slug ?? null);
      }
      break;
    }
    default:
      if (field.isUnique) add('value', canonicalUniqueValue(value));
  }
  return [...found.values()];
}

/** Looks up a single match value the way `identifiersFor` stores it. */
export function lookupValue(field: FieldState, value: unknown): string | null {
  if (field.type === 'emails') {
    return typeof value === 'string' && value.trim() ? normalizeEmail(value) : null;
  }
  if (value === null || value === undefined) return null;
  return canonicalUniqueValue(value);
}

/** A field value as plain text, for labels and search. */
export function textOf(field: FieldState, value: unknown): string {
  if (value === null || value === undefined) return '';
  switch (field.type) {
    case 'full_name': {
      const name = value as FullNameValue;
      return [name.first, name.last].filter(Boolean).join(' ');
    }
    case 'emails': {
      const emails = value as EmailsValue;
      return [emails.primary, ...(emails.additional ?? [])].filter(Boolean).join(' ');
    }
    case 'phones': {
      const phones = value as PhonesValue;
      return [phones.primary, ...(phones.additional ?? [])]
        .filter((p) => p !== null)
        .map((p) => p.number)
        .join(' ');
    }
    case 'links': {
      const links = value as LinksValue;
      return [links.primary, ...(links.additional ?? [])]
        .filter((l) => l !== null)
        .map((l) => [l.label, l.url].filter(Boolean).join(' '))
        .join(' ');
    }
    case 'address': {
      const a = value as AddressValue;
      return [a.street1, a.street2, a.city, a.state, a.postcode, a.country]
        .filter(Boolean)
        .join(' ');
    }
    case 'select':
      return field.settings.options?.find((o) => o.value === value)?.label ?? String(value);
    case 'multi_select':
      return (value as string[])
        .map((v) => field.settings.options?.find((o) => o.value === v)?.label ?? v)
        .join(' ');
    case 'files':
    case 'money':
    case 'json':
    case 'relation':
    // Members' names are not indexed: a rename would rewrite every record (member-field spec §7.3).
    case 'member':
      return '';
    default:
      return String(value);
  }
}

/** The label of a record: its label field's value as text, for display and fuzzy lookup. */
export function labelOf(labelField: FieldState | undefined, value: unknown): string | null {
  if (!labelField) return null;
  if (labelField.type === 'emails') return (value as EmailsValue | null)?.primary ?? null;
  if (labelField.type === 'phones') return (value as PhonesValue | null)?.primary?.number ?? null;
  if (labelField.type === 'links') return (value as LinksValue | null)?.primary?.url ?? null;
  const text = textOf(labelField, value).trim();
  return text || null;
}

/**
 * The text a record's search vector is built from: the label (weighted
 * highest) and the values of searchable fields, indexed with the `simple`
 * configuration (5.1). Emails and links add their domain, so "acme" finds
 * dana@acme.com and https://www.acme.com.
 */
export function searchTextOf(
  fields: FieldState[],
  labelField: FieldState | undefined,
  data: Record<string, unknown>,
): { label: string | null; body: string } {
  const label = labelOf(labelField, labelField ? data[labelField.key] : undefined);
  const indexed = fields.filter(
    (f) => f.status === 'active' && (f.isSearchable || f === labelField),
  );
  const body = [
    ...indexed.filter((f) => f !== labelField).map((f) => textOf(f, data[f.key])),
    ...new Set(indexed.flatMap((f) => domainsOf(f, data[f.key]))),
  ]
    .filter(Boolean)
    .join(' ');
  return { label, body };
}

/**
 * The domains in an emails or links value, normalized as identifiers are.
 * Postgres indexes "dana@acme.com" and "www.acme.com" as single words, so
 * neither starts with "acme" on its own; the bare domain does. The label
 * field's domains count too.
 */
function domainsOf(field: FieldState, value: unknown): string[] {
  return identifiersFor(field, value).flatMap(({ kind, value: id }) => {
    if (kind === 'domain') return [id];
    if (kind === 'email' && id.includes('@')) return [id.slice(id.lastIndexOf('@') + 1)];
    return [];
  });
}
