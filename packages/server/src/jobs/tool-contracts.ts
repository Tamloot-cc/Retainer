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
    tool.model === grant.model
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
    provider: tool.registrationId === gmailRegistrationId ? 'gmail' : tool.extension,
    installationId: tool.installationId,
    registrationId: tool.registrationId,
    connectionId: connection?.id ?? null,
    ownerId: connection ? (userId ?? null) : null,
    generation: connection?.generation ?? null,
    releaseDigest: tool.releaseDigest,
  };
}

/**
 * The parts of a binding that pin an account: its installation, connection,
 * owner and connection generation. The release digest and provider name stay
 * out: upgrades apply on their own and jobs use the installed release.
 */
function accountIdentity(binding: JobAccountBinding) {
  return {
    installationId: binding.installationId,
    registrationId: binding.registrationId,
    connectionId: binding.connectionId,
    ownerId: binding.ownerId,
    generation: binding.generation,
  };
}

/** The first account whose binding no longer matches, by registration, or null when all match. */
export function changedJobAccount(
  reviewed: JobAccountBinding[],
  current: JobAccountBinding[],
): { registrationId: string; provider: string } | null {
  const byRegistration = new Map(current.map((binding) => [binding.registrationId, binding]));
  for (const binding of reviewed) {
    const now = byRegistration.get(binding.registrationId);
    if (!now || requestHash(accountIdentity(now)) !== requestHash(accountIdentity(binding)))
      return {
        registrationId: binding.registrationId,
        provider: now?.provider ?? binding.provider,
      };
    byRegistration.delete(binding.registrationId);
  }
  const [extra] = byRegistration.values();
  return extra ? { registrationId: extra.registrationId, provider: extra.provider } : null;
}
