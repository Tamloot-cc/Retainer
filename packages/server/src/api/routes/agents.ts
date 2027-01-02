import {
  AGENT_CODE_LIMITS,
  AGENT_FUNCTION_PREFIX,
  AGENT_RUN_PREFIX,
  agentConversationFilterSchema,
  agentFilterSchema,
  agentMessageSchema,
  agentRunFailSchema,
  agentRunStepSchema,
  agentStateSchema,
  agentStepRequestSchema,
  agentUpdateFilterSchema,
  answerQuestionSchema,
  assignmentFilterSchema,
  createAgentSchema,
  resolveActionSchema,
  saveAgentVersionSchema,
  startAssignmentSchema,
  testAgentSchema,
} from '@retainer/shared';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AgentRuntime } from '../../agents/runtime.js';
import type { Agents } from '../../agents/service.js';
import { bearerToken, requireScope } from '../../auth/middleware.js';
import { AppError } from '../../errors.js';
import type { RunTokens } from '../../extension-runtime/tokens.js';
import { idParam, readBody, readQuery } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

/** A definition may carry a 512 KiB code file, which JSON escapes. */
const BODY = 2 * 1024 * 1024;
const paging = z.strictObject({
  cursor: z.string().max(500).optional(),
  limit: z.string().optional(),
});

/** Agents and their assignments under /v1 (agents-rebuild-step-1 §9). */
export function agentRoutes(app: Hono<AppEnv>, agents: Agents) {
  const read = requireScope('read');
  const write = requireScope('write');
  const page = (c: Context) => readQuery(c, paging);

  app.get('/agents', read, async (c) =>
    c.json(
      await agents.list(c.get('caller'), readQuery(c, paging.extend(agentFilterSchema.shape))),
    ),
  );
  app.post('/agents', write, async (c) =>
    c.json(await agents.create(c.get('caller'), await readBody(c, createAgentSchema, BODY)), 201),
  );
  // Before `/agents/:id`, which would take the word for an ID.
  app.get('/agents/capabilities', read, async (c) =>
    c.json(await agents.capabilities(c.get('caller'))),
  );
  app.get('/agents/:id', read, async (c) => c.json(await agents.get(c.get('caller'), idParam(c))));
  app.post('/agents/:id/versions', write, async (c) =>
    c.json(
      await agents.saveVersion(
        c.get('caller'),
        idParam(c),
        await readBody(c, saveAgentVersionSchema, BODY),
      ),
      201,
    ),
  );
  app.get('/agents/:id/versions', read, async (c) =>
    c.json(await agents.versions(c.get('caller'), idParam(c), page(c))),
  );
  app.get('/agents/:id/versions/:versionId', read, async (c) =>
    c.json(await agents.version(c.get('caller'), idParam(c), idParam(c, 'versionId'))),
  );
  app.get('/agents/:id/triggers/activity', read, async (c) =>
    c.json(await agents.triggerActivity(c.get('caller'), idParam(c), page(c))),
  );
  app.post('/agents/:id/versions/:versionId/restore', write, async (c) =>
    c.json(await agents.restoreVersion(c.get('caller'), idParam(c), idParam(c, 'versionId'))),
  );
  app.post('/agents/:id/state', write, async (c) =>
    c.json(
      await agents.setState(c.get('caller'), idParam(c), await readBody(c, agentStateSchema, 1024)),
    ),
  );
  app.post('/agents/:id/test', write, async (c) => {
    const receipt = await agents.test(
      c.get('caller'),
      idParam(c),
      await readBody(c, testAgentSchema, BODY),
    );
    return c.json(receipt, receipt.result === 'started' && receipt.created ? 201 : 200);
  });
  app.get('/agents/:id/conversations', read, async (c) =>
    c.json(
      await agents.conversations(
        c.get('caller'),
        idParam(c),
        readQuery(c, paging.extend(agentConversationFilterSchema.shape)),
      ),
    ),
  );
  app.get('/agents/:id/conversations/:key', read, async (c) =>
    c.json(
      await agents.conversation(c.get('caller'), idParam(c), c.req.param('key') ?? '', page(c)),
    ),
  );
  app.post('/agents/:id/assignments', write, async (c) => {
    const receipt = await agents.start(
      c.get('caller'),
      idParam(c),
      await readBody(c, startAssignmentSchema, BODY),
    );
    return c.json(receipt, receipt.created ? 201 : 200);
  });
  app.post('/agents/:id/messages', write, async (c) => {
    const receipt = await agents.messageAgent(
      c.get('caller'),
      idParam(c),
      await readBody(c, agentMessageSchema, BODY),
    );
    return c.json(receipt, receipt.created ? 201 : 200);
  });

  app.get('/agent-updates', read, async (c) =>
    c.json(
      await agents.updates(
        c.get('caller'),
        readQuery(c, paging.extend(agentUpdateFilterSchema.shape)),
      ),
    ),
  );
  app.get('/assignments', read, async (c) =>
    c.json(
      await agents.listAssignments(
        c.get('caller'),
        readQuery(c, paging.extend(assignmentFilterSchema.shape)),
      ),
    ),
  );
  app.get('/assignments/:id', read, async (c) =>
    c.json(await agents.getAssignment(c.get('caller'), idParam(c))),
  );
  app.get('/assignments/:id/runs', read, async (c) =>
    c.json(await agents.runs(c.get('caller'), idParam(c), page(c))),
  );
  app.get('/assignments/:id/actions', read, async (c) =>
    c.json(await agents.actions(c.get('caller'), idParam(c), page(c))),
  );
  app.post('/assignments/:id/messages', write, async (c) =>
    c.json(
      await agents.messageAssignment(
        c.get('caller'),
        idParam(c),
        await readBody(c, agentMessageSchema, BODY),
      ),
    ),
  );
  app.post('/assignments/:id/questions/:questionId/answer', write, async (c) =>
    c.json(
      await agents.answer(
        c.get('caller'),
        idParam(c),
        idParam(c, 'questionId'),
        await readBody(c, answerQuestionSchema, BODY),
      ),
    ),
  );
  app.post('/assignments/:id/actions/:actionId/resolve', write, async (c) =>
    c.json(
      await agents.resolveAction(
        c.get('caller'),
        idParam(c),
        idParam(c, 'actionId'),
        await readBody(c, resolveActionSchema, 8192),
      ),
    ),
  );
  app.post('/assignments/:id/stop', write, async (c) =>
    c.json(await agents.stop(c.get('caller'), idParam(c))),
  );
}

