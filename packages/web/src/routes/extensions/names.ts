import { TAMLOOT_REGISTRATION_ID } from '@retainer/extension';
import {
  GOOGLE_CALENDAR_REGISTRATION_ID,
  RESEND_INBOX_REGISTRATION_ID,
  WHATSAPP_REGISTRATION_ID,
} from '@retainer/shared';

// Apart from the logos, so the first screen can name a source without loading them.
export const exaRegistrationId = '9796c2c7-46f3-4006-8f35-059d5ef3553e';
export const gmailRegistrationId = '4c60fc8e-45f9-49c8-919e-5c05c947a9aa';
export const granolaRegistrationId = '9e427713-3c8a-4981-872c-c8db69703113';
export const tregRegistrationId = 'dc2031d7-eea9-49c8-9996-fe5b2721f8c6';

// Registration IDs identify the same extension across releases and catalogs.
const names = new Map<string, string>([
  [exaRegistrationId, 'Exa Enrichment'],
  [gmailRegistrationId, 'Gmail'],
  [GOOGLE_CALENDAR_REGISTRATION_ID, 'Google Calendar'],
  [granolaRegistrationId, 'Granola'],
  [RESEND_INBOX_REGISTRATION_ID, 'Resend Inbox'],
  [WHATSAPP_REGISTRATION_ID, 'WhatsApp'],
  [TAMLOOT_REGISTRATION_ID, 'Tamloot'],
  [tregRegistrationId, 'treg'],
]);

export function extensionName(registrationId: string, fallback: string) {
  return names.get(registrationId) ?? fallback;
}

/** The extension a reader calls `name`, whatever its letter case. */
export const extensionNamed = (name: string) =>
  [...names].find(([, known]) => known.toLowerCase() === name.toLowerCase())?.[0];
