import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';

export const GOOGLE_CALENDAR = {
  registration: GOOGLE_CALENDAR_REGISTRATION_ID,
  connect: '9a57bcb7-ca01-49ba-89b2-0f5971133201',
  incremental: '9a57bcb7-ca01-49ba-89b2-0f5971133202',
  reconcile: '9a57bcb7-ca01-49ba-89b2-0f5971133203',
  continue: '9a57bcb7-ca01-49ba-89b2-0f5971133204',
  create: '9a57bcb7-ca01-49ba-89b2-0f5971133205',
  update: '9a57bcb7-ca01-49ba-89b2-0f5971133206',
  cancel: '9a57bcb7-ca01-49ba-89b2-0f5971133207',
} as const;
export const GOOGLE_CALENDAR_FUNCTION_IDS: string[] = [
  ...Object.values(GOOGLE_CALENDAR).filter((id) => id !== GOOGLE_CALENDAR.registration),
];
