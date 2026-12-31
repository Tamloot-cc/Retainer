import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import {
  GOOGLE_CALENDAR_REGISTRATION_ID,
  RESEND_INBOX_REGISTRATION_ID,
  type ToolRole,
} from '@retainer/shared';

/** What each known extension tool does, which its name alone does not say. */
export const toolPermission = new Map<string, { label: string; role: ToolRole }>([
  [`${gmailRegistrationId}:gmail_send_email`, { label: 'Send Gmail messages', role: 'email_send' }],
  [
    `${RESEND_INBOX_REGISTRATION_ID}:inbox_send_email`,
    { label: 'Send email from the workspace inbox', role: 'email_send' },
  ],
  [
    `${RESEND_INBOX_REGISTRATION_ID}:inbox_reply`,
    { label: 'Reply to email in the workspace inbox', role: 'email_send' },
  ],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_create_event`,
    { label: 'Create Google Calendar events', role: 'calendar_book' },
  ],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_update_event`,
    { label: 'Update Google Calendar events', role: 'calendar_move' },
  ],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_cancel_event`,
    { label: 'Cancel Google Calendar events', role: 'calendar_cancel' },
  ],
]);

export function toolRole(registrationId: string, operation: string) {
  return toolPermission.get(`${registrationId}:${operation}`)?.role ?? null;
}
