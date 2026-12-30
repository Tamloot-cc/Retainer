import type { AgentDefinition } from '@retainer/shared';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { builtInCodeTools, codeTypes } from './code.js';
import { codeToolOf, type ExtensionTools } from './extension-tools.js';

/** What `ctx` offers the code of a definition: its types, and its names in the sandbox. */
export async function codeSurface(
  ports: { sql: Sql; host: RetainerToolHost; extensions?: ExtensionTools | undefined },
  workspaceId: string,
  definition: AgentDefinition,
): Promise<{ types: string; tools: string[] }> {
  const builtIn = await builtInCodeTools(ports.host, workspaceId);
  const listed = await inWorkspace(ports.sql, workspaceId, async (tx) =>
    ports.extensions ? ports.extensions.listed(tx, workspaceId, definition) : [],
  );
  const own = listed.map(codeToolOf);
  return {
    types: codeTypes(builtIn, own),
    tools: [...builtIn, ...own].map(({ name }) => name).concat('model'),
  };
}
