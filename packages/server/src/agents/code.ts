import { createHash } from 'node:crypto';
import {
  AGENT_PAGE_LINK,
  AGENT_PHONE_CALL,
  AGENT_READ_TOOLS,
  AGENT_RESERVED_NAMES,
  AGENT_WHATSAPP_INFO,
  AGENT_WRITE_TOOLS,
  type AgentArtifact,
  type AgentCheckProblem,
  type AgentCheckResult,
  type AgentCheckState,
  type AgentCodeTool,
  type AgentDefinition,
  type AgentManifest,
  agentArtifactSchema,
  agentCodeDeclarations,
  agentManifestSchema,
  assignmentStartInputSchema,
  assignmentToolInputs,
  emailReplyInputSchema,
  emailSendInputSchema,
  pageLinkInputSchema,
  whatsappInfoInputSchema,
  whatsappSendInputSchema,
  whatsappTemplateSendInputSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { RetainerToolHost } from '../agent-sessions/tools.js';
import type { Caller } from '../caller.js';

/**
 * An agent's code between its save and its first call (agents-rebuild-step-2
 * §5): what `validation` holds about it, the types it is checked against, and
 * what the server checks of what it exports.
 */

const problem = z.object({
  code: z.string(),
  message: z.string(),
  line: z.number().optional(),
  column: z.number().optional(),
});
const validationSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('pending'),
    attempt: z.number().optional(),
    /** The check that is under way. A restore counts its attempts anew, so they do not tell. */
    checkId: z.string().optional(),
  }),
  z.object({
    status: z.literal('valid'),
    /** Unread here: one of an earlier protocol is compiled again before it runs. */
    artifact: z.unknown().optional(),
    manifest: agentManifestSchema.optional(),
  }),
  z.object({
    status: z.literal('invalid'),
    problems: z.array(problem).optional(),
    unavailable: z.boolean().optional(),
  }),
  z.object({ status: z.literal('replaced') }),
]);
export type AgentValidation = z.infer<typeof validationSchema>;
export const agentValidation = (raw: unknown): AgentValidation => validationSchema.parse(raw);

export const codeDigest = (code: string) => createHash('sha256').update(code).digest('hex');

/** The compiled code, if it is this exact source under the protocol the runner speaks. */
export function liveArtifact(code: string, validation: AgentValidation): AgentArtifact | null {
  if (validation.status !== 'valid') return null;
  const artifact = agentArtifactSchema.safeParse(validation.artifact);
  return artifact.success && artifact.data.sourceDigest === codeDigest(code) ? artifact.data : null;
}

/** What the version's code exports, or nothing for one without code. */
export const manifestOf = (raw: unknown): AgentManifest | null => {
  const validation = agentValidation(raw);
  return validation.status === 'valid' ? (validation.manifest ?? null) : null;
};

/** Whether a version may run without another check: it has no code, or its code passed. */
export const hasPassed = (raw: unknown) => agentValidation(raw).status === 'valid';

export function checkState(raw: unknown): {
  check: AgentCheckState;
  problems: AgentCheckProblem[];
} {
  const validation = agentValidation(raw);
  if (validation.status === 'pending') return { check: 'checking', problems: [] };
  if (validation.status === 'valid') return { check: 'passed', problems: [] };
  if (validation.status === 'replaced') return { check: 'replaced', problems: [] };
  return {
    check: validation.unavailable ? 'unavailable' : 'failed',
    problems: validation.problems ?? [],
  };
}

export const schemaOf = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;

/** The assignment tools code may call, with what each does to the world outside its run. */
export const STEP_TOOLS = [
  'history_read',
  'post_update',
  'notes_update',
  'wakeup_set',
  'wakeup_cancel',
  'watch_set',
  'watch_cancel',
] as const;

