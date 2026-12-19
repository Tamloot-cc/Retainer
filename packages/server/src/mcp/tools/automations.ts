import type { McpServer } from '@modelcontextprotocol/server';
import {
  automationChangeInput,
  automationDetailInput,
  automationPrepareInput,
  automationPreviewInput,
  automationStatusInput,
} from '@retainer/shared';
import { z } from 'zod';
import { missingScope } from '../../auth/middleware.js';
import type { Automations } from '../../automations/service.js';
import type { BuildSurface } from '../../builds/service.js';
import type { Caller } from '../../caller.js';
import { run } from '../shared.js';

export function registerAutomationTools(
  server: McpServer,
  service: Automations,
  caller: Caller,
  surface: BuildSurface,
) {
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  server.registerTool(
    'get_automation',
    {
      description:
        'Inspect a visible automation by its exact kind and ID. Use its revision and component (including exact line and trigger IDs) for edits. One-off owners can read the original goal for reuse.',
      inputSchema: automationDetailInput,
      annotations: readOnly,
    },
    (input) => run(caller, 'read', () => service.detail(caller, surface, input)),
  );
  server.registerTool(
    'get_automation_capabilities',
    {
      description:
        'Discover current Jobs and Voice availability, schema IDs, tools, accounts, published Voice versions, lines and workspace time zone before preparing an automation.',
      inputSchema: z.strictObject({}),
      annotations: readOnly,
    },
    () => run(caller, 'read', () => service.capabilities(caller, surface)),
  );
  if (surface === 'mcp' && (!caller.person || caller.apiKey || caller.staff)) return;
  server.registerTool(
    'get_automation_status',
    {
      description:
        'Read the current state and next decision of a saved setup. Once a Job edit that adds no new power passes its checks, your first status read with write access also publishes it. Any authorized client for the same member can resume it. Use list_automations with filter setups if you do not know the request ID.',
      inputSchema: automationStatusInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ requestId }) => run(caller, 'read', () => service.status(caller, surface, requestId)),
  );
  if (surface === 'mcp' && missingScope(caller, 'write')) return;
  const prepare = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  // MCP accepts an object at its tool boundary. The typed discriminated request is shared with REST.
  server.registerTool(
    'prepare_automation',
    {
      description:
        'Save an exact create, continue, edit, reuse, repeat, record Start or cancel request. A Voice create can save a jobSetup goal, start and direction for continuation after publication. Preserve routing by default. Reuse the same idempotency key after a lost response. No-new-power edits apply after validation; check status until it returns applied or needsDecision. New power requires a person’s decision. Include a short note explaining the change.',
      inputSchema: z.strictObject({ request: automationPrepareInput }),
      annotations: prepare,
    },
    ({ request }) => run(caller, 'write', () => service.prepare(caller, surface, request)),
  );
  server.registerTool(
    'request_automation_change',
    {
      description:
        'Prepare a scoped pause, resume, stop, disable, remove_follow_up, archive or permanent deletion. Read the target and exact component revision first. Use the same idempotency key for a retry. Reversible changes apply directly. Stopping a single job also applies at once and cannot be undone, so confirm it with the person first. Permanent deletion and discarding held work require a person’s decision.',
      inputSchema: automationChangeInput,
      annotations: prepare,
    },
    (input) => run(caller, 'write', () => service.requestChange(caller, surface, input)),
  );
  server.registerTool(
    'undo_automation_change',
    {
      description:
        'Undo a reversible applied automation change using its request ID. Completed effects cannot be undone.',
      inputSchema: automationStatusInput,
      annotations: prepare,
    },
    ({ requestId }) => run(caller, 'write', () => service.undo(caller, surface, requestId)),
  );
  server.registerTool(
    'preview_automation',
    {
      description:
        'Preview one component of an exact setup revision with safe sample input. Status returns queued sandbox results. No customer calls or sends.',
      inputSchema: automationPreviewInput.extend({ requestId: z.uuid() }),
      annotations: prepare,
    },
    ({ requestId, ...input }) =>
      run(caller, 'write', () => service.preview(caller, surface, requestId, input)),
  );
}
