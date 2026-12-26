import { createHash } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import {
  CUSTOMER_FILE_BYTES,
  type CustomerActionResult,
  type CustomerFinish,
  type CustomerLineJob,
  type CustomerRuntimeApi,
  type CustomerSession,
} from '@retainer/shared';
import { errorFields, logEvent } from './logger.js';

type Args = Record<string, unknown>;
type Call = { id: string; name: string; input: Args };
type ModelFile = { mediaType: string; data: Uint8Array };
type ModelMessage =
  | { role: 'user' | 'assistant'; text: string; file?: ModelFile }
  | { calls: Call[]; text: string }
  | { results: Array<Call & { result: CustomerActionResult }> };
type Usage = Required<NonNullable<CustomerFinish['usage']>>;
export type CustomerTextModel = (
  session: CustomerSession,
  messages: ModelMessage[],
  signal: AbortSignal,
) => Promise<{ text: string; calls: Call[]; usage: Usage }>;
type Action = (
  name: string,
  key: string,
  input: Args,
  signal: AbortSignal,
) => Promise<CustomerActionResult>;

const CACHED = { type: 'ephemeral' } as const;

/** The instructions as system blocks, the part every customer shares cached on its own. */
function systemBlocks({ instructions, sharedLength }: CustomerSession) {
  const blocks = [];
  if (sharedLength > 0)
    blocks.push({
      role: 'system' as const,
      content: instructions.slice(0, sharedLength),
      providerOptions: { anthropic: { cacheControl: CACHED } },
    });
  const own = instructions.slice(sharedLength).trimStart();
  if (own) blocks.push({ role: 'system' as const, content: own });
  return blocks;
}

export function anthropicCustomerModel(): CustomerTextModel {
  const anthropic = createAnthropic();
  return async (session, messages, abortSignal) => {
    const model = anthropic(session.model.model);
    type Prompt = Parameters<typeof model.doGenerate>[0]['prompt'];
    const prompt: Prompt = systemBlocks(session);
    for (const message of messages) {
      if ('calls' in message) {
        prompt.push({
          role: 'assistant',
          content: [
            ...(message.text ? [{ type: 'text' as const, text: message.text }] : []),
            ...message.calls.map((call) => ({
              type: 'tool-call' as const,
              toolCallId: call.id,
              toolName: call.name,
              input: call.input,
            })),
          ],
        });
      } else if ('results' in message) {
        prompt.push({
          role: 'tool',
          content: message.results.map(({ id, name, result }) => ({
            type: 'tool-result',
            toolCallId: id,
            toolName: name,
            output: { type: 'text', value: JSON.stringify(result) },
          })),
        });
      } else {
        const text = { type: 'text' as const, text: message.text };
        if (message.role === 'assistant') prompt.push({ role: 'assistant', content: [text] });
        else
          prompt.push({
            role: 'user',
            content: message.file
              ? [
                  {
                    type: 'file',
                    mediaType: message.file.mediaType,
                    data: { type: 'data', data: message.file.data },
                  },
                  text,
                ]
              : [text],
          });
      }
    }
    const response = await model.doGenerate({
      prompt,
      abortSignal,
      // Thinking counts against this too. `replyLength` holds the reply itself.
      maxOutputTokens: 4000,
      providerOptions: {
        anthropic: {
          effort: 'medium',
          // Automatic caching too: each step after an action reads the one before it.
          ...(session.tools.length > 0 && { cacheControl: CACHED }),
        },
      },
      tools: session.tools.map((tool) => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      })),
    });
    return {
      text: response.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n'),
      calls: response.content.flatMap((part) =>
        part.type === 'tool-call'
          ? [{ id: part.toolCallId, name: part.toolName, input: parseArgs(part.input) }]
          : [],
      ),
      usage: {
        inputTokens: response.usage.inputTokens.noCache ?? 0,
        cacheReadTokens: response.usage.inputTokens.cacheRead ?? 0,
        cacheWriteTokens: response.usage.inputTokens.cacheWrite ?? 0,
        outputTokens: response.usage.outputTokens.total ?? 0,
      },
    };
  };
}

function parseArgs(raw: string): Args {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Invalid tool arguments');
  return parsed as Args;
}

function actionKey(messageId: string, name: string, input: Args) {
  const canonical = JSON.stringify(input, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  );
  return createHash('sha256')
    .update(JSON.stringify([messageId, name, canonical]))
    .digest('hex');
}

