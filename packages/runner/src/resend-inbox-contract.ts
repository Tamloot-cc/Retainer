import { defineExtension, type ExtensionManifest } from '@retainer/extension';
import { objectInput, RESEND_INBOX_REGISTRATION_ID, textInput } from '@retainer/shared';

/** Permanent identities of the Resend Inbox release (docs/specs/extensions-resend-inbox.md). */
export const RESEND_INBOX = {
  registration: RESEND_INBOX_REGISTRATION_ID,
  setup: '47c81114-d89b-45d3-a308-6573db83ff93',
  poll: '45bfeed3-8bf1-4b2d-9291-0dc1a2916028',
  import: '800e22ed-36d4-4959-8895-dbb83a4ccb31',
  info: 'd671fc60-2c06-4226-a34e-96ac89c5961e',
  send: '3cf50ca5-8a89-472d-83fc-a140c8a9d680',
  reply: '3399ff58-8b2c-4edd-829b-3c29dda08608',
} as const;
export const RESEND_INBOX_FUNCTION_IDS: readonly string[] = [
  RESEND_INBOX.setup,
  RESEND_INBOX.poll,
  RESEND_INBOX.import,
  RESEND_INBOX.info,
  RESEND_INBOX.send,
  RESEND_INBOX.reply,
];
/**
 * Tool input limits (spec §3.4). A whole invocation must fit in 64 KiB of UTF-8, and Hebrew takes two bytes a
 * character and Chinese three, so the body limit leaves room for any of them. A designed copy shares that room:
 * the queue refuses a message whose two versions don't fit together.
 */
export const RESEND_INBOX_LIMITS = {
  subject: 500,
  body: 18_000,
  html: 24_000,
  address: 320,
} as const;

