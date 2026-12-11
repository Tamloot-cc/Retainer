import type { Tx } from './tx.js';

export async function extensionAiConsent(tx: Tx, workspaceId: string): Promise<boolean | null> {
  const [workspace] = await tx<{ enabled: boolean | null }[]>`
    select (settings->'aiConsent'->>'enabled')::boolean as enabled from workspaces where id=${workspaceId}`;
  return workspace?.enabled ?? null;
}
