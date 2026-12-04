import {
  customerActionRequest,
  customerChannel,
  customerFinish,
  customerLineReply,
  recordingPartSchema,
  sealRecordingSchema,
} from '@retainer/shared';
import type { Hono } from 'hono';
import { z } from 'zod';
import { bearerToken, requireScope } from '../../auth/middleware.js';
import type { FeatureBuilds } from '../../builds/service.js';
import { customerUnauthorized } from '../../customer-agent-runtime/credentials.js';
import type { CustomerActions } from '../../customer-agents/actions.js';
import {
  type CustomerConversations,
  conversationVersion,
  customerActor,
} from '../../customer-agents/conversation.js';
import type { CustomerLines } from '../../customer-agents/lines.js';
import { isUuid } from '../../db/ids.js';
import { AppError, notFound } from '../../errors.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import type { Recordings } from '../../recordings/service.js';

const runtime = '/v1/customer-agents/runtime/conversations/:id';
const bodyLimit = 256 * 1024;
const auth = (header: string | undefined) => {
  const token = bearerToken(header);
  if (!token) throw customerUnauthorized();
  return token;
};

export function customerRuntimeRoutes(
  app: Hono<AppEnv>,
  conversations: CustomerConversations,
  actions: CustomerActions,
  recordings: Recordings,
  lines: CustomerLines,
) {
  app.post(`${runtime}/messages/:messageId/reply`, async (c) => {
    const token = auth(c.req.header('authorization'));
    const reply = await readBody(c, customerLineReply, bodyLimit);
    const id = idParam(c);
    const messageId = c.req.param('messageId');
    if (!isUuid(messageId)) throw customerUnauthorized();
    const stored = await lines.storeReply(id, token, messageId, reply);
    // Sending and the sender's next message continue after the answer is stored.
    await lines.pump(stored.workspace, id);
    return c.json({ status: stored.status });
  });
  app.post(`${runtime}/claim`, async (c) => {
    const credential = auth(c.req.header('authorization'));
    const { admission } = await readBody(
      c,
      z.strictObject({ admission: z.string().max(200) }),
      1024,
    );
    return c.json(await conversations.claim(idParam(c), admission, credential, c.req.raw.signal));
  });
  app.post(`${runtime}/actions/:name`, async (c) => {
    const token = auth(c.req.header('authorization'));
    const { key, input } = await readBody(c, customerActionRequest, bodyLimit);
    return c.json(await actions.run(idParam(c), token, c.req.param('name'), key, input));
  });
  app.post(`${runtime}/recording/parts`, async (c) => {
    const token = auth(c.req.header('authorization'));
    const part = await readBody(c, recordingPartSchema, 1024);
    return c.json(
      await conversations.withToken(
        idParam(c),
        token,
        async (tx, row) => {
          const { definition } = await conversationVersion(tx, row);
          if (
            row.preview_by ||
            row.channel !== 'voice' ||
            row.status !== 'open' ||
            !row.started_at ||
            !definition.voice.record ||
            !conversations.agents.options.speechAvailable
          )
            throw customerUnauthorized();
          return recordings.callPart(
            tx,
            {
              id: row.id,
              workspace: row.workspace_id,
              actor: customerActor(row, definition.name),
              startedAt: row.started_at,
            },
            part,
          );
        },
        true,
      ),
    );
  });
  app.post(`${runtime}/recording/seal`, async (c) => {
    const token = auth(c.req.header('authorization'));
    const seal = await readBody(
      c,
      sealRecordingSchema.pick({ parts: true, durationMs: true }),
      bodyLimit,
    );
    return c.json(
      await conversations.withToken(
        idParam(c),
        token,
        async (tx, row) => {
          if (row.preview_by || row.channel !== 'voice' || row.status !== 'open')
            throw customerUnauthorized();
          return recordings.sealCall(tx, row.id, seal);
        },
        true,
      ),
    );
  });
  app.post(`${runtime}/reply`, async (c) => {
    const token = auth(c.req.header('authorization'));
    return c.json(
      await conversations.finish(
        idParam(c),
        token,
        await readBody(c, customerFinish, bodyLimit),
        'text',
      ),
    );
  });
  app.post(`${runtime}/finish`, async (c) => {
    const token = auth(c.req.header('authorization'));
    return c.json(
      await conversations.finish(idParam(c), token, await readBody(c, customerFinish, bodyLimit)),
    );
  });
}

