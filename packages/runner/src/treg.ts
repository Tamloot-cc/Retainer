import {
  type ExecutionResult,
  executionResultSchema,
  type Invocation,
  lifecycleInputSchema,
} from '@retainer/extension';
import { z } from 'zod';
import catalog from './treg-catalog.json' with { type: 'json' };
import { TREG, TREG_ANSWER_BYTES, TREG_PARAM_LENGTH, TREG_RESULT_BYTES } from './treg-contract.js';
import {
  isTregRoute,
  TREG_ORIGIN,
  TREG_ROUTES,
  type TregRoute,
  tregPlatform,
  tregPlatforms,
  tregRouteAdvice,
  tregRouteSettings,
} from './treg-routes.js';

const findInput = z.strictObject({
  query: z.string().max(300),
  platform: z
    .string()
    .refine((platform) => tregPlatforms.has(platform))
    .optional(),
});
const callInput = z.strictObject({
  id: z.string().max(100),
  query: z.string().max(TREG_PARAM_LENGTH).optional(),
  body: z.string().max(TREG_PARAM_LENGTH).optional(),
  maxItems: z.number().int().min(1).max(50).default(10),
});
const rankedSearch = z.object({
  results: z.array(z.object({ id: z.string() })),
});

async function findTools(
  { query, platform }: z.infer<typeof findInput>,
  signal: AbortSignal,
  transport: typeof fetch,
) {
  const matchesPlatform = (id: TregRoute) => !platform || tregPlatform(id) === platform;
  let ranked: TregRoute[] = [];
  if (query.trim()) {
    const url = new URL('/catalog/search', TREG_ORIGIN);
    url.searchParams.set('q', query.trim());
    url.searchParams.set('limit', '25');
    try {
      const response = await transport(url, {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      if (response.ok) {
        const parsed = rankedSearch.safeParse(await response.json());
        if (parsed.success) {
          ranked = parsed.data.results
            .map(({ id }) => id)
            .filter(isTregRoute)
            .filter(matchesPlatform);
        }
      }
    } catch {
      // The bundled snapshot is also the offline catalog.
    }
  }
  const routes = ranked.length ? [...new Set(ranked)] : TREG_ROUTES.filter(matchesPlatform);
  return {
    tools: routes.slice(0, 8).map((id) => {
      const { name, summary, from, params } = catalog[id];
      const advice = tregRouteAdvice(id);
      return {
        id,
        name,
        summary: advice ? `${summary} ${advice}` : summary,
        price: `from ${from}, at most $${tregRouteSettings(id).maxCost}`,
        params: JSON.stringify(params),
      };
    }),
  };
}

type Json = z.infer<ReturnType<typeof z.json>>;
function isObject(value: unknown): value is Record<string, Json> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonObject(text: string | undefined) {
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed)) return parsed;
  } catch {
    // The tool reports both malformed text and non-object JSON as invalid_json.
  }
  return null;
}

function callHeaders(id: TregRoute, invocation: Invocation, token: string) {
  const { maxCost, exclude, strictFilters, verify, domainMatch, decisive } = tregRouteSettings(id);
  const headers = new Headers({
    'Content-Type': 'application/json',
    'X-Treg-Token': token,
    'X-Treg-Meta': `installation=${invocation.installationId}`,
    'Idempotency-Key': invocation.runId,
    'X-Treg-Route-Max-Cost': String(maxCost),
  });
  if (exclude) headers.set('X-Treg-Route-Exclude', exclude.join(','));
  if (strictFilters) headers.set('X-Treg-Route-Strict-Filters', '1');
  if (verify) headers.set('X-Treg-Route-Verify', verify);
  if (domainMatch) headers.set('X-Treg-Route-Domain-Match', domainMatch);
  if (decisive) headers.set('X-Treg-Route-Decisive', 'true');
  return headers;
}

function pick(value: Record<string, Json>, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(value).filter(([name]) => keys.includes(name)));
}

function shape(answer: Json, maxItems: number) {
  if (isObject(answer)) {
    const { raw: _raw, _treg, ...output } = answer;
    if (isObject(_treg)) {
      const meta = pick(_treg, [
        'served_by',
        'outcome',
        'tried',
        'charged_micro',
        'capped',
        'advice',
        'domain_match',
        'verification',
        'ignored_filters',
      ]);
      if (Array.isArray(meta.tried)) {
        meta.tried = meta.tried
          .filter(isObject)
          .map((item) => pick(item, ['provider', 'outcome', 'charged_micro']));
      }
      output._treg = meta;
    }
    answer = output;
  }
  let omittedItems = 0;
  const compact = (value: Json): Json | undefined => {
    if (value === null || value === '') return undefined;
    if (Array.isArray(value)) {
      const items = value.map(compact).filter((item) => item !== undefined);
      omittedItems += Math.max(0, items.length - maxItems);
      return items.length ? items.slice(0, maxItems) : undefined;
    }
    if (isObject(value)) {
      const fields = Object.entries(value).flatMap(([name, entry]) => {
        const item = compact(entry);
        return item === undefined ? [] : [[name, item] as const];
      });
      return fields.length ? Object.fromEntries(fields) : undefined;
    }
    return value;
  };
  return { result: JSON.stringify(compact(answer) ?? {}), omittedItems };
}

