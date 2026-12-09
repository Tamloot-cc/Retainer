import { McpServer } from '@modelcontextprotocol/server';
import { RoutineActions } from '../builds/routine-actions.js';
import { type BuildSurface, canBuild } from '../builds/service.js';
import type { Caller } from '../caller.js';
import { CustomerAgents } from '../customer-agents/service.js';
import type { Sql } from '../db/client.js';
import { ExtensionCatalog } from '../extensions/catalog.js';
import { Extensions } from '../extensions/service.js';
import type { FileStorage } from '../file-storage/contract.js';
import { Files } from '../files/service.js';
import type { RoutineConfig } from '../routines/capabilities.js';
import { admitsManualRoutineWork } from '../routines/manual-admission.js';
import { Routines } from '../routines/service.js';
import { VERSION } from '../version.js';
import { SERVER_ICON } from './icon.js';
import { connectionInstructions } from './instructions.js';
import { registerBuildTools } from './tools/builds.js';
import { registerChangeTools } from './tools/changes.js';
import { registerExtensionTools } from './tools/extensions.js';
import { registerFileTools } from './tools/files.js';
import { type JobDraftTools, registerJobTools } from './tools/jobs.js';
import { registerReadTools } from './tools/read.js';
import { registerRoutineHistoryTools, registerRoutineTools } from './tools/routines.js';
import { registerSetupTools } from './tools/setup.js';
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
    routines?: RoutineConfig | undefined;
    routineHistory?: RoutineConfig | undefined;
    jobs?: JobDraftTools | undefined;
    /** Where pinned MCP addresses live, for list_workspaces (accounts spec 4.7). */
    publicOrigin?: string | undefined;
    buildSurface?: BuildSurface | undefined;
    accounts?: boolean | undefined;
  } = {},
): McpServer {
  const manualWorkMovedToJobs = !admitsManualRoutineWork(
    options.jobs ? options.routines : undefined,
    caller.workspaceId,
  );
  const server = new McpServer(
    { name: 'retainer', title: 'Retainer', version: VERSION, icons: [SERVER_ICON] },
    {
      instructions: connectionInstructions(manualWorkMovedToJobs),
      // The tool and prompt lists are fixed, so there is nothing to listen
      // for. Advertising changes would invite subscriptions/listen, a stream
      // that stays open, which a buffered host such as Lambda holds until it
      // times out.
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
    },
  );

  const extensions = new Extensions(sql, catalog, undefined, options.extensionActivation);
  registerExtensionTools(server, extensions, caller);
  registerFileTools(server, new Files(sql, options.fileStorage, options.fileQuota), caller);
  registerSetupTools(server, sql, caller, options.publicOrigin, manualWorkMovedToJobs);
  registerReadTools(server, sql, caller);
  if (options.buildSurface === 'mcp')
    registerWorkspaceTools(server, sql, caller, options.publicOrigin);
  if (options.jobs && options.buildSurface)
    registerJobTools(server, caller, options.jobs, options.buildSurface);
  const routines = options.routines ? new Routines(sql, options.routines) : undefined;
  if (options.buildSurface)
    registerBuildTools(
      server,
      sql,
      caller,
      options.buildSurface,
      !!options.accounts,
      options.publicOrigin,
      routines,
      new CustomerAgents(sql, {
        accounts: !!options.accounts,
        catalog: extensions.catalog.runtime,
      }),
    );
  registerChangeTools(server, sql, caller, catalog);
  registerWriteTools(server, sql, caller);
  if (routines) {
    const surface = options.buildSurface;
    const accounts = !!options.accounts;
    // Already pinned chat tools still return the admission error from the service.
    const preparation =
      surface &&
      !(surface === 'mcp' && manualWorkMovedToJobs) &&
      canBuild(caller, surface, accounts)
        ? { actions: new RoutineActions(sql, routines, accounts, options.publicOrigin), surface }
        : undefined;
    registerRoutineTools(server, routines, caller, preparation);
  } else if (options.buildSurface === 'mcp' && options.routineHistory) {
    registerRoutineHistoryTools(server, new Routines(sql, options.routineHistory), caller);
  }

  return server;
}
