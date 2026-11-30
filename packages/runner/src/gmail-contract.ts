import { defineExtension, type ExtensionManifest, type InputSchema } from '@retainer/extension';
import { gmailRegistrationId } from '@retainer/extension/nango-gmail';

export const GMAIL = {
  registration: gmailRegistrationId,
  connect: 'c14c9c6e-5218-492a-ab62-42dca936bfdc',
  disconnect: 'eb6ab2d8-d265-476b-acad-c3b2ca647fcb',
  poll: '49398b30-4c07-4ed5-886d-ba9c689eec6f',
  import: '135361a6-38de-458f-b9a3-7bc5a31e97b5',
  draft: 'b3f1d0c2-5a7e-4c19-9e64-2d8a7f3c1e01',
  send: 'b3f1d0c2-5a7e-4c19-9e64-2d8a7f3c1e02',
} as const;
export const GMAIL_FUNCTION_IDS: string[] = [
  GMAIL.connect,
  GMAIL.disconnect,
  GMAIL.poll,
  GMAIL.import,
  GMAIL.draft,
  GMAIL.send,
];
/** Limits the tool input shares with the server's compose route. */
export const GMAIL_COMPOSE_LIMITS = {
  recipients: 50,
  subject: 500,
  body: 50_000,
} as const;

export function gmailManifest(build: {
  version?: string;
  packageDigest: string;
  handlerDigest: string;
  serverRange: string;
}): ExtensionManifest {
  const fn = (
    universalId: string,
    name: string,
    trigger: unknown,
    properties: Record<string, unknown>,
  ) => ({
    universalId,
    name,
    trigger,
    description: 'Capture qualifying correspondence in the connected Gmail mailbox.',
    handlerDigest: build.handlerDigest,
    timeoutSeconds: 100,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      required: Object.keys(properties),
    },
    secrets: [],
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
  const recipient = object({
    person: text(36, 'A Person record ID'),
    email: text(320, 'An email address'),
  });
  recipient.description = 'Give exactly one of person or email.';
  const recipients = (description: string): InputSchema => ({
    type: 'array',
    maxItems: GMAIL_COMPOSE_LIMITS.recipients,
    items: recipient,
    description,
  });
  const compose = object(
    {
      to: recipients('Who the email is to. At least one.'),
      cc: recipients('Who to copy.'),
      subject: text(
        GMAIL_COMPOSE_LIMITS.subject,
        'The subject. Optional for a reply, which keeps the thread subject.',
      ),
      body: text(GMAIL_COMPOSE_LIMITS.body, 'The message as plain text.'),
      replyTo: text(
        36,
        'To reply in a thread: the ID of an email event (a Conversation message) from that thread in your own mailbox.',
      ),
    },
    ['to', 'body'],
  );
  const link = text(4096, 'Opens the message in Gmail');
  const tool = (
    universalId: string,
    name: string,
    title: string,
    description: string,
    output: InputSchema,
  ) => ({
    ...fn(universalId, name, { kind: 'job' }, {}),
    trigger: {
      kind: 'tool',
      title,
      connection: 'member',
      effect: 'send',
      outputSchema: output,
    },
    description,
    inputSchema: compose,
  });
  return defineExtension({
    manifestVersion: 1,
    universalId: GMAIL.registration,
    name: 'gmail',
    description:
      'Capture Gmail correspondence with People in Retainer, and draft or send email from your own Gmail when you allow it.',
    version: build.version ?? '1.0.0',
    packageDigest: build.packageDigest,
    serverRange: build.serverRange,
    runtimeVersion: 'node24',
    protocolVersion: 1,
    execution: 'hosted',
    requestedActor: 'integration',
    scopes: ['read', 'write'],
    connection: 'member',
    createPeople: 'never',
    onSourceDelete: 'keep',
    settings: {
      historyDays: {
        type: 'number',
        label: 'Days of email history',
        required: true,
        default: 31,
        secret: false,
        reconnect: false,
      },
      nangoConnectionId: {
        type: 'string',
        label: 'Verified Nango connection',
        level: 'connection',
        required: true,
        secret: false,
        reconnect: false,
      },
    },
    source: {
      provider: 'gmail',
      identity: 'account',
      verifyFunctionId: GMAIL.connect,
      scanFunctionIds: [GMAIL.poll],
      syncFunctionIds: [GMAIL.import],
      event: 'email',
      people: 'person',
      revisionOrder: 'opaque',
    },
    bindings: [
      {
        key: 'email',
        label: 'Email',
        description: 'Gmail messages sent to or received from a matched contact.',
        class: 'event',
        access: 'write',
        required: true,
        creates: true,
        fields: [
          {
            key: 'medium',
            label: 'Medium',
            description: 'How the conversation took place. Gmail messages are always emails.',
            types: ['select'],
            required: true,
            values: ['email'],
            create: {
              universalId: '5117792b-5d77-4547-97d1-cdaec700208a',
              name: 'medium',
              label: 'Medium',
              type: 'select',
              description: 'How the conversation took place, such as an email.',
              settings: { options: [{ value: 'email', label: 'Email' }] },
            },
          },
        ],
        create: {
          universalId: '6809eb60-d200-4416-9b37-09db3bb5b7b7',
          nameSingular: 'email',
          namePlural: 'emails',
          labelSingular: 'Email',
          labelPlural: 'Emails',
          description: 'Email messages sent to or received from contacts.',
          fields: [],
        },
      },
      {
        key: 'person',
        label: 'People',
        description: 'Match correspondence through this email field. Gmail never creates contacts.',
        class: 'entity',
        access: 'read',
        required: false,
        match: 'emails',
        fields: [
          {
            key: 'emails',
            label: 'Emails',
            description: "A correspondent's email addresses, used to match them to a person.",
            types: ['emails'],
            required: true,
          },
        ],
      },
    ],

    views: [],
    functions: [
      fn(GMAIL.connect, 'connect', { kind: 'connect' }, {}),
      fn(GMAIL.disconnect, 'disconnect', { kind: 'disconnect' }, {}),
      fn(
        GMAIL.poll,
        'poll',
        { kind: 'schedule', cron: '*/5 * * * *', timezone: 'UTC' },
        {
          scheduledAt: { type: 'string' },
        },
      ),
      fn(
        GMAIL.import,
        'import-message',
        { kind: 'job' },
        {
          sourceItemId: { type: 'string', maxLength: 36 },
        },
      ),
      tool(
        GMAIL.draft,
        'gmail_create_draft',
        'Create Gmail draft',
        "Save an email as a draft in the person's own Gmail, to review and send from Gmail. Nothing is sent. Works only if they allowed drafting and sending when they connected Gmail.",
        object(
          {
            draftId: text(200),
            messageId: text(200),
            threadId: text(200),
            link,
          },
          ['draftId', 'messageId', 'threadId', 'link'],
        ),
      ),
      tool(
        GMAIL.send,
        'gmail_send_email',
        'Send Gmail email',
        "Send an email from the person's own Gmail. Call only when the person asked to send it and the recipients and text are clear; otherwise create a draft. Works only if they allowed drafting and sending when they connected Gmail.",
        object({ messageId: text(200), threadId: text(200), link }, [
          'messageId',
          'threadId',
          'link',
        ]),
      ),
    ],
  });
}
