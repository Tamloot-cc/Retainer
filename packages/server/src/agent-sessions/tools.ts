import {
  type PinnedTool,
  RETAINER_TOOL_NAMES,
  TOOL_NAME,
  type ToolAnswer,
  WEB_MAX_USES,
} from '@retainer/agent';
import { AGENT_TOOLS, AUTOMATION_TOOLS, JOB_AUTHORING_TOOLS } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { installedTools, memberSendTool } from '../extensions/tools.js';
import { REACT_TOOL } from './whatsapp-reaction.js';

/** A Retainer tool's result for the model: its output, or an error result that says why. */
export type RetainerToolResult = ToolAnswer;

/**
 * Retainer's own tools, as the MCP server defines and runs them (agent spec
 * §8.1). The API's interface layer provides it (`mcp/agent-tools.ts`), so
 * the session code never depends on MCP.
 */
export interface RetainerToolHost {
  /** The named tools, in order. */
  list(
    caller: Caller,
    names: readonly string[],
  ): Promise<{ name: string; description: string; inputSchema: Record<string, unknown> }[]>;
  call(caller: Caller, name: string, input: unknown): Promise<RetainerToolResult>;
}

/** A pinned extension tool's name for the model, and what it calls. */
export type ExtensionToolRef = { registrationId: string; tool: string };

/** Extension tools get a prefix so they never collide with Retainer's. */
const EXTENSION_PREFIX = 'ext_';
export const extensionToolName = (tool: string) => `${EXTENSION_PREFIX}${tool}`;

/**
 * The tools a new session pins, in order (agent spec §8.3): Retainer's
 * read and write tools as MCP defines them, web search with its
 * constant `max_uses`, then the workspace's extension tools declared `read`,
 * sorted by name. Every tool the caller could use is pinned, write tools
 * included even for a chat that starts read-only: access is checked when a
 * tool is called, never by removing it, so the tools block never changes.
 * A signed-in member with write access can also pin the send tools of their own
 * connected Google Calendar and Gmail.
 */
export const pinsBuilds = (tools: readonly { name: string }[]) =>
  tools.some((tool) => tool.name === 'prepare_build');
/** Whether the chat can build and run agents. Chats started before then cannot. */
export const pinsAgents = (tools: readonly { name: string }[]) =>
  tools.some((tool) => tool.name === 'create_agent');
/** Whether the chat can make and change pages. Chats started before then cannot. */
export const pinsPages = (tools: readonly { name: string }[]) =>
  tools.some((tool) => tool.name === 'save_page');
export const pinsJobs = (tools: readonly { name: string }[]) =>
  tools.some((tool) => tool.name === 'prepare_job');
/** Whether the chat pinned the shared Jobs authoring tools, not only the older one-off set. */
export const pinsJobAuthoring = (tools: readonly { name: string }[]) =>
  tools.some((tool) => tool.name === 'get_job_plan_for_edit');
export const pinsJobBatchReview = (tools: readonly { name: string }[]) =>
  tools.some((tool) => tool.name === 'prepare_job_bulk_start');

/** Whether the chat can react to WhatsApp messages. Chats started before then cannot. */
export const pinsReactions = (tools: readonly { name: string }[]) =>
  tools.some((tool) => tool.name === REACT_TOOL);

export const CHAT_BUILD_TOOLS = [
  'prepare_build',
  'get_build_status',
  'list_dashboards',
  'get_dashboard',
  'get_voice_agent_capabilities',
  'get_voice_agent',
  'get_voice_conversation',
  'check_voice_agent',
  'set_voice_line',
  'save_view',
  'delete_view',
  'save_dashboard',
  'delete_dashboard',
  'list_pages',
  'get_page',
  'save_page',
  'publish_page',
  'share_page',
  'change_page',
  'list_page_answers',
  'undo_change',
  'list_extensions',
  'check_inbox_address',
  'preview_extension',
  'install_extension',
  'change_extension',
  'decide_review',
  'correct_synced_event',
] as const;

export async function pinnedTools(
  tx: Tx,
  caller: Caller,
  host: RetainerToolHost,
  catalog: RuntimeCatalog | undefined,
  web = false,
  cli = false,
  jobs = false,
  agents = false,
): Promise<{ tools: PinnedTool[]; extensionTools: Record<string, ExtensionToolRef> }> {
  const retainer = await host.list(caller, [
    ...RETAINER_TOOL_NAMES,
    ...(web || cli
      ? [...CHAT_BUILD_TOOLS, ...(caller.person ? AUTOMATION_TOOLS : ['list_automations'])]
      : []),
    ...(agents ? AGENT_TOOLS : []),
    ...(jobs ? JOB_AUTHORING_TOOLS : []),
    ...(jobs && (web || cli) ? ['get_job_reuse_context'] : []),
    ...(jobs && web ? ['list_job_record_actions', 'prepare_job_bulk_start'] : []),
  ]);
  const tools: PinnedTool[] = retainer.map((tool) => ({
    kind: 'retainer',
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as Extract<PinnedTool, { kind: 'retainer' }>['inputSchema'],
  }));
  tools.push({ kind: 'web_search', name: 'web_search', maxUses: WEB_MAX_USES });
  const extensionTools: Record<string, ExtensionToolRef> = {};
  if (catalog) {
    const member = caller.staff ? undefined : (caller.userId ?? caller.cli?.userId);
    const writable = caller.scopes.includes('admin') || caller.scopes.includes('write');
    const connections = member
      ? await tx<{ installation_id: string }[]>`
      select installation_id from extension_connections where owner_id=${member} and state='active'`
      : [];
    const connected = new Set(connections.map((connection) => connection.installation_id));
    const installed = (await installedTools(tx, catalog))
      .filter(
        (tool) =>
          tool.status !== 'conflict' &&
          (!caller.staff || tool.connection !== 'member') &&
          (tool.effect === 'read' ||
            (writable && memberSendTool(tool) && connected.has(tool.installationId))),
      )
      .map((tool) => ({ tool, name: extensionToolName(tool.name) }))
      .filter(({ name }) => TOOL_NAME.test(name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const { tool, name } of installed) {
      tools.push({
        kind: 'extension',
        name,
        description:
          `${tool.title ? `${tool.title}. ` : ''}${tool.description ?? ''} (from the ${tool.extension} extension)`.trim(),
        inputSchema: tool.inputSchema as Extract<PinnedTool, { kind: 'extension' }>['inputSchema'],
      });
      extensionTools[name] = { registrationId: tool.registrationId, tool: tool.name };
    }
  }
  return { tools, extensionTools };
}

/** Steps, tokens and calls a chat turn may use (agent spec §10.1). */
export const CHAT_LIMITS = {
  maxSteps: 50,
  /** Room to think and then write a whole agent, with its code, in one step. */
  maxOutputTokens: 64_000,
  maxToolCalls: 200,
  webMaxUses: WEB_MAX_USES,
  webSearches: 30,
} as const;
