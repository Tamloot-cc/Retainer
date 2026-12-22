import { TAMLOOT_REGISTRATION_ID } from '@retainer/extension';
import {
  GOOGLE_CALENDAR_REGISTRATION_ID,
  RESEND_INBOX_REGISTRATION_ID,
  WHATSAPP_REGISTRATION_ID,
} from '@retainer/shared';
import { Puzzle } from 'lucide-react';
import { IdentityTag } from '../../ui/index.js';
import exa from './logos/exa.svg?no-inline';
import gmail from './logos/gmail.webp?no-inline';
import googleCalendar from './logos/google-calendar.svg?no-inline';
import granola from './logos/granola.webp?no-inline';
import resend from './logos/resend.webp?no-inline';
import tamloot from './logos/tamloot.webp?no-inline';
import treg from './logos/treg.svg?no-inline';
import whatsapp from './logos/whatsapp.webp?no-inline';

export const exaRegistrationId = '9796c2c7-46f3-4006-8f35-059d5ef3553e';

// Registration IDs identify the same extension across releases and catalogs.
const branding = new Map<string, { name: string; logo?: string }>([
  [exaRegistrationId, { name: 'Exa Enrichment', logo: exa }],
  ['4c60fc8e-45f9-49c8-919e-5c05c947a9aa', { name: 'Gmail', logo: gmail }],
  [GOOGLE_CALENDAR_REGISTRATION_ID, { name: 'Google Calendar', logo: googleCalendar }],
  ['9e427713-3c8a-4981-872c-c8db69703113', { name: 'Granola', logo: granola }],
  [RESEND_INBOX_REGISTRATION_ID, { name: 'Resend Inbox', logo: resend }],
  [WHATSAPP_REGISTRATION_ID, { name: 'WhatsApp', logo: whatsapp }],
  [TAMLOOT_REGISTRATION_ID, { name: 'Tamloot', logo: tamloot }],
  ['dc2031d7-eea9-49c8-9996-fe5b2721f8c6', { name: 'treg', logo: treg }],
]);

export function extensionName(registrationId: string, fallback: string) {
  return branding.get(registrationId)?.name ?? fallback;
}

export function ExtensionIcon({ registrationId }: { registrationId: string }) {
  const logo = branding.get(registrationId)?.logo;
  if (logo)
    return <img src={logo} width={26} height={26} alt="" className="rounded object-contain" />;

  return (
    <IdentityTag identity={registrationId}>
      <Puzzle size={18} aria-hidden />
    </IdentityTag>
  );
}