/** Everything `ctx` offers besides the extension tools of one agent (§4.2). */
export async function builtInCodeTools(
  host: RetainerToolHost | undefined,
  workspaceId: string,
): Promise<AgentCodeTool[]> {
  const caller: Caller = {
    workspaceId,
    actor: { type: 'agent', id: 'code-check' },
    scopes: ['read', 'write'],
  };
  const retainer = host ? await host.list(caller, [...AGENT_READ_TOOLS, ...AGENT_WRITE_TOOLS]) : [];
  const reads: readonly string[] = AGENT_READ_TOOLS;
  return [
    ...retainer.map(({ name, inputSchema }) => ({
      name,
      effect: reads.includes(name) ? ('read' as const) : ('write' as const),
      inputSchema: inputSchema as Record<string, unknown>,
    })),
    { name: 'email_send', effect: 'send', inputSchema: schemaOf(emailSendInputSchema) },
    { name: 'email_reply', effect: 'send', inputSchema: schemaOf(emailReplyInputSchema) },
    { name: 'whatsapp_send', effect: 'send', inputSchema: schemaOf(whatsappSendInputSchema) },
    {
      name: 'whatsapp_template_send',
      effect: 'send',
      inputSchema: schemaOf(whatsappTemplateSendInputSchema),
    },
    { name: AGENT_WHATSAPP_INFO, effect: 'read', inputSchema: schemaOf(whatsappInfoInputSchema) },
    { name: AGENT_PAGE_LINK, effect: 'write', inputSchema: schemaOf(pageLinkInputSchema) },
    {
      name: AGENT_PHONE_CALL,
      effect: 'send',
      inputSchema: schemaOf(assignmentToolInputs[AGENT_PHONE_CALL]),
    },
    ...STEP_TOOLS.map((name) => ({
      name,
      effect: name === 'history_read' ? ('read' as const) : ('write' as const),
      inputSchema: schemaOf(assignmentToolInputs[name]),
    })),
    {
      name: 'assignment_start',
      effect: 'write',
      inputSchema: schemaOf(assignmentStartInputSchema),
    },
  ];
}

/** The names `ctx` has for every agent, as `builtInCodeTools` describes them. */
export const CTX_TOOLS: readonly string[] = [
  ...AGENT_READ_TOOLS,
  ...AGENT_WRITE_TOOLS,
  'email_send',
  'email_reply',
  'whatsapp_send',
  'whatsapp_template_send',
  AGENT_WHATSAPP_INFO,
  AGENT_PAGE_LINK,
  AGENT_PHONE_CALL,
  ...STEP_TOOLS,
  'assignment_start',
  'model',
];

export const codeTypes = (
  builtIn: readonly AgentCodeTool[],
  extensions: readonly AgentCodeTool[],
) => agentCodeDeclarations([...builtIn, ...extensions]);

/** A code tool's input schema as the validator the server uses. Throws on one it cannot apply. */
export const codeInputValidator = (schema: Record<string, unknown>) =>
  z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);

/** What only the exports show, once the code compiled and loaded. */
export function exportProblems(
  definition: AgentDefinition,
  result: AgentCheckResult,
): AgentCheckProblem[] {
  const { manifest } = result;
  if (result.problems.length || !manifest) return result.problems;
  const problems: AgentCheckProblem[] = [];
  const taken = new Set<string>([
    ...AGENT_RESERVED_NAMES,
    ...(definition.extensionTools ?? []).map(({ name }) => name),
  ]);
  for (const { name, inputSchema } of manifest.tools) {
    if (taken.has(name))
      problems.push({
        code: 'name_taken',
        message: `tools.${name} has the name of a tool this agent already has. Rename it.`,
      });
    try {
      if (inputSchema.type !== 'object') throw new Error('the input must be an object');
      codeInputValidator(inputSchema);
    } catch (error) {
      problems.push({
        code: 'invalid_input_schema',
        message: `tools.${name}: ${error instanceof Error ? error.message : 'the input schema is not valid'}`,
      });
    }
  }
  const known = new Set<string>([...taken, ...manifest.tools.map(({ name }) => name)]);
  for (const name of definition.channels.phone?.tools ?? [])
    if (!known.has(name))
      problems.push({
        code: 'tool_missing',
        message: `channels.phone.tools names ${name}, which the code does not export.`,
      });
  for (const trigger of definition.triggers ?? [])
    if ('routine' in trigger.do && !manifest.routines.includes(trigger.do.routine))
      problems.push({
        code: 'routine_missing',
        message: `The trigger ${trigger.name} runs the routine ${trigger.do.routine}, which the code does not export.`,
      });
  return problems;
}
