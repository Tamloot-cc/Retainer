import { createHash } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import {
  CUSTOMER_WEB_MAX_USES,
  type CustomerActionResult,
  type CustomerFile,
  type CustomerFinish,
  type CustomerRuntimeApi,
  type CustomerSession,
  readCapped,
} from '@retainer/shared';
import { errorFields, logEvent } from './logger.js';
import { whileTyping } from './typing.js';

type Model = ReturnType<ReturnType<typeof createAnthropic>>;
type Prompt = Parameters<Model['doGenerate']>[0]['prompt'];
type Said = Extract<Prompt[number], { role: 'assistant' }>['content'];
type Answer = Awaited<ReturnType<Model['doGenerate']>>;
type Args = Record<string, unknown>;
type Call = { id: string; name: string; input: Args };
type ModelFile = { mediaType: string; data: Uint8Array };
type ModelMessage =
  | { role: 'user' | 'assistant'; text: string; file?: ModelFile }
  | { calls: Call[]; text: string; said?: Said | undefined }
  | { results: Array<Call & { result: CustomerActionResult }> };
type Usage = Required<NonNullable<CustomerFinish['usage']>>;
export type CustomerTextModel = (
  session: CustomerSession,
  messages: ModelMessage[],
  signal: AbortSignal,
) => Promise<{
  text: string;
  calls: Call[];
  usage: Usage;
  /** The whole turn, when it searched: the provider needs it back to go on from the results. */
  said?: Said;
  /** Anthropic paused a long search. Sending `said` back goes on with it. */
  paused?: true;
}>;
type Action = (
  name: string,
  key: string,
  input: Args,
  signal: AbortSignal,
) => Promise<CustomerActionResult>;

/** The provider would not read a file it was shown, such as a locked PDF. */
export class CustomerFilesRefused extends Error {}

/** The most bytes of a file the model takes, by its type. Any other type is not read. */
const FILE_BYTES: Readonly<Record<string, number | undefined>> = {
  'image/jpeg': 7_000_000,
  'image/png': 7_000_000,
  'image/webp': 7_000_000,
  'image/gif': 7_000_000,
  'application/pdf': 16_000_000,
};
/** The files one reply can show: people often send a photo and ask about it in the next message. */
const FILES_PER_REPLY = 4;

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

/** What the model answered, as it goes back to the provider in the same turn. */
function replay(content: Answer['content']): Said {
  return content.flatMap((part): Said => {
    const kept = 'providerMetadata' in part && { providerOptions: part.providerMetadata };
    switch (part.type) {
      case 'text':
        return [{ type: 'text', text: part.text }];
      case 'reasoning':
        return [{ type: 'reasoning', text: part.text, ...kept }];
      case 'tool-call':
        return [
          {
            type: 'tool-call',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            input: parseArgs(part.input),
            ...(part.providerExecuted && { providerExecuted: true }),
            ...kept,
          },
        ];
      case 'tool-result':
        return [
          {
            type: 'tool-result',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: { type: part.isError ? 'error-json' : 'json', value: part.result },
            ...kept,
          },
        ];
      default:
        return [];
    }
  });
}

/**
 * The words of an answer. With search, one sentence comes in pieces, a piece for each source, in
 * the steps after the search too.
 */
function wordsOf(content: Answer['content'], searches: boolean) {
  if (!searches)
    return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
  const passages = [''];
  for (const part of content) {
    if (part.type === 'text') passages.push(`${passages.pop()}${part.text}`);
    else if (part.type === 'tool-call' || part.type === 'tool-result') passages.push('');
  }
  return passages
    .map((passage) => passage.trim())
    .filter(Boolean)
    .join('\n\n');
}

