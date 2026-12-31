import type { JobAccountBinding } from '../job-runtime/types.js';

const accountKeys = ['installationId', 'connectionId', 'ownerId', 'generation'] as const;

/**
 * The provider of the first account that no longer matches, or null when all
 * match. An account is its installation, connection, owner and connection
 * generation; the provider name and any stored release stay out.
 */
export function changedJobAccount(
  reviewed: JobAccountBinding[],
  current: JobAccountBinding[],
): string | null {
  const byRegistration = new Map(current.map((binding) => [binding.registrationId, binding]));
  for (const binding of reviewed) {
    const now = byRegistration.get(binding.registrationId);
    if (!now || accountKeys.some((key) => now[key] !== binding[key]))
      return now?.provider ?? binding.provider;
    byRegistration.delete(binding.registrationId);
  }
  const [extra] = byRegistration.values();
  return extra?.provider ?? null;
}
