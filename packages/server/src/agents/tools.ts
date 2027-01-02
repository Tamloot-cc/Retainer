import {
  AGENT_ASSIGNMENT_TOOLS,
  AGENT_CALL_BRIEF,
  AGENT_CATALOG_TOOLS,
  AGENT_EMAIL_TOOLS,
  AGENT_ENDING_TOOLS,
  AGENT_PAGE_LINK,
  AGENT_PHONE_CALL,
  AGENT_READ_TOOLS,
  AGENT_SCHEMA_TOOL,
  AGENT_WEB_TOOLS,
  AGENT_WHATSAPP_INFO,
  AGENT_WHATSAPP_TEXT_MAX,
  AGENT_WHATSAPP_TOOLS,
  AGENT_WRITE_TOOLS,
  type AgentAssignmentTool,
  type AgentDefinition,
  type AgentManifest,
  type AgentRunTool,
  type AgentToolError,
  assignmentStartInputSchema,
  assignmentToolInputs,
  cutText,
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
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { DecidedCall } from '../job-runtime/decisions.js';
import { endsRun } from '../job-runtime/decisions.js';
import { findJobThreadOwner, lockJobThread } from '../job-runtime/delivery.js';
import {
  type JobAccountBinding,
  type JobAction,
  type JobTest,
  type JobThreadIdentity,
  type Json,
  jobAccountTarget,
} from '../job-runtime/types.js';
import { matchEmails } from '../records/participant-matches.js';
import { getSchema } from '../schema/compiled.js';
import { SendRefused } from './addresses.js';
import { codeInputValidator, STEP_TOOLS, schemaOf } from './code.js';
import { checkToolInput, type ListedTool } from './extension-tools.js';
import type { MailAdapter } from './mail.js';
import { decidePhoneCall } from './phone.js';
import { jobRules } from './rules.js';
import { decideWhatsApp } from './whatsapp.js';

/**
 * The tools of an agent (agents-rebuild-step-1 §6): what the model is offered,
 * how one of its calls becomes an action, and what it is shown for the result.
 */

const includes = <T extends string>(list: readonly T[], value: string): value is T =>
  list.some((item) => item === value);
export const isEndingTool = (tool: string | null) => !!tool && includes(AGENT_ENDING_TOOLS, tool);
export const isAssignmentTool = (tool: string): tool is AgentAssignmentTool =>
  includes(AGENT_ASSIGNMENT_TOOLS, tool);

const ASSIGNMENT_TOOL_DESCRIPTIONS: Record<AgentAssignmentTool, string> = {
  post_update:
    'Publish a finding for the whole workspace on Home and this agent’s page. Leave out private details. Do not use for questions.',
  notes_update:
    'Replace your notes with this whole text. The notes are in the prompt of every later run, however long the wait: write here promises you made and what members told you, not the agent’s instructions.',
  wakeup_set:
    'Wake this assignment at a time, with the reason you will read then. Pass `at` (a timestamp with its offset) or `inMinutes`.',
  wakeup_cancel: 'Cancel a pending wake-up by its ID.',
  watch_set:
    'Wake this assignment when a record changes. With a `condition` (a filter on the record’s fields) it fires once the record matches. If that already happened you get `{ fired: true }` now and no watch is left.',
  watch_cancel: 'Cancel a pending watch by its ID.',
  history_read:
    'Read older events, messages and actions of this assignment, newest first. Pass `before` from the previous page to go further back. `tools` keeps only the actions of those tools, those that your code called as well. With `callId` it reads what was said on that call instead, from its end backwards.',
  assignment_message:
    'Send a short message to another live assignment in this workspace, of this agent or another, by its ID. It wakes that assignment, which can answer you the same way.',
  action_resolve:
    'Settle one of your own actions whose result is unknown, after you checked: `done` if it arrived, `not_done` if it did not. Say what you checked in `evidence`.',
  call_brief_update:
    'Replace the text you are given when this person calls you. Say where things stand and what to do if they call, in up to 4,000 characters. Update it before you end a run in which something changed.',
  phone_call:
    'End this run and call a person from this agent’s number. Your voice on the line knows only `brief` and your phone instructions, so put in the brief who they are, why you call, what to find out and what you may agree to. `opening` is the first thing it says. The call’s result, with its transcript, wakes you.',
  wait: 'End this run and wait. `for` names what will wake you, which must exist: a pending wake-up or a schedule that comes to this assignment again (wakeup), a pending watch, a conversation you own by email or WhatsApp (reply), an open question (answer) or a phone call that is going on (call). When you have nothing to do and a routine is still due, wait for `routine`: it leaves the assignment to the routine, which does not wake you. `note` is the log line.',
  ask: 'End this run and ask a member a question. They get it with your options, and their answer wakes you.',
  finish:
    'End this run and the assignment. `outcome` says what came of it. Pending wake-ups and watches are cancelled.',
};

const EMAIL_TOOL_DESCRIPTIONS = {
  email_send:
    'Send a new email from this agent’s mailbox. It starts a new thread, which this assignment then owns: replies to it wake you as `message` events.',
  email_reply:
    'Reply in an email thread this assignment owns. `replyTo` is the event ID or the reply reference of the email being answered.',
};

const WHATSAPP_TOOLS = {
  whatsapp_send: {
    description: `Send a WhatsApp text of up to ${AGENT_WHATSAPP_TEXT_MAX} characters from this agent’s number. Allowed only while the person’s free text window is open: the context and whatsapp_info say until when. The conversation is then yours, and what they write wakes you as \`message\` events.`,
    inputSchema: whatsappSendInputSchema,
  },
  whatsapp_template_send: {
    description:
      'Send an approved WhatsApp template from this agent’s number, at any time. Pass a value for every variable. What they write back wakes you as `message` events.',
    inputSchema: whatsappTemplateSendInputSchema,
  },
};

const PAGE_LINK_DESCRIPTION =
  'Get the address of a published page, to put in a message. A page filled from a record needs that record, and shows what it says now, also after the message went out: change the record to change the page, and do not send the address again. The same page and record always give the same address.';

/** The model's caller for Retainer's own tools: the agent, acting in its assignment. */
export type ToolCaller = (assignment?: Caller['assignment']) => Caller;

/** Every agent can read what the record types look like, whatever its tools list. */
const hasTool = (definition: AgentDefinition, name: string) =>
  name === AGENT_SCHEMA_TOOL || includes(definition.tools, name);

/** What the model is offered, in a fixed order so the prompt's prefix stays the same. */
export async function toolList(
  host: RetainerToolHost | undefined,
  caller: Caller,
  definition: AgentDefinition,
  mailbox: boolean,
  own: { manifest?: AgentManifest | null; extensions?: readonly ListedTool[] } = {},
): Promise<AgentRunTool[]> {
  const listed = [...AGENT_READ_TOOLS, ...AGENT_WRITE_TOOLS].filter((name) =>
    hasTool(definition, name),
  );
  const retainer = host && listed.length ? await host.list(caller, listed) : [];
  return [
    ...retainer,
    ...AGENT_WEB_TOOLS.filter((name) => definition.tools.includes(name)).map((name) => ({
      name,
      hostedWeb: true,
      description:
        name === 'web_search'
          ? 'Search the public web for current information.'
          : 'Read a URL from a user message or search result.',
      inputSchema: { type: 'object' },
    })),
    ...AGENT_EMAIL_TOOLS.filter((name) => mailbox && definition.tools.includes(name)).map(
      (name) => ({
        name,
        description: EMAIL_TOOL_DESCRIPTIONS[name],
        inputSchema: schemaOf(name === 'email_send' ? emailSendInputSchema : emailReplyInputSchema),
      }),
    ),
    ...AGENT_WHATSAPP_TOOLS.filter(
      (name) => definition.channels.whatsapp && definition.tools.includes(name),
    ).map((name) => ({
      name,
      description: WHATSAPP_TOOLS[name].description,
      inputSchema: schemaOf(WHATSAPP_TOOLS[name].inputSchema),
    })),
    ...(definition.channels.whatsapp
      ? [
          {
            name: AGENT_WHATSAPP_INFO,
            description:
              'The WhatsApp templates of the workspace in full, with their variables. With `to` also whether free text can be sent to that number now, and which assignment owns the chat.',
            inputSchema: schemaOf(whatsappInfoInputSchema),
          },
        ]
      : []),
    ...(definition.tools.includes(AGENT_PAGE_LINK)
      ? [
          {
            name: AGENT_PAGE_LINK,
            description: PAGE_LINK_DESCRIPTION,
            inputSchema: schemaOf(pageLinkInputSchema),
          },
        ]
      : []),
    ...(own.extensions ?? [])
      .filter(({ codeOnly }) => !codeOnly)
      .map(({ name, tool }) => ({
        name,
        description: tool.description,
        inputSchema: tool.inputSchema as Record<string, unknown>,
      })),
    ...(own.manifest?.tools ?? []).map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema: inputSchema as Record<string, unknown>,
    })),
    ...AGENT_ASSIGNMENT_TOOLS.filter((name) =>
      name === AGENT_CALL_BRIEF
        ? definition.channels.phone
        : name === AGENT_PHONE_CALL
          ? // Only an agent told to call people is offered it. Answering needs the number alone.
            definition.channels.phone && definition.tools.includes(name)
          : true,
    ).map((name) => ({
      name,
      description: ASSIGNMENT_TOOL_DESCRIPTIONS[name],
      inputSchema: schemaOf(assignmentToolInputs[name]),
    })),
  ];
}

