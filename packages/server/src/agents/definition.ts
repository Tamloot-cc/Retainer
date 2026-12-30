import {
  AGENT_CODE_LIMITS,
  type AgentDefinition,
  agentDefinitionSchema,
  JOB_RUNTIME_LIMITS,
  type JobPlanRules,
} from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { JobGrantCeiling, JobLimits, JobVersion } from '../job-runtime/types.js';
import { recordMatches } from '../jobs/rules.js';
import { getSchema } from '../schema/compiled.js';
import type { ExtensionTools } from './extension-tools.js';
import type { MailAdapter, Mailbox, Mailboxes } from './mail.js';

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

/**
 * What the core reads from an agent's version (§4.2), built from its
 * definition. The grant is the server's: a caller never sends one.
 */
export async function versionColumns(
  tx: Tx,
  workspaceId: string,
  mailboxes: Mailboxes,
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
    const named = await definitionMailbox(tx, workspaceId, mailboxes, definition);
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
  if (definition.stop) {
    // Fails with `invalid_filter` when the filter does not fit the schema.
    const schema = await getSchema(tx, workspaceId);
    await recordMatches(
      tx,
      workspaceId,
      schema,
      definition.stop.objectTypeId,
      definition.stop.filter,
      NOWHERE,
    );
  }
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
