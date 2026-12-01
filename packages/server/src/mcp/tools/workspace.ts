import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { previewRecordAction, recordActionInput } from '../../builds/record-actions.js';
import type { Caller } from '../../caller.js';
import type { Sql } from '../../db/client.js';
import { currentFactsPage } from '../../reads/review.js';
import { bulkDeleteImpact, bulkDeleteImpactSchema } from '../../records/service.js';
import { readView } from '../../views/service.js';
import { run } from '../shared.js';

export function registerWorkspaceTools(
  server: McpServer,
  sql: Sql,
  caller: Caller,
  publicOrigin?: string,
) {
  server.registerTool(
    'get_view',
    {
      description: 'Read a saved view’s configuration and revision before preparing an edit.',
      inputSchema: z.strictObject({ id: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => run(caller, 'read', () => readView(sql, caller, id)),
  );
  server.registerTool(
    'list_facts',
    {
      description:
        'Read current facts of a record, workspace memory, or your personal memory (me).',
      inputSchema: z.strictObject({
        record: z.union([z.uuid(), z.enum(['workspace', 'me'])]),
        limit: z.number().int().min(1).max(500).default(100),
        cursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ record, limit, cursor }) =>
      run(caller, 'read', () => currentFactsPage(sql, caller, record, limit, cursor)),
  );
  server.registerTool(
    'preview_record_action',
    {
      description:
        'Preview deleting one exact record or merging one into another. Return a review link for the person to confirm in Retainer.',
      inputSchema: recordActionInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => run(caller, 'read', () => previewRecordAction(sql, caller, input, publicOrigin)),
  );
  server.registerTool(
    'preview_bulk_delete',
    {
      description: 'Read the combined cascade impact of deleting 1–200 existing records.',
      inputSchema: bulkDeleteImpactSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => run(caller, 'read', () => bulkDeleteImpact(sql, caller, input)),
  );
}