export function resendInboxManifest(build: {
  version?: string;
  packageDigest: string;
  handlerDigest: string;
  runtimeContract: number;
}): ExtensionManifest {
  const fn = (
    universalId: string,
    name: string,
    description: string,
    trigger: unknown,
    inputSchema = objectInput({}),
  ) => ({
    universalId,
    name,
    description,
    handlerDigest: build.handlerDigest,
    timeoutSeconds: 120,
    trigger,
    inputSchema,
    // The operator key comes from the runner's environment, never a setting.
    secrets: [],
  });
  const tool = (
    universalId: string,
    name: string,
    title: string,
    effect: 'read' | 'send',
    description: string,
    input: ReturnType<typeof objectInput>,
    output: ReturnType<typeof objectInput>,
    message?: { id: string; replyTo?: string },
  ) =>
    fn(
      universalId,
      name,
      description,
      {
        kind: 'tool',
        title,
        effect,
        connection: 'workspace',
        outputSchema: output,
        ...(message ? { message } : {}),
      },
      input,
    );
  const sent = objectInput(
    {
      emailId: textInput(100, 'The sent email at Resend.'),
      from: textInput(RESEND_INBOX_LIMITS.address, "The workspace's address it was sent from."),
    },
    ['emailId', 'from'],
  );
  const body = textInput(RESEND_INBOX_LIMITS.body, 'The message as plain text.');
  return defineExtension({
    manifestVersion: 1,
    universalId: RESEND_INBOX.registration,
    name: 'resend-inbox',
    version: build.version ?? '1.0.0',
    description:
      'Give the workspace its own email address, which an admin chooses at install and nobody can change later. Mail sent to it and from it is stored as Conversations every member and agent in the workspace can read, and approved Jobs can send email from it. After uninstall the address keeps receiving mail, and Retainer imports it again once the extension is reinstalled.',
    packageDigest: build.packageDigest,
    runtimeContract: build.runtimeContract,
    runtimeVersion: 'node24',
    protocolVersion: 1,
    execution: 'hosted',
    requestedActor: 'integration',
    scopes: ['read', 'write'],
    connection: 'workspace',
    createPeople: 'never',
    onSourceDelete: 'keep',
    settings: {
      // The server checks and claims it; the runner only reads it (spec §11.3).
      address: {
        type: 'string',
        label: 'Email address',
        description: "The workspace's full email address. It can't be changed later.",
        required: true,
        secret: false,
        reconnect: false,
      },
      createPeople: {
        type: 'string',
        label: 'Create people',
        required: true,
        default: 'never',
        options: ['never', 'contacted_first', 'everyone'],
        secret: false,
        reconnect: false,
      },
    },
    source: {
      provider: 'resend-inbox',
      identity: 'account',
      verifyFunctionId: RESEND_INBOX.setup,
      scanFunctionIds: [RESEND_INBOX.poll],
      syncFunctionIds: [RESEND_INBOX.import],
      event: 'email',
      people: 'person',
      revisionOrder: 'opaque',
      threads: true,
    },
    bindings: [
      {
        key: 'email',
        label: 'Email',
        description: "Email received at or sent from the workspace's address.",
        class: 'event',
        access: 'write',
        required: true,
        creates: true,
        fields: [
          {
            key: 'medium',
            label: 'Medium',
            description: 'How the conversation took place. Mail in the inbox is always email.',
            types: ['select'],
            required: false,
            values: ['email'],
            create: {
              universalId: '68733f80-3ca2-48e3-bd32-906c172ccf70',
              name: 'medium',
              label: 'Medium',
              type: 'select',
              description: 'How the conversation took place, such as an email.',
              settings: { options: [{ value: 'email', label: 'Email' }] },
            },
          },
        ],
        create: {
          universalId: '8e02659c-2b0f-476c-8ee8-e7ffdade270f',
          nameSingular: 'conversation',
          namePlural: 'conversations',
          labelSingular: 'Conversation',
          labelPlural: 'Conversations',
          description:
            'Meetings, calls, emails and chats with the people the workspace works with.',
          fields: [],
        },
      },
      {
        key: 'person',
        label: 'People',
        description: 'Match or create people by the approved email field.',
        class: 'entity',
        access: 'write',
        required: false,
        match: 'emails',
        fields: [
          {
            key: 'name',
            label: 'Name',
            description: "A correspondent's full name.",
            types: ['full_name', 'text'],
            required: false,
            create: {
              universalId: '864d5e89-a490-4897-ad08-2ef8379a691c',
              name: 'name',
              label: 'Name',
              type: 'full_name',
              description: "The person's full name.",
            },
          },
          {
            key: 'emails',
            label: 'Emails',
            description: "A correspondent's email addresses, used to match them to a person.",
            types: ['emails'],
            required: true,
            create: {
              universalId: '14311ad5-8694-4b8a-a556-3588cc4fd07e',
              name: 'emails',
              label: 'Emails',
              type: 'emails',
              description: "The person's email addresses.",
            },
          },
        ],
        create: {
          universalId: 'db98d5ce-bb4c-432d-b3fd-8cf5bfc5ccdc',
          nameSingular: 'person',
          namePlural: 'people',
          labelSingular: 'Person',
          labelPlural: 'People',
          description: 'People the workspace works with.',
          labelField: 'name',
          fields: [],
        },
      },
    ],
    views: [],
    functions: [
      fn(RESEND_INBOX.setup, 'setup', "Create or resume the workspace's inbox at Resend.", {
        kind: 'install',
      }),
      fn(
        RESEND_INBOX.poll,
        'poll',
        "Find new email in the workspace's inbox.",
        { kind: 'schedule', cron: '* * * * *', timezone: 'UTC' },
        objectInput({ scheduledAt: { type: 'string' } }, ['scheduledAt']),
      ),
      fn(
        RESEND_INBOX.import,
        'import-email',
        'Import one email from the inbox as a Conversation.',
        { kind: 'job' },
        objectInput({ sourceItemId: textInput(36) }, ['sourceItemId']),
      ),
      tool(
        RESEND_INBOX.info,
        'inbox_info',
        'Workspace email address',
        'read',
        "The workspace's own email address, where outside mail reaches it and what inbox_send_email and inbox_reply send from.",
        objectInput({}),
        objectInput({ address: textInput(RESEND_INBOX_LIMITS.address) }, ['address']),
      ),
      tool(
        RESEND_INBOX.send,
        'inbox_send_email',
        'Send email from the workspace',
        'send',
        "Send a new email from the workspace's own address to one recipient. It starts a new thread. To answer an email in the inbox, use inbox_reply instead. The sent email shows up as a Conversation within a few minutes.",
        objectInput(
          {
            to: textInput(RESEND_INBOX_LIMITS.address, 'One email address.'),
            subject: textInput(RESEND_INBOX_LIMITS.subject, 'The subject, one line.'),
            body,
            html: textInput(
              RESEND_INBOX_LIMITS.html,
              'Optional: the same message as designed HTML, with inline styles, for buttons, link text and colors. Mail apps show it instead of body, and Conversations keep body, so both must say the same.',
            ),
          },
          ['to', 'subject', 'body'],
        ),
        sent,
        { id: 'emailId' },
      ),
      tool(
        RESEND_INBOX.reply,
        'inbox_reply',
        'Reply from the workspace',
        'send',
        "Reply in a thread of the workspace's inbox. Pass the Reply reference from the email's content (get_event_content) and the reply's text. The reply goes to the address under \"Reply goes to\" in that content, for mail received and mail sent alike, so it also works as a follow-up to an unanswered email.",
        objectInput(
          {
            replyReference: textInput(36, 'The Reply reference from the email event content.'),
            body,
          },
          ['replyReference', 'body'],
        ),
        sent,
        { id: 'emailId', replyTo: 'replyReference' },
      ),
    ] as ExtensionManifest['functions'],
  });
}
