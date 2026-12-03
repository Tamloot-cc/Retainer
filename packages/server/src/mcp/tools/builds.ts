import type { McpServer } from '@modelcontextprotocol/server';
import { customerAgentDefinition } from '@retainer/shared';
import { z } from 'zod';
import {
  type BuildSurface,
  canBuild,
  FeatureBuilds,
  prepareBuildSchema,
  prepareBuildWithoutRoutineSchema,
} from '../../builds/service.js';
import type { Caller } from '../../caller.js';
import type { CustomerAgents } from '../../customer-agents/service.js';
import { listDashboards, readDashboard } from '../../dashboards/service.js';
import type { Sql } from '../../db/client.js';
import type { Routines } from '../../routines/service.js';
import { run } from '../shared.js';

export function registerBuildTools(
  server: McpServer,
  sql: Sql,
  caller: Caller,
  surface: BuildSurface,
  accounts: boolean,
  publicOrigin?: string,
  routines?: Routines,
  customerAgents?: CustomerAgents,
) {
  server.registerTool(
    'list_dashboards',
    {
      description:
        'List readable dashboards with their IDs and revisions. Use get_dashboard to read the complete program before editing.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(caller, 'read', () => listDashboards(sql, caller, undefined, true)),
  );
  server.registerTool(
    'get_dashboard',
    {
      description:
        'Read a dashboard’s full program, visibility and updatedAt revision for prepare_build.',
      inputSchema: z.strictObject({ id: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => run(caller, 'read', () => readDashboard(sql, caller, id, true)),
  );
  if (!canBuild(caller, surface, accounts)) return;
  const builds = new FeatureBuilds(sql, accounts, publicOrigin, routines, customerAgents);
  if (customerAgents) {
    server.registerTool(
      'get_customer_agent_capabilities',
      {
        description:
          'List stable object and field IDs and installed tools for a customer agent definition.',
        inputSchema: z.strictObject({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      () => run(caller, 'read', () => customerAgents.capabilities(caller)),
    );
    server.registerTool(
      'check_customer_agent',
      {
        description:
          'Check the definition, actions, and workspace schema of a customer agent draft.',
        inputSchema: z.strictObject({ draft: customerAgentDefinition }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      ({ draft }) =>
        run(caller, 'read', async () => {
          const { problems, warnings, disclosure } = await customerAgents.check(caller, draft);
          return { valid: problems.length === 0, problems, warnings, disclosure };
        }),
    );
    server.registerTool(
      'get_customer_agent',
      {
        description: 'Read a customer agent and its active version before preparing an edit.',
        inputSchema: z.strictObject({ id: z.uuid() }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      ({ id }) => run(caller, 'read', () => customerAgents.read(caller, id)),
    );
  }
  server.registerTool(
    'prepare_build',
    {
      description: `Check and store a review draft for a dashboard, view, customer agent${routines ? ', or routine' : ''}. First read the feature guide. For edits read the exact saved revision, and for refinements call get_build_status first. A person reviews and keeps the result in Retainer.`,
      inputSchema: routines ? prepareBuildSchema : prepareBuildWithoutRoutineSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input: z.infer<typeof prepareBuildSchema>) =>
      run(caller, 'read', () => builds.prepare(caller, surface, input)),
  );
  server.registerTool(
    'get_build_status',
    {
      description:
        'Check whether an earlier draft from this conversation or connection was kept. Read the kept instance before preparing an edit.',
      inputSchema: z.strictObject({ draftId: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ draftId }) => run(caller, 'read', () => builds.status(caller, surface, draftId)),
  );
}
