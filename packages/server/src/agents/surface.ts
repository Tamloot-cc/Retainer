import type { AgentDefinition } from '@retainer/shared';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { builtInCodeTools, CTX_TOOLS, codeTypes } from './code.js';
import { codeToolOf, type ExtensionTools } from './extension-tools.js';

/** What `ctx` offers the code of a definition: its types for a check, and its names for a call. */
export function codeSurface(ports: {
  sql: Sql;
  host: RetainerToolHost;
  extensions?: ExtensionTools | undefined;
}) {
  const listed = (workspaceId: string, definition: AgentDefinition) =>
    inWorkspace(
      ports.sql,
      workspaceId,
      async (tx) => (await ports.extensions?.listed(tx, workspaceId, definition)) ?? [],
    );
  return {
    async types(workspaceId: string, definition: AgentDefinition) {
      const own = await listed(workspaceId, definition);
      return codeTypes(await builtInCodeTools(ports.host, workspaceId), own.map(codeToolOf));
    },
    /** Also a tool whose extension is off now: a call carried on may have used it already. */
    names(definition: AgentDefinition) {
      return [...CTX_TOOLS, ...(definition.extensionTools ?? []).map(({ name }) => name)];
    },
  };
}
