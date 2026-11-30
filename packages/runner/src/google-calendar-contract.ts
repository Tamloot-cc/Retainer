import { defineExtension, type InputSchema } from '@retainer/extension';

import { GOOGLE_CALENDAR } from './google-calendar-ids.js';

export { GOOGLE_CALENDAR, GOOGLE_CALENDAR_FUNCTION_IDS } from './google-calendar-ids.js';

export const GOOGLE_CALENDAR_SECRETS = {
  verifier: 'oauthVerifier',
  code: 'oauthCode',
  tokens: 'oauthTokens',
};

export function googleCalendarManifest(build: {
  version: string;
  packageDigest: string;
  handlerDigest: string;
  serverRange: string;
}) {
  const { verifier, code, tokens } = GOOGLE_CALENDAR_SECRETS;
  const generated = (label: string) => ({
    type: 'string',
    label,
    level: 'connection',
    required: false,
    secret: true,
    generated: true,
    reconnect: false,
  });
  const fn = (
    universalId: string,
    name: string,
    trigger: { kind: string; cron?: string; timezone?: string },
    secrets = [tokens],
  ) => ({
    universalId,
    name,
    trigger,
    secrets,
    description: 'Synchronize the connected member’s primary Google Calendar.',
    handlerDigest: build.handlerDigest,
    timeoutSeconds: 120,
    scopes: ['read', 'write'],
    inputSchema:
      trigger.kind === 'schedule'
        ? {
            type: 'object',
            additionalProperties: false,
            properties: { scheduledAt: { type: 'string' } },
            required: ['scheduledAt'],
          }
        : { type: 'object', additionalProperties: false },
  });
  const text = (maxLength: number, description?: string): InputSchema => ({
    type: 'string',
    maxLength,
    ...(description ? { description } : {}),
  });
  const object = (
    properties: Record<string, InputSchema>,
    required: string[] = [],
  ): InputSchema => ({ type: 'object', additionalProperties: false, properties, required });
  const guest = object({
    person: text(36, 'A Person record ID'),
    email: text(320, 'An email address'),
  });
  guest.description = 'Give exactly one of person or email.';
  const guests: InputSchema = { type: 'array', maxItems: 50, items: guest };
  const fields = {
    title: text(500),
    start: text(64, 'Date and time with an explicit offset'),
    end: text(64, 'Date and time with an explicit offset'),
    timeZone: text(100, 'IANA time zone'),
    description: text(8000),
    location: text(500),
    notify: text(12, 'all (default), externalOnly or none'),
  };
  const entry = text(36);
  const eventId = text(1024);
  const event = object(
    {
      entry: { ...entry, nullable: true },
      eventId,
      googleLink: text(4096),
      meetingLink: { ...text(4096), nullable: true },
    },
    ['entry', 'eventId', 'googleLink', 'meetingLink'],
  );
  const tool = (
    id: string,
    action: 'create' | 'update' | 'cancel',
    input: InputSchema,
    output: InputSchema,
  ) => ({
    ...fn(id, `google_calendar_${action}_event`, { kind: 'job' }),
    trigger: {
      kind: 'tool',
      title: `${action[0]?.toUpperCase()}${action.slice(1)} Google Calendar event`,
      connection: 'member',
      effect: 'send',
      outputSchema: output,
    },
    description: `${action[0]?.toUpperCase()}${action.slice(1)} a meeting from the person's primary Google Calendar. Call only when the person asked and the guests, day and time are clear. Google emails guests when notifications are enabled.`,
    inputSchema: input,
  });
  return defineExtension({
    manifestVersion: 1,
    universalId: GOOGLE_CALENDAR.registration,
    name: 'google-calendar',
    version: build.version,
    packageDigest: build.packageDigest,
    serverRange: build.serverRange,
    description:
      'Share meetings with workspace contacts and busy times from your primary Google Calendar.',
    runtimeVersion: 'node24',
    protocolVersion: 1,
    execution: 'hosted',
    requestedActor: 'integration',
    scopes: ['read', 'write'],
    connection: 'member',
    createPeople: 'never',
    onSourceDelete: 'retract',
    calendar: { qualify: 'participants' },
    settings: {
      [verifier]: generated('Google sign-in verifier'),
      [code]: generated('Google sign-in code'),
      [tokens]: generated('Google Calendar session'),
      historyDays: {
        type: 'number',
        label: 'Days of calendar history',
        required: true,
        default: 90,
        secret: false,
        reconnect: false,
      },
    },
    oauth: {
      verifierSetting: verifier,
      codeSetting: code,
      tokenSetting: tokens,
      revokeUrl: 'https://myaccount.google.com/connections',
    },
    views: [],
    functions: [
      fn(GOOGLE_CALENDAR.connect, 'connect', { kind: 'connect' }, [verifier, code, tokens]),
      fn(GOOGLE_CALENDAR.incremental, 'incremental', {
        kind: 'schedule',
        cron: '*/5 * * * *',
        timezone: 'UTC',
      }),
      fn(GOOGLE_CALENDAR.reconcile, 'reconcile', {
        kind: 'schedule',
        cron: '23 2 * * *',
        timezone: 'UTC',
      }),
      fn(GOOGLE_CALENDAR.continue, 'continue-sync', { kind: 'job' }),
      tool(
        GOOGLE_CALENDAR.create,
        'create',
        object({ ...fields, guests, addMeet: { type: 'boolean' } }, [
          'title',
          'start',
          'end',
          'timeZone',
          'guests',
        ]),
        event,
      ),
      tool(
        GOOGLE_CALENDAR.update,
        'update',
        object({ ...fields, entry, addGuests: guests, removeGuests: guests }, ['entry']),
        event,
      ),
      tool(
        GOOGLE_CALENDAR.cancel,
        'cancel',
        object({ entry, notify: fields.notify }, ['entry']),
        object({ entry, eventId, cancelled: { type: 'boolean' } }, [
          'entry',
          'eventId',
          'cancelled',
        ]),
      ),
    ],
  });
}
