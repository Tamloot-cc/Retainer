import { defineExtension, type ExtensionManifest } from '@retainer/extension';
import { WHATSAPP } from '@retainer/extension/whatsapp-provider';

export function whatsappManifest(build: {
  version: string;
  packageDigest: string;
  handlerDigest: string;
  verifierDigest: string;
  runtimeContract: number;
}): ExtensionManifest {
  const empty = { type: 'object', additionalProperties: false };
  return defineExtension({
    manifestVersion: 1,
    universalId: WHATSAPP.registration,
    name: 'whatsapp',
    version: build.version,
    description: 'Import eligible WhatsApp Business messages into the Activity of matching People.',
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
      signing: {
        type: 'string',
        label: 'Webhook signing secret',
        secret: true,
        generated: true,
      },
    },
    source: {
      provider: 'whatsapp',
      identity: 'account',
      verifyFunctionId: WHATSAPP.setup,
      syncFunctionIds: [WHATSAPP.sync],
      event: 'conversation',
      scanFunctionIds: [WHATSAPP.poll],
      revisionOrder: 'opaque',
    },
    webhooks: [
      {
        route: WHATSAPP.route,
        verifierFunctionId: WHATSAPP.verifier,
        syncFunctionId: WHATSAPP.sync,
        secretSetting: 'signing',
        headers: ['x-webhook-event', 'x-webhook-signature'],
        successStatus: 200,
        verifiedEvidence: true,
      },
    ],
    bindings: [
      {
        key: 'conversation',
        label: 'Conversations',
        description: 'Store eligible WhatsApp messages as Conversation activity.',
        class: 'event',
        access: 'write',
        creates: true,
        required: true,
        fields: [
          {
            key: 'medium',
            label: 'Medium',
            description: 'The Message option used for WhatsApp activity.',
            types: ['select'],
            required: true,
            values: ['message'],
          },
        ],
      },
      {
        key: 'person',
        label: 'People',
        description: 'Match existing People by their CRM phone numbers.',
        class: 'entity',
        access: 'read',
        required: true,
        fields: [
          {
            key: 'phones',
            label: 'Phones',
            description: 'The existing People phone field used to verify the binding.',
            types: ['phones'],
            required: true,
          },
        ],
      },
    ],
    views: [],
    functions: [
      {
        universalId: WHATSAPP.setup,
        name: 'setup',
        description: 'Bind the verified business number and register its callback.',
        handlerDigest: build.handlerDigest,
        timeoutSeconds: 120,
        trigger: { kind: 'install' },
        inputSchema: empty,
        secrets: ['signing'],
        scopes: ['read', 'write'],
      },
      {
        universalId: WHATSAPP.poll,
        name: 'recover-live-messages',
        description: 'Resume live listing and reconcile tracked reply outcomes.',
        handlerDigest: build.handlerDigest,
        timeoutSeconds: 300,
        trigger: { kind: 'schedule', cron: '* * * * *', timezone: 'UTC' },
        secrets: ['signing'],
        inputSchema: {
          ...empty,
          properties: { scheduledAt: { type: 'string' } },
          required: ['scheduledAt'],
        },
      },
      {
        universalId: WHATSAPP.sync,
        name: 'import-message',
        description: 'Fetch and verify a signed message against the connected business number.',
        handlerDigest: build.handlerDigest,
        timeoutSeconds: 60,
        trigger: { kind: 'job' },
        inputSchema: {
          ...empty,
          properties: {
            sourceItemId: { type: 'string', maxLength: 36 },
          },
          required: ['sourceItemId'],
        },
      },
      {
        universalId: WHATSAPP.cleanup,
        name: 'release-number',
        description: 'Remove this connection’s callback and confirm provider release.',
        handlerDigest: build.handlerDigest,
        timeoutSeconds: 120,
        trigger: { kind: 'uninstall' },
        inputSchema: empty,
        scopes: ['read'],
      },
      {
        universalId: WHATSAPP.verifier,
        name: 'verify-message',
        description: 'Verify the signature and extract only the routing evidence.',
        handlerDigest: build.verifierDigest,
        timeoutSeconds: 5,
        trigger: { kind: 'route', route: WHATSAPP.route },
        inputSchema: empty,
      },
    ],
  });
}
