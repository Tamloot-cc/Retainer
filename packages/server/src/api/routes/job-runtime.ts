import {
  JOB_RUNTIME_PREFIX,
  type JobActionResult,
  type JobEffectRequest,
  type JobEnding,
  type JobRuntimeContext,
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

export interface JobRuntime {
  agentTool?(
    binding: AgentBinding,
    name: string,
    input: unknown,
  ): Promise<RetainerToolResult | { pending: true }>;
  context(lease: JobTokenLease): Promise<JobRuntimeContext>;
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
  app.get(`${JOB_RUNTIME_PREFIX}run`, async (c) => c.json(await runtime.context(await lease(c))));
  app.post(`${JOB_RUNTIME_PREFIX}read`, async (c) => {
    const credential = await lease(c);
    const request = await readBody(c, jobReadRequestSchema, 70_000);
    return c.json({ result: await runtime.read(credential, request) });
  });
  app.post(`${JOB_RUNTIME_PREFIX}effects`, async (c) => {
    const credential = await lease(c);
    const request = await readBody(c, jobEffectRequestSchema, 70_000);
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
    const { ending } = await readBody(c, z.strictObject({ ending: jobEndingSchema }), 70_000);
    return c.json(await runtime.validateEnding(credential, ending));
  });
}