/** The final text says what the actions did, so it stays whole and the earlier words get the rest. */
function wholeReply(before: string[], final: string, limit: number) {
  const room = Math.max(0, limit - final.length - 2);
  const earlier = before.join('\n\n').slice(0, room).trimEnd();
  return (earlier ? `${earlier}\n\n${final}` : final).slice(0, limit);
}

export async function runCustomerReply({
  session,
  model,
  action,
  messageId,
  text,
  files = new Map(),
  receivedAt = Date.now(),
}: {
  session: CustomerSession;
  model: CustomerTextModel;
  action: Action;
  messageId: string;
  text: string;
  /** The files the customer sent, by the ID of their message. */
  files?: ReadonlyMap<string, ModelFile>;
  receivedAt?: number;
}) {
  const actions: Array<{ name: string; result: CustomerActionResult }> = [];
  const usage: Usage = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
  };
  if (Date.now() - receivedAt >= 23 * 60 * 60 * 1000)
    return { status: 'expired' as const, actions, usage };
  let readable = files;
  const said = (id: string | undefined, text: string): ModelMessage => {
    const file = id && readable.get(id);
    return { role: 'user', text, ...(file && { file }) };
  };
  const history = 'history' in session.opening ? session.opening.history : [];
  const deadline = Date.parse(session.limits.deadline);
  let effectStarted = false;
  let steps = 0;
  for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
    const messages: ModelMessage[] = [
      ...history.map(
        ({ role, text, messageId }): ModelMessage =>
          role === 'customer' ? said(messageId, text) : { role: 'assistant', text },
      ),
      said(messageId, text),
    ];
    // What it wrote beside its actions belongs to the reply: it may be the urgent part.
    const written: string[] = [];
    try {
      while (steps < session.limits.steps && Date.now() < deadline) {
        steps++;
        const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
        const response = await model(session, messages, signal);
        for (const kind of Object.keys(usage) as (keyof Usage)[])
          usage[kind] += response.usage[kind];
        const words = response.text.trim();
        if (!response.calls.length && words)
          return {
            status: 'reply_ready' as const,
            text: wholeReply(written, words, session.limits.replyLength),
            actions,
            usage,
          };
        if (!response.calls.length) throw new Error('The model did not reply');
        messages.push({ calls: response.calls, text: response.text });
        const results: Array<Call & { result: CustomerActionResult }> = [];
        const toolFor = (call: Call) => session.tools.find(({ name }) => name === call.name);
        const silence = response.calls.find((call) => toolFor(call)?.noAnswer);
        // Words beside the choice to stay silent explain it. They are not for the customer.
        if (words && !silence) written.push(words);
        for (const call of response.calls) {
          const tool = toolFor(call);
          if (tool?.noAnswer) continue;
          if (tool?.effect === 'write' || tool?.effect === 'send') effectStarted = true;
          const result =
            tool && !tool.end
              ? await action(
                  call.name,
                  actionKey(messageId, call.name, call.input),
                  call.input,
                  signal,
                )
              : { outcome: 'refused' as const };
          actions.push({ name: call.name, result });
          results.push({ ...call, result });
        }
        if (silence) {
          const why = typeof silence.input.reason === 'string' ? silence.input.reason.trim() : '';
          if (!effectStarted && why)
            return { status: 'no_answer' as const, reason: why.slice(0, 500), actions, usage };
          const reason = effectStarted
            ? 'You already did something for the customer, so tell them what happened.'
            : 'Say why the message needs no answer, or answer it.';
          for (const call of response.calls)
            if (toolFor(call)?.noAnswer)
              results.push({ ...call, result: { outcome: 'refused', reason } });
        }
        messages.push({ results });
      }
    } catch (error) {
      if (effectStarted) return { status: 'uncertain' as const, actions, usage };
      // The provider refuses a file it cannot read, such as a locked PDF. The next
      // attempt goes without files, and the agent sees only that they came.
      const status = (error as { statusCode?: unknown } | null)?.statusCode;
      if (status === 400 || status === 413) readable = new Map();
    }
  }
  return { status: effectStarted ? ('uncertain' as const) : ('failed' as const), actions, usage };
}

/** A typed preview reached a conversation that is not a typed one. */
export class WrongCustomerChannel extends Error {}

/**
 * One typed preview turn (voice agents spec §8): claim the turn the API
 * admitted, answer it, and record the exchange. The self-hosted container
 * runs it for `POST /customers/:id/run`; hosted, the function's native
 * `customer-preview` event does, since the API cannot reach the function URL.
 */
