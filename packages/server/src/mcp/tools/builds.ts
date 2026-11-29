import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  type BuildSurface,
  canBuild,
  FeatureBuilds,
  prepareBuildSchema,
  prepareDashboardOrViewSchema,
} from '../../builds/service.js';
import type { Caller } from '../../caller.js';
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
  const builds = new FeatureBuilds(sql, accounts, publicOrigin, routines);
  server.registerTool(
    'prepare_build',
    {
      description: `Check and store a review draft for a dashboard, view${routines ? ', or routine' : ''}. First read the feature guide. For edits read the exact saved revision, and for refinements call get_build_status first. A person reviews and keeps the result in Retainer.`,
      inputSchema: routines ? prepareBuildSchema : prepareDashboardOrViewSchema,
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