export type DecideContext = {
  workspaceId: string;
  jobId: string;
  definition: AgentDefinition;
  mail?: { adapter: MailAdapter; account: JobAccountBinding } | undefined;
  /** The extension tools the definition lists, as they are installed now. */
  extensions?: readonly ListedTool[];
  /** What the version's code exports. */
  manifest?: AgentManifest | null;
  /** Set in a test, which claims no thread and may have been given a made-up email. */
  test?: JobTest | undefined;
  /** Asked for by the agent's code, which may use every built-in tool of its `ctx`. */
  code?: boolean;
};
export type Decided = {
  call: DecidedCall;
  /** A reply's thread, claimed for the assignment once the call is reserved. */
  thread?: { identity: JobThreadIdentity; messageIds: string[] };
};

const refused = (
  tool: string,
  id: string | undefined,
  input: unknown,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Decided => ({
  call: {
    operation: { kind: 'agent_tool', operation: tool, effect: 'read' },
    input: (input ?? null) as Json,
    call: { tool, ...(id !== undefined && { id }) },
    refused: { code, result: { message, ...details } as Json },
  },
});

/** Whom a mail reaches: each address, and the records that own it. */
export async function mailTargets(tx: Tx, workspaceId: string, recipients: readonly string[]) {
  const matches = await matchEmails(tx, workspaceId, await getSchema(tx, workspaceId), recipients);
  return [
    ...new Set(
      recipients.flatMap((address) => {
        // The address stays a target beside its records: it may gain or lose a record later.
        const records = matches.get(address)?.live ?? [];
        return [`email:${address}`, ...records.map((id) => `record:${id}`)];
      }),
    ),
  ].sort();
}

/**
 * One tool call of the model as the action it will be (§5.1 step 4): its
 * operation, its provider input and whom it reaches. The model supplies none of
 * the targets. A call that cannot be made keeps its place, refused.
 */
export async function decideCall(
  tx: Tx,
  ctx: DecideContext,
  { id, tool, input }: { id?: string | undefined; tool: string; input: unknown },
): Promise<Decided> {
  const call = { tool, ...(id !== undefined && { id }) };
  const bad = (message: string, details?: Record<string, unknown>) =>
    refused(tool, id, input, 'invalid_input', message, details);
  if (ctx.code && tool === 'assignment_start') {
    const parsed = assignmentStartInputSchema.safeParse(input ?? {});
    if (!parsed.success) return bad(z.prettifyError(parsed.error));
    return {
      call: {
        operation: { kind: 'agent_tool', operation: tool, effect: 'write' },
        input: parsed.data as Json,
        call,
      },
    };
  }
  if (isAssignmentTool(tool)) {
    if (ctx.code && !includes(STEP_TOOLS, tool) && tool !== AGENT_PHONE_CALL)
      return bad(`ctx has no ${tool}.`);
    if ((tool === AGENT_CALL_BRIEF || tool === AGENT_PHONE_CALL) && !ctx.definition.channels.phone)
      return bad('This agent has no phone number.');
    if (tool === AGENT_PHONE_CALL && !ctx.code && !ctx.definition.tools.includes(tool))
      return bad(`This agent has no tool named ${tool}.`);
    const parsed = assignmentToolInputs[tool].safeParse(input ?? {});
    if (!parsed.success) return bad(z.prettifyError(parsed.error));
    if (tool === AGENT_PHONE_CALL)
      try {
        const placed = await decidePhoneCall(
          tx,
          ctx.workspaceId,
          ctx.jobId,
          ctx.definition,
          assignmentToolInputs[AGENT_PHONE_CALL].parse(parsed.data),
        );
        return {
          call: { operation: { kind: 'call', operation: tool }, ...placed, rules: jobRules, call },
        };
      } catch (error) {
        if (!(error instanceof SendRefused)) throw error;
        return refused(tool, id, input, error.code, error.message, error.told);
      }
    return {
      call: {
        operation: {
          kind: 'agent_tool',
          operation: tool,
          effect: tool === 'history_read' ? 'read' : 'write',
          // A message to another assignment reaches beyond this one, so it counts as an effect.
          ...(tool !== 'assignment_message' &&
            tool !== 'post_update' &&
            tool !== 'history_read' && { own: true as const }),
        },
        input: parsed.data as Json,
        call,
      },
    };
  }
  const fn = ctx.code ? undefined : ctx.manifest?.tools.find(({ name }) => name === tool);
  if (fn) {
    const parsed = codeInputValidator(fn.inputSchema).safeParse(input ?? {});
    if (!parsed.success) return bad(z.prettifyError(parsed.error));
    return {
      call: {
        operation: { kind: 'function', operation: tool },
        input: (input ?? {}) as Json,
        call,
      },
    };
  }
  const listed = ctx.extensions?.find(({ name }) => name === tool);
  if (listed && (ctx.code || !listed.codeOnly)) {
    try {
      checkToolInput(listed.tool, input ?? {});
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return bad(error.message, error.details as Record<string, unknown> | undefined);
    }
    const { account, owner } = listed;
    if (!account)
      return refused(
        tool,
        id,
        input,
        'account_unavailable',
        listed.moved
          ? `The agent now uses another ${listed.tool.extension} account than this call began with, so the call cannot go on with it.`
          : owner
            ? `${owner}’s ${listed.tool.extension} account is not connected.`
            : `${listed.tool.extension} is not connected in this workspace.`,
        { ...(owner && !listed.moved && { reconnect: owner }) },
      );
    return {
      call: {
        operation: { kind: 'tool', operation: tool },
        input: (input ?? {}) as Json,
        // An unknown booking holds the next one on the same account.
        ...(listed.tool.effect !== 'read' && {
          targets: [jobAccountTarget(account)],
        }),
        ...(listed.tool.effect === 'send' && { rules: jobRules }),
        call,
      },
    };
  }
  if (ctx.definition.extensionTools?.some((o) => o.name === tool && (ctx.code || !o.codeOnly)))
    return refused(
      tool,
      id,
      input,
      'account_unavailable',
      `The extension that provides ${tool} is turned off or not installed in this workspace.`,
    );
  if (tool === AGENT_WHATSAPP_INFO) {
    if (!ctx.definition.channels.whatsapp) return bad('This agent has no WhatsApp number.');
    const parsed = whatsappInfoInputSchema.safeParse(input ?? {});
    if (!parsed.success) return bad(z.prettifyError(parsed.error));
    return {
      call: {
        operation: { kind: 'agent_tool', operation: tool, effect: 'read' },
        input: parsed.data as Json,
        call,
      },
    };
  }
  if (ctx.code ? !includes(AGENT_CATALOG_TOOLS, tool) : !hasTool(ctx.definition, tool))
    return bad(ctx.code ? `ctx has no ${tool}.` : `This agent has no tool named ${tool}.`);
  if (tool === AGENT_PAGE_LINK) {
    const parsed = pageLinkInputSchema.safeParse(input ?? {});
    if (!parsed.success) return bad(z.prettifyError(parsed.error));
    return {
      call: {
        operation: { kind: 'agent_tool', operation: tool, effect: 'write' },
        input: parsed.data as Json,
        call,
      },
    };
  }
  if (includes(AGENT_READ_TOOLS, tool) || includes(AGENT_WRITE_TOOLS, tool))
    return {
      call: {
        operation: {
          kind: 'agent_tool',
          operation: tool,
          effect: includes(AGENT_READ_TOOLS, tool) ? 'read' : 'write',
        },
        input: (input ?? {}) as Json,
        call,
      },
    };
  if (includes(AGENT_WHATSAPP_TOOLS, tool))
    try {
      const send = await decideWhatsApp(
        tx,
        ctx.workspaceId,
        ctx.jobId,
        ctx.definition,
        tool,
        input ?? {},
      );
      return {
        call: { operation: { kind: 'whatsapp', operation: tool }, ...send, rules: jobRules, call },
      };
    } catch (error) {
      if (!(error instanceof SendRefused)) throw error;
      return refused(tool, id, input, error.code, error.message, error.told);
    }
  if (!ctx.mail) return bad('This agent has no mailbox.');
  const parsed =
    tool === 'email_send'
      ? emailSendInputSchema.safeParse(input)
      : emailReplyInputSchema.safeParse(input);
  if (!parsed.success) return bad(z.prettifyError(parsed.error));
  try {
    const mail = await ctx.mail.adapter.resolve(
      tx,
      ctx.workspaceId,
      ctx.mail.account,
      { tool, input: parsed.data } as Parameters<MailAdapter['resolve']>[3],
      ctx.test?.email,
    );
    if (mail.thread) {
      // Held until this transaction ends, so two assignments cannot both take the thread.
      await lockJobThread(tx, ctx.workspaceId, mail.thread.identity);
      const owner = await findJobThreadOwner(
        tx,
        ctx.workspaceId,
        mail.thread.identity,
        mail.thread.messageIds,
      );
      if (owner?.live && owner.jobId !== ctx.jobId) {
        const [other] = await tx<{ goal: string | null }[]>`select input->>'goal' as goal
          from jobs where workspace_id=${ctx.workspaceId} and id=${owner.jobId}`;
        return refused(tool, id, input, 'address_owned', 'Another assignment owns this thread.', {
          owner: { assignmentId: owner.jobId, goal: other?.goal ?? null },
        });
      }
    }
    return {
      call: {
        operation: { kind: 'tool', operation: mail.operation },
        input: mail.input,
        ...(mail.resolvedInput !== undefined && { resolvedInput: mail.resolvedInput }),
        targets: await mailTargets(tx, ctx.workspaceId, mail.recipients),
        account: ctx.mail.account,
        rules: jobRules,
        call,
      },
      ...(mail.thread && !ctx.test && { thread: mail.thread }),
    };
  } catch (error) {
    if (!(error instanceof AppError) || endsRun(error)) throw error;
    return bad(error.message, error.details as Record<string, unknown> | undefined);
  }
}

/** The core's own codes, renamed where a tool returns them (§6.3). */
const RENAMED: Record<string, string> = {
  job_thread_owned: 'address_owned',
  job_send_limit: 'limit_reached',
  invalid_stop_rule: 'stopped',
  stop_rule: 'stopped',
  invalid_filter: 'invalid_input',
  validation_error: 'invalid_input',
};
const MESSAGES: Record<string, [message: string, fix: string]> = {
  address_owned: [
    'Another assignment owns this conversation.',
    'Message that assignment with assignment_message. By email you can also start a new thread with email_send.',
  ],
  limit_reached: [
    'A limit of this assignment or of this run is reached.',
    'Do no more of this. End the run with wait, ask or finish; ask a member if the limit should be raised.',
  ],
  stopped: [
    'The stop rule matches the record this assignment is about.',
    'Send nothing more. End with finish and say why.',
  ],
  invalid_stop_rule: [
    'The stop rule cannot be read.',
    'Send nothing. Work resumes after the rule is fixed.',
  ],
  send_gap: [
    'The gap this agent keeps between unprompted sends to this person has not passed.',
    'Set a wake-up for when it opens and wait.',
  ],
  intent_conflict: [
    'This call differs from the one saved under the same identity.',
    'Do not repeat it. End the run and ask a member.',
  ],
  effect_unresolved: [
    'An earlier send to this person has an unknown result, so this one is held back.',
    'Do not reword or resend. Check whether the earlier one arrived and settle it with action_resolve, or ask a member.',
  ],
  wait_without_wake: [
    'Nothing would wake this assignment.',
    'Set a wake-up or a watch first, or end with ask or finish.',
  ],
  unread_events: [
    'Events arrived after the ones you had read.',
    'Read the new events and decide again.',
  ],
  watch_already_fired: [
    'A watch you set in this answer had already happened, so no watch was left.',
    'Read its result. Then set the watch again if you still need it, and end the run again.',
  ],
  ending_with_failed_call: [
    'Another call in the same answer did not succeed, so the run did not end.',
    'Read the results, then end the run again when you are done.',
  ],
  invalid_input: ['The input is not valid.', 'Correct the input and call the tool again.'],
  channel_off: ['This channel is turned off for this assignment.', 'End the run and ask a member.'],
  call_in_progress: [
    'A phone call with this person is going on.',
    'End the run with wait and `for: "call"`. The call’s result wakes you, and nothing is lost: do then what is still needed.',
  ],
  call_prompt_too_long: [
    'The brief is too long to speak from.',
    'Call phone_call again with a shorter brief and opening.',
  ],
  calls_busy: [
    'No more calls can be placed now: every line is taken, or today’s call minutes are used.',
    'Set a wake-up to try again later, or reach them another way.',
  ],
  call_refused: [
    'The call could not be placed.',
    'Check the number. Do not call it again unchanged; reach them another way or ask a member.',
  ],
  call_ended: [
    'The call ended before this was carried out.',
    'It did not happen. Do it now if it is still needed.',
  ],
  agent_paused: ['The agent was paused.', 'Nothing more can be done now.'],
  channel_unavailable: [
    'The number this agent uses cannot be used now.',
    'Do not try another number. Go on by another channel you have, or ask a member: an operator assigns numbers.',
  ],
  whatsapp_window_closed: [
    'Free text cannot be sent to this person now.',
    'Send one of the templates with whatsapp_template_send, or reach them another way. Their next message opens free text again.',
  ],
  whatsapp_invalid_variables: [
    'The variables do not fit the template.',
    'Pass exactly the variables the template takes, each with a value.',
  ],
  whatsapp_template_unavailable: [
    'The template cannot be sent.',
    'Choose another one from whatsapp_info, or ask a member to register it again.',
  ],
  slot_unavailable: [
    'That time is taken, or cannot be confirmed as free.',
    'Nothing was saved. Read the calendar again and offer another time.',
  ],
  page_not_published: [
    'This page is not published, so its address would not open.',
    'Go on without it and ask a member to publish it.',
  ],
  page_record_required: [
    'This page is filled from a record.',
    'Call page_link again with record, the ID of the one this address is for.',
  ],
  page_link_closed: [
    'A member stopped this address.',
    'Do not send it. Ask a member whether there should be a new one.',
  ],
  account_unavailable: [
    'The account this tool uses is not connected.',
    'Go on without it, or ask the member who owns it to reconnect it in Retainer.',
  ],
  continued: [
    'An earlier call of this function is still open, so this one did not run.',
    'Do not call it again. The earlier call goes on by itself and its result reaches you as an event.',
  ],
  call_continues: [
    'A function you called goes on now that its step is settled.',
    'Read its result first, then end the run again.',
  ],
  refused: [
    'The function refused this call.',
    'Read why, and correct the input or go another way.',
  ],
  function_failed: [
    'The function failed.',
    'Steps listed as done happened. Do not repeat the call unchanged; ask a member if it stays broken.',
  ],
  function_ended: ['The function failed before this step was carried out.', 'It did not happen.'],
  function_stopped: [
    'A step of this function has an unknown result, so nothing after it runs.',
    'Settle that step first.',
  ],
  result_too_large: ['The result is too large.', 'Narrow the request.'],
  code_outdated: [
    'This agent’s code no longer runs on this release of Retainer.',
    'Ask a member to save a new version of the agent.',
  ],
  dropped: ['A member dropped this call.', 'Do not repeat it unless you are asked to.'],
  timed_out: ['It took too long.', 'Go on without it.'],
  job_closed_before_dispatch: [
    'The assignment ended before this was carried out.',
    'Nothing happened. Do not repeat it.',
  ],
};

/** What the model is shown for a call: its result, or `{ error: { code, message, fix } }`. */
export function toolOutput(action: JobAction): unknown {
  if (action.status === 'done') return action.result ?? {};
  const details =
    action.result && typeof action.result === 'object' && !Array.isArray(action.result)
      ? (action.result as Record<string, unknown>)
      : {};
  if (action.status !== 'failed') {
    if (action.kind === 'function')
      return {
        error: {
          code: 'effect_unresolved',
          message: 'The function stopped at a step whose result is unknown. It may have happened.',
          fix: 'Do not call it again. It goes on by itself once that step is settled by a receipt, a member or action_resolve.',
          actionId: action.id,
          ...details,
        },
      };
    return {
      error: {
        code: 'effect_unresolved',
        message: 'The result of this call is unknown. It may have happened.',
        fix: 'Do not repeat it. It is in your open items until a receipt, a member or action_resolve settles it.',
        actionId: action.id,
      },
    };
  }
  const raw = action.error_code ?? 'failed';
  const code = RENAMED[raw] ?? raw;
  const { message: said, ...rest } = details;
  const [message, fix] = MESSAGES[code] ?? [
    'The call failed.',
    rest.details
      ? 'Read details, correct the input and call the tool again. If it cannot be corrected, try another way or ask a member.'
      : 'Do not repeat it unchanged. Try another way or ask a member.',
  ];
  const error: AgentToolError & Record<string, unknown> = {
    code,
    message: typeof said === 'string' && said ? said : message,
    fix,
    ...rest,
    ...(raw === 'job_send_limit' && { limit: 'sends' }),
  };
  return { error };
}

/** A failed call's code, and what went wrong with it in one text. */
export function toolFailure(action: JobAction) {
  const { error } = toolOutput(action) as {
    error: AgentToolError & { details?: Record<string, unknown> };
  };
  // Retainer's tools give their facts in details, the agent's own tools beside the message.
  const { code, message, fix, details, ...beside } = error;
  const facts = { ...beside, ...details };
  const text = [
    message,
    Object.keys(facts).length ? JSON.stringify(facts) : '',
    // The general advice is for a model. Code has its own way on.
    MESSAGES[code] ? fix : '',
  ];
  return { code, message: cutText(text.filter(Boolean).join(' '), 4000) };
}
