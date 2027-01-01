import type { McpServer } from '@modelcontextprotocol/server';
import { pinnedMcpAddress } from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../../caller.js';
import type { Sql } from '../../db/client.js';
import { describeSchema } from '../../schema-engine/service.js';
import { applyTemplateFor, templatesFor } from '../../templates/service.js';
import { reachableWorkspaces } from '../../workspaces/reachable.js';
import { GUIDES, type GuideName, guideText } from '../guides.js';
import { objectName, run } from '../shared.js';

const applyTemplateInput = z.strictObject({
  name: z.string().min(1).describe('Template name from list_templates, e.g. "sales" or "starter".'),
});

const noInput = z.strictObject({});
const describeSchemaInput = z.strictObject({
  objects: z
    .array(objectName)
    .min(1)
    .optional()
    .describe(
      'Only these objects, by singular API name, e.g. ["person"]. Leave out for every object.',
    ),
});

export function registerSetupTools(
  server: McpServer,
  sql: Sql,
  caller: Caller,
  publicOrigin: string | undefined,
  /** The guides this server serves, as tools and prompts. */
  guides: readonly [GuideName, ...GuideName[]],
): void {
  server.registerTool(
    'list_workspaces',
    {
      title: 'List workspaces',
      description:
        'Lists the workspaces your user can reach: id, name, their role, and current, the one ' +
        'this connection works in. Every call you make acts on the current workspace only. ' +
        'address is the MCP address pinned to a workspace: to work in another workspace, ' +
        'your user adds that address as a separate connection in their app (it signs in to ' +
        "that workspace alone), and you use that connection's tools. Use it when your user " +
        'names a workspace other than the current one. Never copy data from one workspace ' +
        'to another unless your user asks.',
      inputSchema: noInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      run(caller, 'read', async () => ({
        workspaces: (await reachableWorkspaces(sql, caller)).map((workspace) => ({
          ...workspace,
          ...(publicOrigin ? { address: pinnedMcpAddress(publicOrigin, workspace.id) } : {}),
        })),
      })),
  );

  server.registerTool(
    'describe_schema',
    {
      title: 'Describe the workspace schema',
      description:
        'Returns the workspace (id, name, applied templates, initialized, schemaVersion) and ' +
        'every object with its fields: type, options, and whether it is unique, filterable or ' +
        'required. canActForYourPerson says whether your person lets this connection make decisions ' +
        'for them, and their role; without it, what you prepare waits for them. valueFormats shows how to write a value of each field type they use, ' +
        'e.g. full_name as { first, last }. When an object has a member field, members lists ' +
        'who it can hold (ID, name, email, and you on the person you work for); with ' +
        'membersTruncated, find the others with list_members. isProtected marks objects that cannot be deleted and fields that cannot be ' +
        'deleted or reshaped; protectedOptions lists option values that cannot be removed. ' +
        'Renames, labels and descriptions remain allowed under the usual approval rules. ' +
        "Use the current API names in calls. coreRole identifies an event type's protected title and summary " +
        'fields. Objects of class "event" are event types (conversation, ...): ' +
        'log them with log_event, never create them with upsert_record. Every event has a ' +
        'channel (eventColumns): the source system or account, part of its identity. A ' +
        "conversation's medium field says what kind it was (meeting, call, email, message) " +
        'and can be corrected later. builtIns lists facts, written with remember, ' +
        'comments, which only people write, and memory: profiles lists "workspace" and, ' +
        'when your credential works for a person, "me", which remember, get_context and ' +
        'get_timeline take instead of a record ID. Call it first, ' +
        'and again after a schema change. If initialized is false, ' +
        'the schema has not been set up yet: follow get_guide("discover_schema"), or see ' +
        'list_templates.',
      inputSchema: describeSchemaInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => run(caller, 'read', () => describeSchema(sql, caller, input)),
  );

  server.registerTool(
    'list_templates',
    {
      title: 'List templates',
      description:
        'Lists schema templates (starter, sales, services, clinic, real_estate, recruiting), ' +
        'what each adds, and which have been applied. ' +
        'Pick the one closest to the business; if unsure, ask your user rather than guess. ' +
        'Check it before creating an object, even in an initialized workspace: a template ' +
        'may already define it.',
      inputSchema: noInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(caller, 'read', () => templatesFor(sql, caller)),
  );

  server.registerTool(
    'apply_template',
    {
      title: 'Apply a template',
      description:
        'Proposes copying a template into an empty workspace. A workspace admin approves the ' +
        'proposal before the template is applied. Needs the schema:write scope.',
      inputSchema: applyTemplateInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ name }) => run(caller, 'schema:write', () => applyTemplateFor(sql, caller, name)),
  );

  const guideList = guides.map((name) => `"${name}": ${GUIDES[name].description}`).join(' ');
  server.registerTool(
    'get_guide',
    {
      title: 'Read a guide',
      description:
        `Returns step-by-step instructions, as markdown, for a task you do rarely. ${guideList} ` +
        'Read "discover_schema" when describe_schema says initialized: false, or when your ' +
        'user asks you to set up or redesign the workspace.',
      inputSchema: z.strictObject({
        name: z.enum(guides).describe('The guide to read, e.g. "discover_schema".'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name }) => run(caller, 'read', async () => guideText(name)),
  );

  for (const name of guides) {
    const guide = GUIDES[name];
    const args = 'promptArgs' in guide ? { argsSchema: guide.promptArgs } : {};
    server.registerPrompt(
      name,
      { title: guide.title, description: guide.description, ...args },
      ({ sources }: { sources?: string }) => ({
        description: guide.description,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `${guide.promptIntro} Follow this guide.\n\n${guideText(name)}` +
                (sources ? `\n\nStart with these sources: ${sources}` : ''),
            },
          },
        ],
      }),
    );
  }
}