export async function runCustomerPreview({
  api,
  id,
  admission,
  text,
  model,
}: {
  api: CustomerRuntimeApi;
  id: string;
  admission: string;
  text: string;
  model: CustomerTextModel;
}) {
  const { token, turn, session } = await api.claim(id, admission);
  if (!('history' in session.opening)) throw new WrongCustomerChannel();
  const at = new Date().toISOString();
  const result = await runCustomerReply({
    text,
    messageId: `${id}:${turn}`,
    session,
    model,
    action: (name, key, args, signal) => api.action(id, token, name, key, args, signal),
  });
  await api.reply(id, token, {
    outcome:
      result.status === 'reply_ready'
        ? 'answered'
        : result.status === 'no_answer'
          ? 'no_answer_needed'
          : 'failed',
    summary: '',
    transcript: [
      {
        role: 'customer',
        text,
        at,
        ...(result.status === 'no_answer' && { noAnswer: result.reason }),
      },
      ...(result.status === 'reply_ready'
        ? [{ role: 'agent' as const, text: result.text, at: new Date().toISOString() }]
        : []),
    ],
    usage: result.usage,
  });
  return result;
}

/** The files a reply can show the model. One that cannot be opened is left out: its message says it came. */
async function openFiles(
  api: CustomerRuntimeApi,
  id: string,
  token: string,
  files: Extract<CustomerLineJob, { task: 'reply' }>['files'],
) {
  const opened = new Map<string, ModelFile>();
  await Promise.all(
    files.map(async ({ messageId, type }) => {
      try {
        const signal = AbortSignal.timeout(20_000);
        const data = await api.file(id, token, messageId, CUSTOMER_FILE_BYTES[type] ?? 0, signal);
        if (data?.byteLength) opened.set(messageId, { mediaType: type, data });
      } catch (error) {
        logEvent('warn', 'customer_file_failed', { id, ...errorFields(error) });
      }
    }),
  );
  return opened;
}

const SUMMARY_PROMPT =
  'Summarize this conversation between a customer and the business in at most two sentences, for the business’s records. State what the customer wanted and what was done or promised. Write in English. Reply with the summary only.';

/**
 * One WhatsApp job (voice agents spec §5.4): answer the message the API
 * handed out, or write the closing summary. The reply goes back through the
 * API, which sends it; the runtime never holds the provider's credentials.
 */
export async function runCustomerLine({
  api,
  id,
  admission,
  model,
}: {
  api: CustomerRuntimeApi;
  id: string;
  admission: string;
  model: CustomerTextModel;
}) {
  const { token, session, line } = await api.claim(id, admission);
  if (!line || !('history' in session.opening)) throw new Error('Not a message job');
  if (line.task === 'reply') {
    const { message } = line;
    // A file from before the messages the model still sees has nothing to go with.
    const inView = new Set([message.id, ...session.opening.history.map((item) => item.messageId)]);
    const result = await runCustomerReply({
      session,
      model,
      messageId: message.id,
      text: message.text,
      files: await openFiles(
        api,
        id,
        token,
        line.files.filter(({ messageId }) => inView.has(messageId)),
      ),
      receivedAt: Date.parse(message.receivedAt),
      action: (name, key, args, signal) => api.action(id, token, name, key, args, signal),
    });
    await api.lineReply(id, token, message.id, {
      status: result.status,
      ...('text' in result && { text: result.text }),
      ...('reason' in result && { reason: result.reason }),
      usage: result.usage,
    });
    return result.status;
  }
  const history = session.opening.history;
  let summary = '';
  let usage: Usage | undefined;
  if (history.length) {
    // A failed summary throws: the job lapses and the API tries the close again.
    const transcript = history.map(({ role, text }) => `${role}: ${text}`).join('\n');
    const response = await model(
      { ...session, instructions: SUMMARY_PROMPT, sharedLength: 0, tools: [] },
      [{ role: 'user', text: transcript }],
      AbortSignal.timeout(Math.max(1, Date.parse(session.limits.deadline) - Date.now())),
    );
    summary = response.text.trim().slice(0, 1000);
    usage = response.usage;
  }
  await api.finish(id, token, {
    outcome: history.length ? 'answered' : 'abandoned',
    summary,
    transcript: [],
    ...(usage && { usage }),
  });
  return 'closed';
}
