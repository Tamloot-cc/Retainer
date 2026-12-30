import { streamHandle } from '@hono/aws-lambda';
import {
  anthropicCustomerModel,
  assignmentApi,
  createAgentApp,
  loadAgentRuntimeConfig,
  quietMastra,
  RuntimeApi,
  runAssignment,
  runCustomerLine,
  runCustomerPreview,
  runTask,
  WrongCustomerChannel,
} from '@retainer/agent/runtime';
import { CustomerRuntimeApi } from '@retainer/shared';
import { HOSTED_WRITER_BUILD } from '../db/writer-build.js';

/**
 * The hosted agent runtime (docs/specs/agent.md §13, D6, D8): its own
 * function, streaming the chat through its function URL. It holds the
 * `retainer_mastra` role's connection, the Anthropic key and the runtime
 * credential, and reaches Retainer's data only through the API.
 */

/** A claim's deadline leaves the invocation 30 s for its final writes (spec §6.3). */
const FINAL_WRITES_MS = 30_000;

type LambdaEnv = { lambdaContext?: { getRemainingTimeInMillis?: () => number } };

const inLambda = typeof awslambda !== 'undefined' && !!process.env.AWS_LAMBDA_FUNCTION_NAME;

function createApp() {
  if (!config) throw new Error('no agent runtime configuration');
  return createAgentApp({
    apiOrigin: config.apiOrigin,
    runtimeSecret: config.runtimeSecret,
    mastraUrl: config.mastraUrl,
    // No `allowedOrigins`: the function URL's CORS settings add the headers,
    // and adding them here too sends them twice, which browsers refuse.
    ...(HOSTED_WRITER_BUILD ? { build: HOSTED_WRITER_BUILD } : {}),
    notAfter: (env) => {
      const remaining = (env as LambdaEnv | undefined)?.lambdaContext?.getRemainingTimeInMillis?.();
      return remaining === undefined
        ? undefined
        : new Date(Date.now() + remaining - FINAL_WRITES_MS);
    },
  });
}

type LambdaContext = { getRemainingTimeInMillis(): number };
type ResponseStream = { write(chunk: string): void; end(): void };
type StreamingHandler = (
  event: unknown,
  stream: ResponseStream,
  context: LambdaContext,
) => Promise<void>;
declare const awslambda: { streamifyResponse(handler: StreamingHandler): unknown };

/**
 * Hono's function URL handler without its own `streamifyResponse`, so this
 * entry decorates once: Lambda streams a response only through the stream
 * it handed the one decorated handler.
 */
function undecorated(app: ReturnType<typeof createApp>): StreamingHandler {
  const decorate = awslambda.streamifyResponse;
  awslambda.streamifyResponse = (handler) => handler;
  try {
    return streamHandle(app) as unknown as StreamingHandler;
  } finally {
    awslambda.streamifyResponse = decorate;
  }
}

/** A task job's native event, sent by the dispatcher's asynchronous invoke (spec §9.3). */
function taskEvent(event: unknown): { sessionId: string; job: string } | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const { kind, sessionId, job } = event as Record<string, unknown>;
  if (kind !== 'agent-task' || typeof sessionId !== 'string' || typeof job !== 'string')
    return undefined;
  return { sessionId, job };
}

/** One run of an assignment, sent by the agents worker's asynchronous invoke (agents-rebuild-step-1 §5.1). */
function agentRunEvent(event: unknown): { runToken: string } | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const { kind, runToken } = event as Record<string, unknown>;
  if (kind !== 'agent-run' || typeof runToken !== 'string') return undefined;
  return { runToken };
}

/** A WhatsApp message or close job, sent by the API's or the worker's asynchronous invoke. */
function customerEvent(event: unknown): { conversationId: string; admission: string } | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const { kind, conversationId, admission } = event as Record<string, unknown>;
  if (
    kind !== 'customer-line' ||
    typeof conversationId !== 'string' ||
    typeof admission !== 'string'
  )
    return undefined;
  return { conversationId, admission };
}

/**
 * A typed preview turn, sent by the API's synchronous invoke: the API cannot
 * reach the function URL from its network, so the reply comes back as the
 * invocation's response.
 */
export function previewEvent(
  event: unknown,
): { conversationId: string; admission: string; text: string } | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const { kind, conversationId, admission, text } = event as Record<string, unknown>;
  if (
    kind !== 'customer-preview' ||
    typeof conversationId !== 'string' ||
    typeof admission !== 'string' ||
    typeof text !== 'string'
  )
    return undefined;
  return { conversationId, admission, text };
}

/** Built on the first customer job and kept for the function's lifetime. */
let customerApi: CustomerRuntimeApi | undefined;
let customerModel: ReturnType<typeof anthropicCustomerModel> | undefined;

/** Built at initialization, so a function missing its configuration fails to start. */
const config = inLambda ? (quietMastra(), loadAgentRuntimeConfig()) : undefined;
const app = config ? createApp() : undefined;
const stream = app ? undecorated(app) : undefined;

/**
 * The Lambda entry point (`dist/lambda/agent.handler`): a chat's stream
 * through the function URL, or a task job's native event, which runs to its
 * close within this invocation.
 */
export const handler =
  inLambda && config && stream
    ? awslambda.streamifyResponse(async (event, responseStream, context) => {
        const preview = previewEvent(event);
        if (preview) {
          customerApi ??= new CustomerRuntimeApi(config.apiOrigin, config.runtimeSecret);
          customerModel ??= anthropicCustomerModel();
          let body: unknown;
          try {
            body = {
              result: await runCustomerPreview({
                api: customerApi,
                id: preview.conversationId,
                admission: preview.admission,
                text: preview.text,
                model: customerModel,
              }),
            };
          } catch (e) {
            body = {
              error:
                e instanceof WrongCustomerChannel
                  ? 'wrong_customer_channel'
                  : 'customer_runtime_unavailable',
            };
          }
          responseStream.write(JSON.stringify(body));
          responseStream.end();
          return;
        }
        const line = customerEvent(event);
        if (line) {
          customerApi ??= new CustomerRuntimeApi(config.apiOrigin, config.runtimeSecret);
          customerModel ??= anthropicCustomerModel();
          try {
            await runCustomerLine({
              api: customerApi,
              id: line.conversationId,
              admission: line.admission,
              model: customerModel,
            });
          } finally {
            responseStream.end();
          }
          return;
        }
        const run = agentRunEvent(event);
        if (run) {
          try {
            await runAssignment({
              api: assignmentApi({ origin: config.apiOrigin, runToken: run.runToken }),
            });
          } finally {
            responseStream.end();
          }
          return;
        }
        const task = taskEvent(event);
        if (!task) return stream(event, responseStream, context);
        try {
          await runTask(
            {
              api: new RuntimeApi({
                origin: config.apiOrigin,
                runtimeSecret: config.runtimeSecret,
              }),
              mastraUrl: config.mastraUrl,
            },
            {
              ...task,
              notAfter: new Date(Date.now() + context.getRemainingTimeInMillis() - FINAL_WRITES_MS),
              build: HOSTED_WRITER_BUILD || undefined,
            },
          );
        } finally {
          responseStream.end();
        }
      })
    : undefined;
