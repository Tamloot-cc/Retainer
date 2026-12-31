import {
  AGENT_ASSIGNMENT_TOOLS,
  AGENT_CATALOG_TOOLS,
  AGENT_CODE_LIMITS,
  AGENT_EMAIL_TOOLS,
  AGENT_PHONE_CALL,
  AGENT_READ_TOOLS,
  AGENT_WHATSAPP_TOOLS,
  AGENT_WRITE_TOOLS,
  type AgentDefinition,
  agentDefinitionSchema,
  JOB_RUNTIME_LIMITS,
  type JobPlanRules,
} from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { JobGrantCeiling, JobLimits, JobVersion } from '../job-runtime/types.js';
import { agentIssues, invalidJobFilter } from '../records/agent-schema.js';
import { memberReferences } from '../records/members.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import type { ExtensionTools } from './extension-tools.js';
import type { MailAdapter, Mailbox, Mailboxes } from './mail.js';
import { recordMatches } from './rules.js';
import { leavesRoomForBrief, VOICEMAIL_TOOL } from './speaker.js';
import { agentNumber } from './whatsapp.js';

/** The model an agent runs on unless its definition names one. */
export const DEFAULT_AGENT_MODEL = 'anthropic/claude-sonnet-5-6';

/**
 * The plan-era columns an agent's version has no use for (§13). The goal is
 * each assignment's own, and an assignment ends when its agent says so.
 */
export const PLAN_ERA = {
  goal: 'Each assignment has its own goal.',
  completionCriteria: 'The agent ends the assignment with finish.',
  inputSchema: {},
} as const;

export type VersionPorts = {
  mailboxes: Mailboxes;
  extensions?: ExtensionTools | undefined;
  /**
   * The voices agents can speak with, none without a voice runtime. Absent where
   * a process cannot tell: whoever saved the version did.
   */
  voices?: readonly string[] | undefined;
};

const NOWHERE = '00000000-0000-0000-0000-000000000000';

/** The adapter and the mailbox a definition names, as the mailbox stands now. */
export async function definitionMailbox(
  tx: Tx,
  workspaceId: string,
  mailboxes: Mailboxes,
  definition: AgentDefinition,
): Promise<{ adapter: MailAdapter; mailbox: Mailbox | undefined } | undefined> {
  const email = definition.channels.email;
  if (!email) return undefined;
  const adapter = mailboxes[email.provider];
  if (!adapter) return undefined;
  return { adapter, mailbox: await adapter.mailbox(tx, workspaceId, email.accountId) };
}

/** What logs a chat on the timeline: the event type the workspace binds for conversations. */
export async function conversationType(tx: Tx, workspaceId: string) {
  const bound = (await readWorkspaceBindings(tx, workspaceId))?.conversation.object;
  const type = bound ? (await getSchema(tx, workspaceId)).objectsById.get(bound) : undefined;
  return type?.isEvent && type.state.status === 'active' ? type : undefined;
}

/** Whether what a definition says of WhatsApp can be used now. Also asked as an agent is turned on. */
export async function checkWhatsApp(tx: Tx, workspaceId: string, definition: AgentDefinition) {
  const channel = definition.channels.whatsapp;
  if (!channel) {
    if (definition.tools.some((tool) => tool.startsWith('whatsapp_')))
      throw new AppError(
        422,
        'whatsapp_number_required',
        'The WhatsApp tools need a number. Set channels.whatsapp, or take them out of tools.',
      );
    if (
      definition.code &&
      /\bctx\s*\.\s*whatsapp_(send|template_send|info)\b/.test(definition.code)
    )
      throw new AppError(
        422,
        'whatsapp_number_required',
        'The code uses WhatsApp, which needs a number. Set channels.whatsapp.',
      );
    return;
  }
  const number = await agentNumber(tx, workspaceId, channel.numberId);
  if (!number?.whatsapp)
    throw new AppError(
      422,
      'channel_unavailable',
      number
        ? `WhatsApp is turned off on ${number.number}. An operator can turn it on.`
        : 'The workspace has no number with this ID. The agent capabilities list its numbers, and an operator assigns them.',
      { numberId: channel.numberId },
    );
  if (!(await conversationType(tx, workspaceId)))
    throw new AppError(
      422,
      'conversation_type_required',
      'WhatsApp conversations are logged on the timeline, so the workspace must first bind its conversation event type. Read the guide discover_schema for how.',
    );
}

const phoneRefused = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(422, code, message, details);

