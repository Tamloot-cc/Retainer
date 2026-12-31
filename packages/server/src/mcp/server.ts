import { McpServer } from '@modelcontextprotocol/server';
import { automationListInput } from '@retainer/shared';
import type { Agents } from '../agents/service.js';
import type { Automations } from '../automations/service.js';
import type { BuildSurface } from '../builds/service.js';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { ExtensionCatalog } from '../extensions/catalog.js';
import { Extensions } from '../extensions/service.js';
import type { FileStorage } from '../file-storage/contract.js';
import { Files } from '../files/service.js';
import { type AutomationAvailability, listAutomations } from '../reads/automations.js';
import { VERSION } from '../version.js';
import { whatsappNumbers } from '../voice-agents/numbers.js';
import { VoiceAgents } from '../voice-agents/service.js';
import { guideNames } from './guides.js';
import { SERVER_ICON } from './icon.js';
import { INSTRUCTIONS } from './instructions.js';
import { run } from './shared.js';
import { registerAgentTools } from './tools/agents.js';
import { registerAutomationTools } from './tools/automations.js';
import { registerBuildTools } from './tools/builds.js';
import { registerChangeTools } from './tools/changes.js';
import { registerExtensionTools } from './tools/extensions.js';
import { registerFileTools } from './tools/files.js';
import { type JobDraftTools, registerJobTools } from './tools/jobs.js';
import { registerPageTools } from './tools/pages.js';
import { registerReadTools } from './tools/read.js';
import { registerSavedTools } from './tools/saved.js';
import { registerSetupTools } from './tools/setup.js';
import { registerWhatsAppChatTools } from './tools/whatsapp-chats.js';
import { registerWorkspaceTools } from './tools/workspace.js';
import { registerWriteTools } from './tools/write.js';

/**
 * The MCP tools (6.2). They are generic, not one per object, and each calls
 * the same service as its REST route, so both interfaces share validation,
 * write rules and error messages; get_guide is the exception, serving static
 * text that only agents need. The workspace and actor come from the
 * credential, so no tool takes either: a connection works in one workspace,
 * and list_workspaces gives the address of each other one (accounts spec 4.7).
 *
 * Builds the MCP server for one authenticated caller.
 */
export function createMcpServer(
  sql: Sql,
  caller: Caller,
  catalog = new ExtensionCatalog(),
  options: {
    fileStorage?: FileStorage | undefined;
    fileQuota?: number | undefined;
    extensionActivation?: ReadonlySet<string> | undefined;
    inboxDomain?: string | undefined;
    jobs?: JobDraftTools | undefined;
    automationAvailability?: AutomationAvailability | undefined;
    automations?: Automations | undefined;
    /** Agents of the rebuild, when `RETAINER_AGENTS` is on. */
    agents?: Agents | undefined;
    /** Where pinned MCP addresses live, for list_workspaces (accounts spec 4.7). */
    publicOrigin?: string | undefined;
    /** Where visitors open pages; without it page tools draft and read only. */
    pagesOrigin?: string | undefined;
    buildSurface?: BuildSurface | undefined;
    accounts?: boolean | undefined;
  } = {},
): McpServer {
  const server = new McpServer(
    { name: 'retainer', title: 'Retainer', version: VERSION, icons: [SERVER_ICON] },
    {
      instructions: INSTRUCTIONS,
      // The tool and prompt lists are fixed, so there is nothing to listen
      // for. Advertising changes would invite subscriptions/listen, a stream
      // that stays open, which a buffered host such as Lambda holds until it
      // times out.
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
    },
  );

  const extensions = new Extensions(
    sql,
    catalog,
    undefined,
    options.extensionActivation,
    undefined,
    options.inboxDomain,
  );
  registerExtensionTools(server, extensions, caller);
  registerFileTools(server, new Files(sql, options.fileStorage, options.fileQuota), caller);
  // For connected agents, and for the Assistant where a member types. Not in WhatsApp or a task.
  const check = caller.person?.check;
  const agents =
    options.buildSurface === 'mcp' ||
    (options.buildSurface === 'chat' &&
      !caller.agent?.task &&
      !(check?.kind === 'agent' && check.surface !== 'chat'))
      ? options.agents
      : undefined;
  registerSetupTools(server, sql, caller, options.publicOrigin, guideNames(!!agents));
  registerReadTools(server, sql, caller);
  server.registerTool(
    'list_automations',
    {
      description:
        'Find visible one-time work, reusable plans, answering automations and, for connected workspace members, unfinished setups with the setups filter.',
      inputSchema: automationListInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) =>
      run(caller, 'read', () =>
        listAutomations(
          sql,
          caller,
          options.automationAvailability ?? { jobs: !!options.jobs, calling: false, chat: false },
          input,
        ),
      ),
  );
  if (options.automations && options.buildSurface)
    registerAutomationTools(server, options.automations, caller, options.buildSurface);
  if (agents) registerAgentTools(server, agents, caller);
  if (options.buildSurface === 'mcp') {
    registerWorkspaceTools(server, sql, caller, options.publicOrigin);
    registerWhatsAppChatTools(server, { sql, whatsappNumbers }, caller);
  }
  if (options.buildSurface)
    registerPageTools(
      server,
      {
        sql,
        origin: options.pagesOrigin,
        appOrigin: options.publicOrigin,
        storage: options.fileStorage,
      },
      caller,
    );
  if (options.jobs && options.buildSurface)
    registerJobTools(server, caller, options.jobs, options.buildSurface);
  if (options.buildSurface)
    registerBuildTools(
      server,
      sql,
      caller,
      options.buildSurface,
      !!options.accounts,
      options.publicOrigin,
      new VoiceAgents(sql, {
        accounts: !!options.accounts,
        catalog: extensions.catalog.runtime,
        pagesOrigin: options.pagesOrigin,
      }),
    );
  if (options.buildSurface)
    registerSavedTools(server, sql, caller, options.buildSurface, options.automations);
  registerChangeTools(server, sql, caller, catalog);
  registerWriteTools(server, sql, caller);

  return server;
}