/**
 * The run's own routes, for the agent role (§5.1). Mounted on the root API:
 * the credential is the run's lease, signed by the worker that claimed it.
 */
export function agentRunRoutes(
  app: Hono<AppEnv>,
  tokens: Pick<RunTokens, 'verifyJob' | 'verifyFunction'>,
  runtime: AgentRuntime,
) {
  const lease = (c: Context) => {
    const token = bearerToken(c.req.header('authorization'));
    if (!token) throw new AppError(401, 'unauthorized', 'send the run credential');
    return tokens.verifyJob(token, 'agent');
  };
  app.post(`${AGENT_RUN_PREFIX}heartbeat`, async (c) => {
    await runtime.heartbeat(await lease(c));
    return c.json({ ok: true });
  });
  app.post(`${AGENT_RUN_PREFIX}load`, async (c) => c.json(await runtime.load(await lease(c))));
  app.post(`${AGENT_RUN_PREFIX}steps`, async (c) => {
    const held = await lease(c);
    return c.json(await runtime.save(held, await readBody(c, agentRunStepSchema, 2 * 1024 * 1024)));
  });
  app.post(`${AGENT_RUN_PREFIX}actions/:actionId`, async (c) =>
    c.json(await runtime.carry(await lease(c), idParam(c, 'actionId'))),
  );
  app.get(`${AGENT_RUN_PREFIX}events`, async (c) => {
    const held = await lease(c);
    const after = z
      .string()
      .regex(/^\d{1,19}$/)
      .safeParse(c.req.query('after') ?? '0');
    if (!after.success) throw new AppError(400, 'invalid_cursor', 'invalid event cursor');
    return c.json(await runtime.next(held, after.data));
  });
  app.post(`${AGENT_RUN_PREFIX}typing`, async (c) => c.json(await runtime.typing(await lease(c))));
  app.post(`${AGENT_RUN_PREFIX}fail`, async (c) => {
    const held = await lease(c);
    const { code, message } = await readBody(c, agentRunFailSchema, 4096);
    return c.json(await runtime.fail(held, code, message));
  });

  // The sandbox of one function call (agents-rebuild-step-2 §6.1), with that call's credential.
  const call = (c: Context) => {
    const token = bearerToken(c.req.header('authorization'));
    if (!token) throw new AppError(401, 'unauthorized', 'send the function credential');
    return tokens.verifyFunction(token);
  };
  app.post(`${AGENT_FUNCTION_PREFIX}step`, async (c) => {
    const held = await call(c);
    return c.json(
      await runtime.step(
        held,
        await readBody(c, agentStepRequestSchema, AGENT_CODE_LIMITS.stepBytes),
      ),
    );
  });
  app.get(`${AGENT_FUNCTION_PREFIX}state`, async (c) => c.json(await runtime.goOn(await call(c))));
}