export function anthropicCustomerModel(): CustomerTextModel {
  const anthropic = createAnthropic();
  return async (session, messages, abortSignal) => {
    const model = anthropic(session.model.model);
    const prompt: Prompt = systemBlocks(session);
    for (const message of messages) {
      if ('calls' in message) {
        if (message.said) {
          prompt.push({ role: 'assistant', content: message.said });
          continue;
        }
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
    const response = await model
      .doGenerate({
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
        tools: session.tools.map((tool) =>
          tool.webSearch
            ? {
                // The version the workspace agent uses too (agent spec §2).
                type: 'provider',
                id: 'anthropic.web_search_20250305',
                name: tool.name,
                args: { maxUses: CUSTOMER_WEB_MAX_USES },
              }
            : {
                type: 'function',
                name: tool.name,
                description: tool.description,
                inputSchema: tool.parameters,
              },
        ),
      })
      .then(undefined, (error: unknown) => {
        const status = (error as { statusCode?: unknown } | null)?.statusCode;
        const refused = status === 400 || status === 413;
        if (refused && messages.some((message) => 'file' in message))
          throw new CustomerFilesRefused('The provider refused the files', { cause: error });
        throw error;
      });
    const { content } = response;
    // A search asked for beside an action runs, and is answered, in the step after it.
    const searched = content.some(
      (part) => part.type === 'tool-result' || (part.type === 'tool-call' && part.providerExecuted),
    );
    return {
      text: wordsOf(
        content,
        session.tools.some(({ webSearch }) => webSearch),
      ),
      calls: content.flatMap((part) =>
        part.type === 'tool-call' && !part.providerExecuted
          ? [{ id: part.toolCallId, name: part.toolName, input: parseArgs(part.input) }]
          : [],
      ),
      usage: {
        inputTokens: response.usage.inputTokens.noCache ?? 0,
        cacheReadTokens: response.usage.inputTokens.cacheRead ?? 0,
        cacheWriteTokens: response.usage.inputTokens.cacheWrite ?? 0,
        outputTokens: response.usage.outputTokens.total ?? 0,
        webSearches: searchCount(response.usage.raw),
      },
      ...(searched && { said: replay(content) }),
      ...(response.finishReason.raw === 'pause_turn' && { paused: true }),
    };
  };
}

/** The searches Anthropic bills for, from its own usage report. */
function searchCount(raw: unknown) {
  const { server_tool_use: used } = (raw ?? {}) as {
    server_tool_use?: { web_search_requests?: unknown } | null;
  };
  return typeof used?.web_search_requests === 'number' ? used.web_search_requests : 0;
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
    webSearches: 0,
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
        ({ role, text, file }): ModelMessage =>
          role === 'customer' ? said(file?.messageId, text) : { role: 'assistant', text },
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
        if (response.paused) {
          if (words) written.push(words);
          messages.push({ calls: [], text: response.text, said: response.said });
          continue;
        }
        if (!response.calls.length && words)
          return {
            status: 'reply_ready' as const,
            text: wholeReply(written, words, session.limits.replyLength),
            actions,
            usage,
          };
        if (!response.calls.length) throw new Error('The model did not reply');
        messages.push({ calls: response.calls, text: response.text, said: response.said });
        const results: Array<Call & { result: CustomerActionResult }> = [];
        const toolFor = (call: Call) => session.tools.find(({ name }) => name === call.name);
        const silent = response.calls.filter((call) => toolFor(call)?.noAnswer);
        // Words beside the choice to stay silent explain it. They are not for the customer.
        if (words && !silent.length) written.push(words);
        for (const call of response.calls) {
          if (silent.includes(call)) continue;
          const tool = toolFor(call);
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
        // Judged last: an action beside it still means the customer must hear what happened.
        for (const call of silent) {
          const why = typeof call.input.reason === 'string' ? call.input.reason.trim() : '';
          if (!effectStarted && why)
            return { status: 'no_answer' as const, reason: why.slice(0, 500), actions, usage };
          const reason = effectStarted
            ? 'You already did something for the customer, so tell them what happened.'
            : 'Say why the message needs no answer, or answer it.';
          results.push({ ...call, result: { outcome: 'refused', reason } });
        }
        messages.push({ results });
      }
    } catch (error) {
      if (effectStarted) return { status: 'uncertain' as const, actions, usage };
      // The next attempt goes without files, and the agent sees only that they came.
      if (error instanceof CustomerFilesRefused) readable = new Map();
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
  sent: Array<CustomerFile | undefined>,
  download: typeof fetch,
) {
  const files = sent
    .flatMap((file) => {
      const maxBytes = file && FILE_BYTES[file.type];
      return maxBytes ? [{ ...file, maxBytes }] : [];
    })
    .slice(-FILES_PER_REPLY);
  const opened = new Map<string, ModelFile>();
  const failed = (error: unknown) => {
    logEvent('warn', 'customer_file_failed', { id, ...errorFields(error) });
  };
  const downloads: Promise<void>[] = [];
  for (const { messageId, type, maxBytes } of files) {
    // One address at a time: hosted, they come through the function that also sends replies.
    const url = await api.fileLink(id, token, messageId, AbortSignal.timeout(15_000)).catch(failed);
    if (!url) continue;
    const open = async () => {
      const response = await download(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`The file's address answered ${response.status}`);
      const data = await readCapped(response.body, maxBytes);
      if (data?.byteLength) opened.set(messageId, { mediaType: type, data });
    };
    downloads.push(open().catch(failed));
  }
  await Promise.all(downloads);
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
  download = fetch,
  typingIntervalMs,
}: {
  api: CustomerRuntimeApi;
  id: string;
  admission: string;
  model: CustomerTextModel;
  /** Fetches a file from the provider's temporary address. */
  download?: typeof fetch;
  typingIntervalMs?: number;
}) {
  const { token, session, line } = await api.claim(id, admission);
  if (!line || !('history' in session.opening)) throw new Error('Not a message job');
  if (line.task === 'reply') {
    const { message } = line;
    const sent = [...session.opening.history, message].map(({ file }) => file);
    const result = await whileTyping(
      () => api.lineTyping(id, token, message.id),
      async () =>
        runCustomerReply({
          session,
          model,
          messageId: message.id,
          text: message.text,
          files: await openFiles(api, id, token, sent, download),
          receivedAt: Date.parse(message.receivedAt),
          action: (name, key, args, signal) => api.action(id, token, name, key, args, signal),
        }),
      typingIntervalMs,
    );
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