type CallOutput = {
  status: number;
  result: string;
  omittedItems: number;
  truncated: boolean;
  costUsd: number;
  callId: string;
  servedBy: string;
  error: '' | 'not_in_set' | 'invalid_json' | 'treg_refused' | 'provider_error' | 'pending';
};

function callOutput(error: CallOutput['error']): CallOutput {
  return {
    status: 0,
    result: '{}',
    omittedItems: 0,
    truncated: false,
    costUsd: 0,
    callId: '',
    servedBy: '',
    error,
  };
}

function boundedOutput(output: CallOutput): CallOutput {
  // Result is JSON inside the protocol's JSON. Quotes and control characters
  // can exhaust the protocol's size limit even when the result fits 48 KiB.
  const { result } = output;
  const fits = (prefix: string) =>
    Buffer.byteLength(prefix) <= TREG_RESULT_BYTES &&
    executionResultSchema.safeParse({ status: 'succeeded', output: { ...output, result: prefix } })
      .success;
  if (fits(result)) return output;

  let low = 0;
  let high = Math.min(result.length, TREG_RESULT_BYTES);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(result.slice(0, middle))) low = middle;
    else high = middle - 1;
  }
  // Avoid leaving half a surrogate pair on the cut.
  if (/[\uD800-\uDBFF]$/.test(result.slice(low - 1, low))) low--;
  return { ...output, result: result.slice(0, low), truncated: true };
}

/** Reads at most `limit` decoded bytes; null when the answer is larger. */
async function readBounded(response: Response, limit: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function callTool(
  input: z.infer<typeof callInput>,
  invocation: Invocation,
  token: string,
  signal: AbortSignal,
  transport: typeof fetch,
): Promise<CallOutput> {
  if (!isTregRoute(input.id)) return callOutput('not_in_set');
  const query = jsonObject(input.query);
  const body = jsonObject(input.body);
  if (!query || !body) return callOutput('invalid_json');

  const url = new URL(`/call/${input.id}`, TREG_ORIGIN);
  for (const [name, value] of Object.entries(query)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      url.searchParams.append(name, typeof item === 'string' ? item : JSON.stringify(item));
    }
  }
  let response: Response;
  try {
    response = await transport(url, {
      method: 'POST',
      headers: callHeaders(input.id, invocation, token),
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    return callOutput('provider_error');
  }

  const refused = response.headers.get('X-Treg-Error') === '1';
  const error = refused
    ? 'treg_refused'
    : response.status === 202
      ? 'pending'
      : response.ok
        ? ''
        : 'provider_error';
  const cost = Number(response.headers.get('X-Treg-Cost-Micro'));
  const output: CallOutput = {
    ...callOutput(error),
    status: response.status,
    costUsd: Number.isSafeInteger(cost) && cost >= 0 ? cost / 1_000_000 : 0,
    callId: (response.headers.get('X-Treg-Call-Id') ?? '').slice(0, 200),
    servedBy: (response.headers.get('X-Treg-Served-By') ?? '').slice(0, 200),
  };
  // An answer that can't be used is a provider error unless treg already said otherwise.
  const failed = (extra: Partial<CallOutput> = {}): CallOutput => ({
    ...output,
    ...extra,
    error: output.error || 'provider_error',
  });
  let text: string | null;
  try {
    text = await readBounded(response, TREG_ANSWER_BYTES);
  } catch (error) {
    if (signal.aborted) throw error;
    return failed();
  }
  if (text === null) {
    return failed({
      result: JSON.stringify({
        detail: `treg's answer was larger than ${TREG_ANSWER_BYTES / 1024 / 1024} MiB and was not read. Narrow the request.`,
      }),
    });
  }
  // An empty final answer is not a lookup that found nothing (`pending` stays pending).
  if (!text) return failed();
  let answer: Json;
  try {
    answer = JSON.parse(text);
  } catch {
    return boundedOutput(failed(shape(text, input.maxItems)));
  }
  return boundedOutput({ ...output, ...shape(answer, input.maxItems) });
}

export async function executeTreg(
  invocation: Invocation,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<ExecutionResult> {
  const token = process.env.TREG_TOKEN?.trim();
  if (!token) return { status: 'failed', code: 'provider_not_configured' };
  switch (invocation.functionId) {
    case TREG.setup:
      return lifecycleInputSchema.safeParse(invocation.input).success
        ? { status: 'succeeded' }
        : { status: 'failed', code: 'invalid_input' };
    case TREG.find: {
      const input = findInput.safeParse(invocation.input);
      if (!input.success) return { status: 'failed', code: 'invalid_input' };
      return { status: 'succeeded', output: await findTools(input.data, signal, transport) };
    }
    case TREG.call: {
      const input = callInput.safeParse(invocation.input);
      if (!input.success) return { status: 'failed', code: 'invalid_input' };
      return {
        status: 'succeeded',
        output: await callTool(input.data, invocation, token, signal, transport),
      };
    }
    default:
      return { status: 'failed', code: 'function_not_bundled' };
  }
}
