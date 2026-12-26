export const SYSTEM_LIFECYCLE_FUNCTION_ID = 'b150f9ad-0629-44d0-a103-67fa9b93426b';

import { agentResultSchema } from '@retainer/shared';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
/** One release incident ID: a short kind and an ID, at most 89 characters. */
export const RELEASE_INCIDENT_PATTERN = /^[a-z]{1,8}:[a-z0-9-]{1,80}$/;
/**
 * Who an import may add, from least to most. `known_only` also skips an event
 * when nobody in it is in the workspace yet, so people an import adds can never
 * widen what it imports.
 */
export const CREATE_PEOPLE_POLICIES = [
  'known_only',
  'never',
  'contacted_first',
  'everyone',
] as const;
const bindingPlanSchema = z.strictObject({
  bindings_revision: z.number().int().positive(),
  createPeople: z.enum(CREATE_PEOPLE_POLICIES),
  bindings: z.record(
    z.string(),
    z
      .strictObject({
        status: z.enum(['ok', 'missing', 'incompatible']),
        objects: z.array(z.strictObject({ id: z.uuid(), name: z.string(), label: z.string() })),
        fields: z.record(
          z.string(),
          z.strictObject({
            id: z.uuid(),
            name: z.string(),
            label: z.string(),
            values: z.record(z.string(), z.string()),
          }),
        ),
      })
      .nullable(),
  ),
});
export type ExtensionBindingPlan = z.infer<typeof bindingPlanSchema>;

export const invocationSchema = z.strictObject({
  protocolVersion: z.literal(1),
  runId: z.uuid(),
  toolKey: z.string().min(1).max(500).optional(),
  attempt: z.number().int().positive(),
  installationId: z.uuid(),
  releaseDigest: digest,
  functionId: z.uuid(),
  input: z.json(),
  bindings: bindingPlanSchema.optional(),
  apiOrigin: z.url(),
  runToken: z.string().min(1).max(8192),
  deadline: z.iso.datetime(),
  /**
   * Present only when the function declares `uses: ['model']` and the
   * installation's grant includes it: the model proxy's base URL and a token
   * that opens model calls and nothing else (model calls spec 3.2).
   */
  model: z.strictObject({ origin: z.url(), token: z.string().min(1).max(8192) }).optional(),
  /**
   * The answer of the agent task this function waited for (agent spec §9.2):
   * the function is called again with the same input and this.
   */
  agentResult: agentResultSchema.optional(),
});
export const executionResultSchema = z
  .strictObject({
    status: z.enum(['succeeded', 'retry', 'failed']),
    code: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,79}$/)
      .optional(),
    message: z.string().max(1000).optional(),
    retryAfterSeconds: z.number().int().min(0).max(3600).optional(),
    output: z.json().optional(),
    /**
     * Incidents where provider access may remain (Tamloot connect spec 4.7), such as
     * `exchange:<hash>` or `release:<uuid>`. The server records each once per connection.
     */
    releaseIncomplete: z.array(z.string().regex(RELEASE_INCIDENT_PATTERN)).max(8).optional(),
    /**
     * The agent task this invocation waits for (agent spec §9.2), staged with
     * `agentClient(invocation).start`. The job parks; the task's answer calls
     * the function again.
     */
    wait: z.uuid().optional(),
  })
  .superRefine((result, ctx) => {
    if (result.wait !== undefined && (result.status !== 'succeeded' || result.output !== undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['wait'],
        message: 'wait requires success without output',
      });
    if (result.output === undefined) return;
    if (result.status !== 'succeeded') {
      ctx.addIssue({ code: 'custom', path: ['output'], message: 'output requires success' });
    }
    if (new TextEncoder().encode(JSON.stringify(result)).length > 65536) {
      ctx.addIssue({ code: 'custom', path: ['output'], message: 'result exceeds 64 KiB' });
    }
  });
/**
 * The server-defined input of an `install` or `connect` lifecycle function: the release
 * version installed before this setup (an upgrade, re-enable or settings
 * re-setup), or null on a first install. Lifecycle input is not the
 * function's `inputSchema`; `uninstall` input is `{}`. Jobs queued before
 * this field existed carry `{}`.
 */
export const lifecycleInputSchema = z.strictObject({
  // Approved targets for a same-release replan: binding keys or qualified binding.field keys.
  newOutputs: z.array(z.string()).optional(),
  previousVersion: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/)
    .nullable()
    .optional(),
});
export type LifecycleInput = z.infer<typeof lifecycleInputSchema>;
/**
 * A `disconnect` hook's input. `{}` releases everything; `{ keep: 'current' }` is a
 * partial release after a failed connect, which keeps the connection's current
 * credential (Tamloot connect spec 4.7).
 */
export const disconnectInputSchema = z.strictObject({ keep: z.literal('current').optional() });
export type DisconnectInput = z.infer<typeof disconnectInputSchema>;
export type Invocation = z.infer<typeof invocationSchema>;
export type ExecutionResult = z.infer<typeof executionResultSchema>;
/** Invoke with a bounded serialized envelope; callers never supply executable locations. */
export function decodeInvocation(text: string): Invocation {
  if (new TextEncoder().encode(text).length > 65536) throw new Error('invocation exceeds 64 KiB');
  try {
    return invocationSchema.parse(JSON.parse(text));
  } catch {
    throw new Error('invalid invocation envelope');
  }
}

export const RETRY_LATER_ERROR_NAME = 'RetryLater';
/**
 * Throw from a handler to ask for another attempt after a transient failure (network, 429,
 * 5xx). Any other exception fails the run for good; returning `{status: 'retry'}` also retries.
 * Matched by name, so copies of this package bundled separately still count.
 */
export class RetryLater extends Error {
  readonly code: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  constructor(options: { code?: string; retryAfterSeconds?: number; message?: string } = {}) {
    super(options.message ?? options.code ?? 'retry later');
    this.name = RETRY_LATER_ERROR_NAME;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}
export const isRetryLater = (error: unknown): error is RetryLater =>
  error instanceof Error && error.name === RETRY_LATER_ERROR_NAME;
/** The protocol result for a RetryLater; an invalid code or hint is replaced, never forwarded. */
export function retryLaterResult(error: RetryLater): ExecutionResult {
  const code = executionResultSchema.shape.code.safeParse(error.code);
  const after = error.retryAfterSeconds;
  return {
    status: 'retry',
    code: code.success && code.data ? code.data : 'retry_later',
    ...(typeof after === 'number' && Number.isFinite(after)
      ? { retryAfterSeconds: Math.min(3600, Math.max(0, Math.ceil(after))) }
      : {}),
  };
}
