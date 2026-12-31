import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { missingScope } from '../../auth/middleware.js';
import type { Automations } from '../../automations/service.js';
import type { BuildSurface } from '../../builds/service.js';
import type { Caller } from '../../caller.js';
import {
  createDashboard,
  createDashboardSchema,
  deleteDashboard,
  updateDashboard,
  updateDashboardSchema,
} from '../../dashboards/service.js';
import type { Sql } from '../../db/client.js';
import { invalid } from '../../errors.js';
import { undoChange } from '../../undo/service.js';
import {
  createView,
  createViewSchema,
  deleteView,
  updateView,
  updateViewSchema,
} from '../../views/service.js';
import { objectName, run } from '../shared.js';

const updatedAt = z.iso
  .datetime({ offset: true })
  .optional()
  .describe('For an edit: the updatedAt you read. The save fails if someone changed it since.');
const target = z.strictObject({ id: z.uuid() });
const save = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const remove = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/** Views and dashboards an agent saves by itself, and the one way to undo (agent-trust spec 10). */
export function registerSavedTools(
  server: McpServer,
  sql: Sql,
  caller: Caller,
  surface: BuildSurface,
  automations?: Automations,
) {
  server.registerTool(
    'save_view',
    {
      title: 'Save a view',
      description:
        'Create a saved view, or edit one with its id. Read the views guide first. To create, pass object, name and kind. To edit, pass id, the updatedAt you read and only what changes. Everyone in the workspace sees it unless you pass visibility "private", which only your person sees: do that when they ask. The result has undo.id for undo_change. Use prepare_build instead when your person wants to look at a draft first.',
      inputSchema: updateViewSchema
        .omit({ expectedUpdatedAt: true, position: true })
        .extend({ id: z.uuid().optional(), object: objectName.optional(), updatedAt }),
      annotations: save,
    },
    ({ id, object, updatedAt: expectedUpdatedAt, ...input }) =>
      run(caller, 'write', () => {
        if (id) {
          if (object) throw invalid('A view keeps its object. Leave object out of an edit.');
          if (!expectedUpdatedAt) throw invalid('Pass the updatedAt you read with list_views.');
          return updateView(sql, caller, id, { ...input, expectedUpdatedAt });
        }
        const { name, kind } = input;
        if (!object || !name || !kind) throw invalid('A new view needs object, name and kind.');
        return createView(
          sql,
          caller,
          object,
          createViewSchema.parse({ ...input, name, kind }) as z.infer<typeof createViewSchema>,
        );
      }),
  );
  server.registerTool(
    'delete_view',
    {
      title: 'Delete a view',
      description:
        'Delete a saved view for everyone who sees it. Its records stay. undo_change with undo.id from the result brings it back, with its old link, for 30 days.',
      inputSchema: target,
      annotations: remove,
    },
    ({ id }) => run(caller, 'write', () => deleteView(sql, caller, id)),
  );
  server.registerTool(
    'save_dashboard',
    {
      title: 'Save a dashboard',
      description:
        'Create a dashboard, or edit one with its id. Read the dashboards guide and pass a program check_dashboard accepted. To create, pass name and program. To edit, pass id, the updatedAt you read with get_dashboard and only what changes. Everyone in the workspace sees it unless you pass visibility "private", which only your person sees: do that when they ask. The result has undo.id for undo_change. Use prepare_build instead when your person wants to look at a draft first.',
      inputSchema: updateDashboardSchema
        .pick({ name: true, program: true, visibility: true })
        .extend({ id: z.uuid().optional(), updatedAt }),
      annotations: save,
    },
    ({ id, updatedAt: expectedUpdatedAt, ...input }) =>
      run(caller, 'write', () => {
        if (id) {
          if (!expectedUpdatedAt) throw invalid('Pass the updatedAt you read with get_dashboard.');
          return updateDashboard(sql, caller, id, { ...input, expectedUpdatedAt });
        }
        const { name, program, visibility = 'workspace' } = input;
        if (!name || !program) throw invalid('A new dashboard needs name and program.');
        return createDashboard(
          sql,
          caller,
          createDashboardSchema.parse({ name, program, visibility }),
        );
      }),
  );
  server.registerTool(
    'delete_dashboard',
    {
      title: 'Delete a dashboard',
      description:
        'Delete a dashboard for everyone who sees it. Its records stay. undo_change with undo.id from the result brings it back, with its old link, for 30 days.',
      inputSchema: target,
      annotations: remove,
    },
    ({ id }) => run(caller, 'write', () => deleteDashboard(sql, caller, id)),
  );
  // A person's agents did them, so a connection without a person has none.
  const person = caller.person && !caller.apiKey && !caller.staff && !missingScope(caller, 'write');
  if (automations && (surface !== 'mcp' || person))
    server.registerTool(
      'list_agent_changes',
      {
        description:
          'List what agents did for your person in the last seven days: what went live and what changed, by which agent, and whether it can still be undone. Undo one with undo_change.',
        inputSchema: z.strictObject({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      () => run(caller, 'read', () => automations.agentChanges(caller, surface)),
    );
  server.registerTool(
    'undo_change',
    {
      title: 'Undo a change',
      description:
        'Undo what you or another agent did, with undo.id from the result of a save, a deletion or an automation change. list_agent_changes finds one from the last seven days. A deleted view or dashboard comes back with its old link, and an edit goes back to the version before it. It refuses if someone changed the item since. Messages and calls already made can’t be undone.',
      inputSchema: target,
      annotations: { ...save, idempotentHint: true },
    },
    ({ id }) => run(caller, 'write', () => undoChange({ sql, automations }, caller, surface, id)),
  );
}