/** Whether what a definition says of the phone can be used now. Also asked as an agent is turned on. */
export async function checkPhone(
  tx: Tx,
  workspaceId: string,
  definition: AgentDefinition,
  { voices, extensions }: Pick<VersionPorts, 'voices' | 'extensions'>,
) {
  const phone = definition.channels.phone;
  if (!phone) {
    if (
      definition.tools.includes(AGENT_PHONE_CALL) ||
      (definition.code && /\bctx\s*\.\s*phone_call\b/.test(definition.code))
    )
      throw phoneRefused(
        'phone_number_required',
        'Calling needs a number. Set channels.phone, or take phone_call out of tools and code.',
      );
    return;
  }
  const { numberId, voice, tools = [] } = phone;
  if (voices && !voices.length)
    throw phoneRefused(
      'channel_unavailable',
      'This installation has no voice runtime, so its agents cannot take or place calls. An operator sets it up. Take channels.phone out until then.',
    );
  if (!(await agentNumber(tx, workspaceId, numberId)))
    throw phoneRefused(
      'channel_unavailable',
      'The workspace has no number with this ID. The agent capabilities list its numbers, and an operator assigns them.',
      { numberId },
    );
  if (voice && voices && !voices.includes(voice))
    throw phoneRefused('voice_unavailable', `There is no voice named ${voice}.`, { voices });
  if (!(await conversationType(tx, workspaceId)))
    throw phoneRefused(
      'conversation_type_required',
      'Calls are logged on the timeline, so the workspace must first bind its conversation event type. Read the guide discover_schema for how.',
    );
  const builtIn: readonly string[] = [...AGENT_READ_TOOLS, ...AGENT_WRITE_TOOLS];
  const known: readonly string[] = [...AGENT_CATALOG_TOOLS, ...AGENT_ASSIGNMENT_TOOLS];
  const listed = (await extensions?.listed(tx, workspaceId, definition)) ?? [];
  for (const name of tools) {
    if (builtIn.includes(name)) continue;
    const extension = definition.extensionTools?.find((tool) => tool.name === name);
    const problem =
      name === VOICEMAIL_TOOL
        ? 'has the name of the tool that hangs up on a mailbox. Give it another'
        : known.includes(name)
          ? 'sends, calls or manages the assignment, which a run does after the call'
          : extension?.codeOnly
            ? 'is only for the agent’s code'
            : listed.find((tool) => tool.name === name)?.tool.effect === 'send'
              ? 'sends something, which a run does after the call'
              : // What the code exports is checked with the code.
                extension || definition.code
                ? undefined
                : 'is no tool of this agent';
    if (problem)
      throw phoneRefused('invalid_input', `channels.phone.tools: ${name} ${problem}.`, {
        tool: name,
      });
  }
  if (!(await leavesRoomForBrief(phone)))
    throw phoneRefused(
      'call_prompt_too_long',
      'channels.phone.instructions leave no room for what a call is about. Shorten them.',
    );
}

/** The record type of the start button, and the members whose schedule is only in records. */
async function checkNamed(tx: Tx, workspaceId: string, definition: AgentDefinition) {
  const { recordAction, recordsOnlyMembers = [] } = definition;
  if (recordAction) {
    const type = (await getSchema(tx, workspaceId)).objectsById.get(recordAction.objectTypeId);
    if (type?.state.status !== 'active')
      throw new AppError(
        422,
        'invalid_input',
        'recordAction.objectTypeId is no record type of this workspace. recordTypes in the agent capabilities has them.',
        { objectTypeId: recordAction.objectTypeId },
      );
  }
  const members = await memberReferences(tx, recordsOnlyMembers);
  const unknown = recordsOnlyMembers.filter((id) => members[id]?.status !== 'active');
  if (unknown.length)
    throw new AppError(
      422,
      'invalid_input',
      'recordsOnlyMembers takes the IDs of active members. list_members has them.',
      { members: unknown },
    );
}

/** Refuses a definition whose stop rule, triggers or record action no longer fit the schema. */
export function checkReferences(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  definition: AgentDefinition,
) {
  const issues = agentIssues(tx, workspaceId, schema, definition);
  if (issues.length)
    throw invalidJobFilter(issues.map(({ path, message }) => `${path} ${message}`).join('. '));
}

/**
 * What the core reads from an agent's version (§4.2), built from its
 * definition. The grant is the server's: a caller never sends one.
 */
