import {
  JOB_RUNTIME_LIMITS,
  JOB_RUNTIME_PREFIX,
  type JobActionResult,
  type JobEffectRequest,
  type JobEnding,
  type JobRuntimeContext,
  jobDeliveryCursorSchema,
  jobEffectRequestSchema,
  jobEndingSchema,
  jobReadRequestSchema,
} from '@retainer/shared';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { RetainerToolResult } from '../../agent-sessions/tools.js';
import { bearerToken } from '../../auth/middleware.js';
import type { AgentBinding } from '../../caller.js';
import { AppError } from '../../errors.js';
import type { JobTokenLease, RunTokens } from '../../extension-runtime/tokens.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

import type { OutboundWhatsApp } from '../../voice-agents/whatsapp-outbound.js';

export interface JobRuntime {
  whatsapp?: Pick<OutboundWhatsApp, 'receive'>;
  agentTool?(
    binding: AgentBinding,
    name: string,
    input: unknown,
  ): Promise<RetainerToolResult | { pending: true }>;
  context(lease: JobTokenLease, deliveryAfter?: string): Promise<JobRuntimeContext>;
  read(
    lease: JobTokenLease,
    request: z.infer<typeof jobReadRequestSchema>,
  ): Promise<z.infer<ReturnType<typeof z.json>>>;
  invoke(lease: JobTokenLease, request: JobEffectRequest): Promise<JobActionResult>;
  poll(lease: JobTokenLease, actionId: string): Promise<JobActionResult>;
  dispatchRetry(lease: JobTokenLease, actionId: string): Promise<JobActionResult>;
  validateEnding(
    lease: JobTokenLease,
    ending: JobEnding,
  ): Promise<{ ending: JobEnding; proof: string }>;
}

/** Mount on the root API. These routes use a dedicated lease credential. */
export function jobRuntimeRoutes(
  app: Hono<AppEnv>,
  tokens: Pick<RunTokens, 'verifyJob'>,
  runtime: JobRuntime,
) {
  const lease = (c: Context) => {
    const token = bearerToken(c.req.header('authorization'));
    if (!token) throw new AppError(401, 'unauthorized', 'send the job run credential');
    return tokens.verifyJob(token);
  };
  app.get(`${JOB_RUNTIME_PREFIX}run`, async (c) => {
    const credential = await lease(c);
    const after = jobDeliveryCursorSchema.optional().safeParse(c.req.query('deliveryAfter'));
    if (!after.success) throw new AppError(400, 'invalid_cursor', 'invalid job delivery cursor');
    return c.json(await runtime.context(credential, after.data));
  });
  app.post(`${JOB_RUNTIME_PREFIX}read`, async (c) => {
    const credential = await lease(c);
    const request = await readBody(c, jobReadRequestSchema, JOB_RUNTIME_LIMITS.requestBytes);
    return c.json({ result: await runtime.read(credential, request) });
  });
  app.post(`${JOB_RUNTIME_PREFIX}effects`, async (c) => {
    const credential = await lease(c);
    const request = await readBody(c, jobEffectRequestSchema, JOB_RUNTIME_LIMITS.requestBytes);
    return c.json(await runtime.invoke(credential, request));
  });
  app.get(`${JOB_RUNTIME_PREFIX}effects/:actionId`, async (c) =>
    c.json(await runtime.poll(await lease(c), idParam(c, 'actionId'))),
  );
  app.post(`${JOB_RUNTIME_PREFIX}effects/:actionId/dispatch-retry`, async (c) =>
    c.json(await runtime.dispatchRetry(await lease(c), idParam(c, 'actionId'))),
  );
  app.post(`${JOB_RUNTIME_PREFIX}validate-ending`, async (c) => {
    const credential = await lease(c);
    const { ending } = await readBody(
      c,
      z.strictObject({ ending: jobEndingSchema }),
      JOB_RUNTIME_LIMITS.requestBytes,
    );
    return c.json(await runtime.validateEnding(credential, ending));
  });
}
