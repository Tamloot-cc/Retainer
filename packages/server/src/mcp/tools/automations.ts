import type { McpServer } from '@modelcontextprotocol/server';
import {
  automationChangeInput,
  automationDetailInput,
  automationPrepareInput,
  automationPreviewInput,
  automationStatusInput,
  automationVoiceTest,
} from '@retainer/shared';
import { z } from 'zod';
import { missingScope } from '../../auth/middleware.js';
import type { Automations } from '../../automations/service.js';
import type { BuildSurface } from '../../builds/service.js';
import type { Caller } from '../../caller.js';
import { zodError } from '../../http/request.js';
import { run } from '../shared.js';

function parsed<T>(result: z.ZodSafeParseResult<T>): T {
  if (!result.success) throw zodError(result.error);
  return result.data;
}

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
        'Read a saved setup: what went live, what it waits for, why it stopped, and Undo. goingLive means Retainer turns it on by itself, so you can stop here. problem is for you to fix, never a question for your person. waitingFor names an account owner, or phone_number. needsDecision holds the link when a person must decide. Any authorized client for the same member can resume a setup. Use list_automations with filter setups if you do not know the request ID.',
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
        'Create, continue, edit, restore, reuse, repeat, start or cancel an automation or a voice agent. Retainer checks it, tries it on a few records when it can, then turns it on by itself, even after this chat ends. When your person trusts this connection, nothing needs approval, including sends, calls and their own accounts. Otherwise a change with new power returns needsDecision with a link. Another member’s account always waits for that member. For a phone agent, pass phone to attach a number, followUp for work after each call, and outbound for calls it makes, all in one request. Never pass a numberId that answers for another agent unless your person agreed to move it. Check get_automation_capabilities first. Preserve routing by default. Reuse the same idempotency key after a lost response. Include a short note explaining the change.',
      inputSchema: z.strictObject({ request: automationPrepareInput }),
      annotations: prepare,
    },
    ({ request }) => run(caller, 'write', () => service.prepare(caller, surface, request)),
  );
  server.registerTool(
    'request_automation_change',
    {
      description:
        'Pause, resume, stop, disable, remove_follow_up, archive, restore_archive or delete an automation, retry stuck work, run_now for a schedule, send_again for a send whose result is unknown, or close_missed_start. Read the target and its component revision first. If jobs are running or starts are waiting and it matters, you get choice_required with the counts: pass live and held from what your person said, or ask them. Stopping, retrying and sending again cannot be undone. Only a person can delete permanently: you get the link. Use the same idempotency key for a retry.',
      inputSchema: automationChangeInput,
      annotations: { ...prepare, destructiveHint: true },
    },
    (input) => run(caller, 'write', () => service.requestChange(caller, surface, input)),
  );
  server.registerTool(
    'list_agent_changes',
    {
      description:
        'List what agents did for your person in the last seven days: what went live and what changed, by which agent, and whether it can still be undone. Undo one with undo_automation_change.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(caller, 'read', () => service.agentChanges(caller, surface)),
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
        'Try one component of an exact setup revision with sample input. For a voice agent, pass messages: what a caller would say, in order. You get its replies and the actions it would have taken. Nothing is sent, called or saved. To try a draft before you prepare it, pass definition and messages alone. Otherwise pass requestId, expectedRevision, component and idempotencyKey. Try the main path and one awkward caller before you publish.',
      inputSchema: automationPreviewInput.partial().extend({
        requestId: z.uuid().optional(),
        definition: automationVoiceTest.shape.definition
          .optional()
          .describe('A voice agent draft to try with messages, instead of a requestId.'),
      }),
      annotations: prepare,
    },
    ({ requestId, definition, ...input }) =>
      run(caller, 'write', async () =>
        definition
          ? service.testVoice(
              caller,
              surface,
              parsed(automationVoiceTest.safeParse({ definition, ...input })),
            )
          : service.preview(
              caller,
              surface,
              parsed(z.uuid().safeParse(requestId)),
              parsed(automationPreviewInput.safeParse(input)),
            ),
      ),
  );
}
