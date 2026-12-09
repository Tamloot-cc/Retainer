import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import type { InstalledTool } from '../extensions/tools.js';
import { requestHash } from '../idempotency.js';
import type { JobAccountBinding, JobGrantCeiling } from '../job-runtime/types.js';

function hasJobAdapter({ name, registrationId }: InstalledTool) {
  return name === 'gmail_send_email'
    ? registrationId === gmailRegistrationId
    : registrationId !== gmailRegistrationId;
}

export function matchesJobTool(tool: InstalledTool, grant: JobGrantCeiling['tools'][number]) {
  return (
    hasJobAdapter(tool) &&
    tool.name === grant.operation &&
    tool.registrationId === grant.registrationId &&
    tool.functionId === grant.functionId &&
    tool.connection === grant.connection &&
    tool.effect === grant.effectClass &&
    tool.model === grant.model &&
    requestHash(tool.inputSchema) === grant.inputDigest &&
    requestHash(tool.outputSchema) === grant.outputDigest
  );
}

export function jobToolReady(tool: InstalledTool) {
  return (
    hasJobAdapter(tool) && tool.status === (tool.connection === 'member' ? 'member_only' : 'ready')
  );
}

export function jobToolGrant(tool: InstalledTool): JobGrantCeiling['tools'][number] {
  return {
    registrationId: tool.registrationId,
    functionId: tool.functionId,
    operation: tool.name,
    effectClass: tool.effect,
    connection: tool.connection,
    model: tool.model,
    inputDigest: requestHash(tool.inputSchema),
    outputDigest: requestHash(tool.outputSchema),
  };
}

export function jobToolBinding(
  tool: InstalledTool,
  connection?: { id: string; generation: number },
  userId?: string,
): JobAccountBinding {
  return {
    provider: tool.registrationId === gmailRegistrationId ? 'gmail' : tool.registrationId,
    installationId: tool.installationId,
    registrationId: tool.registrationId,
    connectionId: connection?.id ?? null,
    ownerId: connection ? (userId ?? null) : null,
    generation: connection?.generation ?? null,
    releaseDigest: tool.releaseDigest,
  };
}
