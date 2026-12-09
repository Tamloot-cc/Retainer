import { createHash } from 'node:crypto';
import {
  AGENT_TOOL_GROUPS,
  generateRoutineTypes,
  ROUTINE_GAP_CODES,
  ROUTINE_LIMITS,
  type RoutineCapabilities,
} from '@retainer/shared';
import type { WorkspaceSettings } from '../db/schema.js';
import type { Tx } from '../db/tx.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { type InstalledTool, installedTools } from '../extensions/tools.js';
import { describeObjects } from '../records/plan-data.js';
import type { CompiledSchema } from '../schema/compiled.js';

/** What the routines module needs from the server's configuration. */
export type RoutineConfig = {
  /** The extension catalog, for tools; none means no tools. */
  catalog?: RuntimeCatalog | undefined;
  /** Whether the server has a model key (§4.5). */
  modelAvailable: boolean;
  /** Whether the workspace agent runs on this server, for `retainer.ai.agent` (agent spec §9.4). */
  agentAvailable?: boolean | undefined;
  /** Workspaces that admit new manual work through Jobs. */
  manualCutoverWorkspaces?: readonly string[] | undefined;
  /**
   * Tells the routine executor a run was just queued, so it starts within
   * seconds rather than at its next scheduled pass. Hosted only: the
   * self-hosted worker polls continuously and needs none. It never throws.
   */
  wake?: (() => Promise<void>) | undefined;
};

export const fingerprint = (types: string) => createHash('sha256').update(types).digest('hex');

export type Capabilities = RoutineCapabilities & { installed: InstalledTool[] };

/** Everything that exists, as facts and as the SDK's types (§5.2, item 1). */
export async function capabilities(
  tx: Tx,
  schema: CompiledSchema,
  config: RoutineConfig,
): Promise<Capabilities> {
  const [workspace] = await tx<{ settings: WorkspaceSettings }[]>`
    select settings from workspaces where id=nullif(current_setting('app.workspace_id',true),'')::uuid`;
  const installed = config.catalog ? await installedTools(tx, config.catalog) : [];
  const objects = describeObjects(schema);
  const tools = installed.map(
    ({ installationId, registrationId, functionId, releaseDigest, ...tool }) => tool,
  );
  const agentAvailable = config.agentAvailable === true;
  const types = generateRoutineTypes({
    objects,
    tools,
    model: config.modelAvailable,
    agent: agentAvailable,
  });
  return {
    objects,
    tools,
    installed,
    model: { available: config.modelAvailable },
    // The agent's tool groups (agent spec §9.4): extension tools only if they read.
    agent: {
      available: agentAvailable,
      tools: [
        ...AGENT_TOOL_GROUPS,
        ...tools
          .filter((tool) => tool.effect === 'read' && tool.status !== 'conflict')
          .map((tool) => `tools.${tool.name}`),
      ],
    },
    timezone: workspace?.settings.timeZone ?? 'UTC',
    triggers: ['record', 'schedule', 'manual', 'enrollment'],
    limits: ROUTINE_LIMITS,
    gapCodes: ROUTINE_GAP_CODES,
    types,
    typesFingerprint: fingerprint(types),
  };
}
