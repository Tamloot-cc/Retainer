import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import type { InstalledTool } from '../extensions/tools.js';
import { requestHash } from '../idempotency.js';
import type { JobGrantCeiling } from '../job-runtime/types.js';

export function matchesJobTool(tool: InstalledTool, grant: JobGrantCeiling['tools'][number]) {
  return (
    (tool.name !== 'gmail_send_email' || tool.registrationId === gmailRegistrationId) &&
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
    (tool.name !== 'gmail_send_email' || tool.registrationId === gmailRegistrationId) &&
    tool.status === (tool.connection === 'member' ? 'member_only' : 'ready')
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