export function customerAgentRoutes(
  app: Hono<AppEnv>,
  conversations: CustomerConversations,
  builds: FeatureBuilds,
) {
  const { agents } = conversations;
  app.get('/customer-agents', requireScope('read'), async (c) =>
    c.json(await agents.list(c.get('caller'))),
  );
  app.get('/customer-agents/:id', requireScope('read'), async (c) =>
    c.json(await agents.read(c.get('caller'), idParam(c))),
  );
  app.post('/customer-agents/:id/publish', requireScope('admin'), async (c) => {
    const { proposalId } = await readBody(c, z.strictObject({ proposalId: z.uuid() }), 1024);
    return c.json(await agents.publish(c.get('caller'), idParam(c), proposalId));
  });
  app.post('/customer-agents/:id/lines', requireScope('admin'), async (c) =>
    c.json(await agents.addWebLink(c.get('caller'), idParam(c)), 201),
  );
  app.delete('/customer-agents/:id/lines/:lineId', requireScope('admin'), async (c) => {
    const lineId = c.req.param('lineId');
    if (!isUuid(lineId)) throw notFound('web link');
    return c.json(await agents.removeWebLink(c.get('caller'), idParam(c), lineId));
  });
  app.get('/customer-conversations', requireScope('read'), async (c) => {
    const query = z
      .object({
        agentId: z.uuid().optional(),
        cursor: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      })
      .safeParse(c.req.query());
    if (!query.success) throw new AppError(400, 'invalid_request', 'Invalid conversation query');
    return c.json(await agents.conversations(c.get('caller'), query.data));
  });
  app.post('/customer-agents/:id/pause', requireScope('admin'), async (c) => {
    const { paused } = await readBody(c, z.strictObject({ paused: z.boolean() }), 1024);
    return c.json(await agents.pause(c.get('caller'), idParam(c), paused));
  });
  app.post('/customer-agents/:id/test', requireScope('write'), async (c) => {
    if (c.req.header('authorization')) throw notFound('customer agent preview');
    const caller = c.get('caller');
    const id = idParam(c);
    const input = await readBody(
      c,
      z.strictObject({
        proposalId: z.uuid().optional(),
        channel: customerChannel,
        number: z.string().max(48).optional(),
        conversationId: z.uuid().optional(),
        text: z.string().trim().min(1).max(8000).optional(),
      }),
      bodyLimit,
    );
    const definition = input.proposalId
      ? (await agents.read(caller, id)).proposals.find(({ id }) => id === input.proposalId)
          ?.definition
      : await builds.customerPreview(caller, id, true);
    if (!definition) throw notFound('customer agent proposal');
    if (input.channel === 'text' && !input.text)
      throw new AppError(400, 'customer_text_required', 'Enter a message to begin a typed preview');
    const admission = await conversations.preview(caller, definition, input.channel, input);
    if (input.channel === 'voice') return c.json(admission);
    const textRuntime = agents.options.text;
    if (!textRuntime?.origin)
      throw new AppError(503, 'customer_runtime_unavailable', 'The text runtime is unavailable');
    let reply: Response;
    try {
      reply = await fetch(new URL(`/customers/${admission.id}/run`, textRuntime.origin), {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${textRuntime.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ admission: admission.admission, text: input.text }),
        signal: AbortSignal.timeout(175_000),
      });
    } catch {
      throw new AppError(503, 'customer_runtime_unavailable', 'The text runtime is unavailable');
    }
    if (!reply.ok)
      throw new AppError(
        503,
        'customer_preview_failed',
        'The agent could not complete the preview',
      );
    return c.json({ ...((await reply.json()) as object), conversationId: admission.id });
  });
}
