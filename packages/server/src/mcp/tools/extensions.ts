import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Caller } from '../../caller.js';
import { invalid } from '../../errors.js';
import {
  commitInputSchema,
  type Extensions,
  installInputSchema,
  settingsUpdateSchema,
  upgradeInputSchema,
} from '../../extensions/service.js';
import { run } from '../shared.js';

export function registerExtensionTools(server: McpServer, extensions: Extensions, caller: Caller) {
  server.registerTool(
    'list_extensions',
    {
      description:
        'List workspace extension installations, lifecycle state, connection health, waiting destinations and stopped upgrades. ' +
        'With catalog, also list the releases this workspace can install, each with its registrationId, version and settings.',
      inputSchema: z.strictObject({ catalog: z.boolean().optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ catalog }) =>
      run(caller, 'read', async () => ({
        ...(await extensions.list(caller)),
        ...(catalog ? { catalog: (await extensions.offered(caller)).releases } : {}),
      })),
  );
  server.registerTool(
    'get_extension',
    {
      description:
        'Read an installed extension, its settings (settings.address is the Resend Inbox email address), waiting destinations, stopped upgrades and schema/view contributions. No secrets are returned.',
      inputSchema: z.strictObject({ id: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => run(caller, 'read', () => extensions.get(caller, id)),
  );
  server.registerTool(
    'list_extension_connections',
    {
      description:
        'Read member extension connections and their health. Returns only connections this credential may inspect; no secrets. People connect their accounts through the web app.',
      inputSchema: z.strictObject({ id: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => run(caller, 'read', () => extensions.connections.list(caller, id)),
  );
  server.registerTool(
    'list_extension_runs',
    {
      description:
        'List paginated extension run status and safe error codes. Provider payloads, tokens and inputs are omitted.',
      inputSchema: z.strictObject({
        id: z.uuid(),
        limit: z.number().int().min(1).max(100).default(50),
        cursor: z.string().optional(),
        connection: z.uuid().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id, limit, cursor, connection }) =>
      run(caller, 'read', () => extensions.runs(caller, id, limit, cursor, connection)),
  );
  server.registerTool(
    'preview_extension',
    {
      description:
        'Preview an extension from the catalog, with the access it asks for, before install_extension. ' +
        'Use bindings with an existing object from describe_schema, create from the release suggestion, ' +
        'or skip an optional binding. Provide field and select value choices when needed. ' +
        'Keep planDigest from the result: install_extension takes it with the same input. ' +
        'If this connection cannot act for its person, the choices wait for an Admin to review. ' +
        'Resend Inbox needs settings.address, a full address from check_inbox_address.',
      inputSchema: installInputSchema,
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    (input) => run(caller, 'read', () => extensions.preview(caller, input, true)),
  );
  server.registerTool(
    'install_extension',
    {
      description:
        'Install an extension from the catalog, or accept the wider access of an update that waits. ' +
        'To install, pass install with exactly what preview_extension took, its planDigest and an idempotencyKey. ' +
        'To accept an update, pass upgrade with the installation id and, as releaseDigest, the availableUpgrade digest get_extension shows. ' +
        'Works when your person lets this connection act for them and is a workspace Admin. Tell them what ' +
        'access it got and that change_extension can disable it. Connecting an account and entering a ' +
        'secret stay with a person: the result says where.',
      inputSchema: z.strictObject({
        install: commitInputSchema
          .omit({ installationId: true, reconnect: true, replaceSourceAccount: true })
          .extend({ idempotencyKey: z.string().min(1).max(200) })
          .optional(),
        upgrade: upgradeInputSchema.extend({ id: z.uuid() }).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    ({ install, upgrade }) =>
      run(caller, 'write', async () => {
        if (install && !upgrade) {
          const { idempotencyKey, ...input } = install;
          return extensions.install(caller, input, idempotencyKey);
        }
        if (upgrade && !install) {
          const { id, ...input } = upgrade;
          return extensions.applyUpgrade(caller, id, input);
        }
        throw invalid('Pass install or upgrade, not both.');
      }),
  );
  server.registerTool(
    'change_extension',
    {
      description:
        'Disable an installed extension, enable it again, or change its settings. Disabling stops its work and keeps its data. ' +
        'To change settings, pass all of them with the settingsRevision get_extension shows as expectedRevision. ' +
        'When its lastError is address_taken, saving another settings.address starts setup again. ' +
        'Removing one deletes its data for good, so a workspace Admin does that in Retainer.',
      inputSchema: z.strictObject({
        id: z.uuid(),
        state: z.enum(['enabled', 'disabled', 'removed']).optional(),
        update: settingsUpdateSchema.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    ({ id, state, update }) =>
      run(caller, 'write', async () => {
        if (!state === !update) throw invalid('Pass state or update, not both.');
        if (update) return extensions.updateSettings(caller, id, update);
        if (state === 'enabled') return extensions.enable(caller, id);
        return extensions.transition(caller, id, state === 'disabled' ? 'disabled' : 'uninstalled');
      }),
  );
  server.registerTool(
    'check_inbox_address',
    {
      description:
        'Check whether a name is free as the workspace email address before Resend Inbox is installed. ' +
        'Omit name for the suggested address. Works for a workspace Admin, or when an Admin lets this connection act for them. ' +
        'The address can never be changed, so have the Admin confirm it before you pass it in settings.address of preview_extension and install_extension.',
      inputSchema: z.strictObject({
        name: z.string().max(200).optional().describe('The part before the @, such as acme.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name }) => run(caller, 'read', () => extensions.inboxAddress(caller, name)),
  );
}
