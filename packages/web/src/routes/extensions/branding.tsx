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
import {
  exaRegistrationId,
  gmailRegistrationId,
  granolaRegistrationId,
  tregRegistrationId,
} from './names.js';

export { exaRegistrationId, extensionName } from './names.js';

const logos = new Map<string, string>([
  [exaRegistrationId, exa],
  [gmailRegistrationId, gmail],
  [GOOGLE_CALENDAR_REGISTRATION_ID, googleCalendar],
  [granolaRegistrationId, granola],
  [RESEND_INBOX_REGISTRATION_ID, resend],
  [WHATSAPP_REGISTRATION_ID, whatsapp],
  [TAMLOOT_REGISTRATION_ID, tamloot],
  [tregRegistrationId, treg],
]);

export function ExtensionIcon({ registrationId }: { registrationId: string }) {
  const logo = logos.get(registrationId);
  if (logo)
    return <img src={logo} width={26} height={26} alt="" className="rounded object-contain" />;

  return (
    <IdentityTag identity={registrationId}>
      <Puzzle size={18} aria-hidden />
    </IdentityTag>
  );
}