export async function versionColumns(
  tx: Tx,
  workspaceId: string,
  ports: VersionPorts,
  definition: AgentDefinition,
): Promise<{ limits: JobLimits; rules: JobPlanRules | null; grant: JobGrantCeiling }> {
  if (
    definition.code &&
    !definition.channels.email &&
    /\bctx\s*\.\s*email_(send|reply)\b/.test(definition.code)
  )
    throw new AppError(
      422,
      'mailbox_required',
      'The code sends email, which needs a mailbox. Set channels.email.',
    );
  const email = definition.channels.email;
  if (email) {
    const named = await definitionMailbox(tx, workspaceId, ports.mailboxes, definition);
    const mailbox = named?.mailbox;
    if (!named || !mailbox)
      throw new AppError(
        422,
        'mailbox_unavailable',
        'Ask a workspace admin to enable Resend Inbox, then use its active installation ID.',
        { provider: email.provider, accountId: email.accountId },
      );
  } else if (definition.tools.some((tool) => tool === 'email_send' || tool === 'email_reply'))
    throw new AppError(
      422,
      'mailbox_required',
      'The email tools need a mailbox. Set channels.email, or take email_send and email_reply out of tools.',
    );
  await checkWhatsApp(tx, workspaceId, definition);
  await checkPhone(tx, workspaceId, definition, ports);
  await checkNamed(tx, workspaceId, definition);
  const schema = await getSchema(tx, workspaceId);
  checkReferences(tx, workspaceId, schema, definition);
  if (definition.stop)
    // The filter compiles by now. This has Postgres read it once too.
    await recordMatches(
      tx,
      workspaceId,
      schema,
      definition.stop.objectTypeId,
      definition.stop.filter,
      NOWHERE,
    );
  const rules: JobPlanRules = {
    ...(definition.stop && { stopWhen: definition.stop }),
    ...(definition.sendGapHours !== undefined && { sendGapHours: definition.sendGapHours }),
  };
  return {
    limits: {
      maxDays: definition.limits.days,
      maxRuns: definition.limits.runs,
      maxSends: definition.limits.sends,
      runSeconds: definition.code
        ? AGENT_CODE_LIMITS.runSeconds
        : JOB_RUNTIME_LIMITS.defaultRunSeconds,
    },
    rules: Object.keys(rules).length ? rules : null,
    grant: {
      records: [],
      model: false,
      tools: [],
    },
  };
}

/**
 * The accounts and tools of the pinned version, resolved again at claim. A lost
 * mailbox stops the assignment. A lost extension account only fails its tools.
 */
export function bindAgentAccounts(mailboxes: Mailboxes, extensions?: ExtensionTools) {
  return async (tx: Tx, ws: string, version: JobVersion) => {
    const definition = agentDefinitionSchema.parse(version.definition);
    const listed = await extensions?.bind(tx, ws, definition);
    const { accounts = [], tools = [], optionalAccounts = [] } = listed ?? {};
    if (!definition.channels.email) return { accounts, tools, optionalAccounts };
    const named = await definitionMailbox(tx, ws, mailboxes, definition);
    if (!named?.mailbox) return null;
    return {
      accounts: [named.mailbox.account, ...accounts],
      tools: [...named.mailbox.tools, ...tools],
      optionalAccounts,
    };
  };
}

const BUILT_IN_SENDS: readonly string[] = [
  ...AGENT_EMAIL_TOOLS,
  ...AGENT_WHATSAPP_TOOLS,
  AGENT_PHONE_CALL,
];

/** Code can enforce a prerequisite only on paths that actually use it. */
export function builderWarnings(
  definition: AgentDefinition,
  extensionSends: string[] = [],
): string[] {
  const warnings: string[] = [];
  if (definition.channels.phone && (definition.channels.email || definition.channels.whatsapp)) {
    warnings.push(
      'During a call, the voice cannot send a message. Give the next run a tool for each promised delivery, including extra channels. Test a completed call and check the held sends before relying on the promise.',
    );
  }
  if (!definition.code) return warnings;
  const direct = [
    ...definition.tools.filter((name) => BUILT_IN_SENDS.includes(name)),
    ...extensionSends,
  ];
  if (direct.length)
    warnings.push(
      `The model can call ${direct.join(', ')} directly without running your code. If a send depends on a check, remove every direct route to that send and expose a checked tool instead. For extensions, set codeOnly: true. Review phone tools and routines too.`,
    );
  return warnings;
}
