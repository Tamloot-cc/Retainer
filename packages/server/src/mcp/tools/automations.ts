import { inputRequired, type McpServer, type ServerContext } from '@modelcontextprotocol/server';
import {
  type AutomationStatus,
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
import { AppError } from '../../errors.js';
import { requestHash } from '../../idempotency.js';
import { run } from '../shared.js';

export function registerAutomationTools(
  server: McpServer,
  service: Automations,
  caller: Caller,
  surface: BuildSurface,
) {
  // Input responses are protocol metadata, never a model-callable tool argument.
  const answerSchema = z.strictObject({
    action: z.enum(['accept', 'decline', 'cancel']),
    content: z.strictObject({}).optional(),
  });
  async function decision(
    name: string,
    input: unknown,
    ctx: ServerContext,
    work: () => Promise<AutomationStatus>,
    scope: 'read' | 'write' = 'write',
  ) {
    const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
    const capabilities = envelope?.['io.modelcontextprotocol/clientCapabilities'] as
      | { elicitation?: { form?: object; url?: object } }
      | undefined;
    const elicit = capabilities?.elicitation;
    const modern =
      surface === 'mcp' &&
      caller.person?.check.kind === 'oauth' &&
      !missingScope(caller, 'write') &&
      envelope?.['io.modelcontextprotocol/protocolVersion'] === '2026-07-28';
    const supportsForm =
      modern && !!elicit && (elicit.form !== undefined || Object.keys(elicit).length === 0);
    const supportsUrl = modern && elicit?.url !== undefined;
    const state = ctx.mcpReq.requestState();
    const responses = ctx.mcpReq.inputResponses;
    const digest = requestHash([name, input]);
    // URL-mode acceptance only means the host opened the decision page. Check
    // the saved status; it never grants any publication authority.
    if (
      state === undefined &&
      supportsUrl &&
      Object.keys(responses ?? {}).length === 1 &&
      answerSchema.safeParse(responses?.review).success
    ) {
      return run(caller, scope, async () =>
        service.status(caller, surface, (await work()).requestId),
      );
    }
    if (state !== undefined || responses) {
      return run(caller, 'write', async () => {
        const key = z.uuid().safeParse(state);
        const parsed = answerSchema.safeParse(responses?.decision);
        if (
          !supportsForm ||
          !key.success ||
          !parsed.success ||
          Object.keys(responses ?? {}).length !== 1
        )
          throw new AppError(
            422,
            'invalid_automation_decision',
            'Open the automation decision in Retainer.',
          );
        return service.answerClientDecision(caller, key.data, digest, parsed.data.action);
      });
    }
    if (!supportsForm && !supportsUrl) return run(caller, scope, work);
    const held: { prepared?: Awaited<ReturnType<Automations['offerClientDecision']>> } = {};
    const result = await run(caller, scope, async () => {
      const status = await work();
      held.prepared = supportsForm
        ? await service.offerClientDecision(caller, status, digest)
        : { status };
      return held.prepared.status;
    });
    const { prepared } = held;
    if (result.isError || !prepared) return result;
    if (!prepared.offer) {
      const url = prepared.status.needsDecision?.url;
      if (supportsUrl && url)
        return inputRequired({
          inputRequests: {
            review: inputRequired.elicitUrl({
              message: 'Open Retainer to make this automation decision.',
              url,
            }),
          },
        });
      return result;
    }
    return inputRequired({
      requestState: prepared.offer.key,
      inputRequests: {
        decision: inputRequired.elicit({
          message: prepared.offer.message,
          requestedSchema: { type: 'object', properties: {} },
        }),
      },
    });
  }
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
        'Read the current state and next decision of a saved setup. Jobs that need no decision apply as soon as their checks finish. Read here when you want the outcome, Undo, or the decision link. Any authorized client for the same member can resume a setup. Use list_automations with filter setups if you do not know the request ID.',
      inputSchema: automationStatusInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input, ctx) =>
      decision(
        'get_automation_status',
        input,
        ctx,
        () => service.status(caller, surface, input.requestId),
        'read',
      ),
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
        'Save an exact create, continue, edit, reuse, repeat, record Start or cancel request. For a new phone agent with after-call work on your own accounts, include followUp: a complete shared Job candidate without triggers, alongside the Voice definition. Retainer reserves the line and checks the Job before a single decision turns both on. If you need a separate account owner’s consent or outbound setup, use jobSetup to continue after publication. Preserve routing by default. Reuse the same idempotency key after a lost response. The checker applies no-new-power edits and resumes an automation paused for failures after a checked fix; it turns on new record-only plans, and starts owned one-offs without sends or calls. You can leave a checking request to finish on its own. Read status once checked to report the actual result and Undo. A supported, member-authorized MCP client may present a decision form. Otherwise relay the decision link. New power, including new send or call access, requires a person’s decision; only an account owner can grant new use of their account. Include a short note explaining the change.',
      inputSchema: z.strictObject({ request: automationPrepareInput }),
      annotations: prepare,
    },
    (input, ctx) =>
      decision('prepare_automation', input, ctx, () =>
        service.prepare(caller, surface, input.request),
      ),
  );
  server.registerTool(
    'request_automation_change',
    {
      description:
        'Prepare a scoped pause, resume, stop, disable, remove_follow_up, archive or permanent deletion. Read the target and exact component revision first. Use the same idempotency key for a retry. Reversible changes apply directly. Stopping a single job also applies at once and cannot be undone, so confirm it with the person first. Permanent deletion and discarding held work require a person’s decision.',
      inputSchema: automationChangeInput,
      annotations: prepare,
    },
    (input, ctx) =>
      decision('request_automation_change', input, ctx, () =>
        service.requestChange(caller, surface, input),
      ),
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
