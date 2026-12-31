import {
  customerActionRequest,
  customerChannel,
  customerFinish,
  customerLineReply,
  recordingPartSchema,
  sealRecordingSchema,
  twilioCallSid,
  voiceLineInput,
} from '@retainer/shared';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { PhoneLine } from '../../agents/phone-line.js';
import { bearerToken, requireScope } from '../../auth/middleware.js';
import type { FeatureBuilds } from '../../builds/service.js';
import { isUuid } from '../../db/ids.js';
import { AppError, notFound } from '../../errors.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import type { Recordings } from '../../recordings/service.js';
import {
  customerUnauthorized,
  readAdmission,
  readConversation,
} from '../../voice-agent-runtime/credentials.js';
import type { CustomerActions } from '../../voice-agents/actions.js';
import {
  type CustomerConversations,
  conversationVersion,
  customerActor,
} from '../../voice-agents/conversation.js';
import { readCustomerConversation } from '../../voice-agents/detail.js';
import type { CustomerLines } from '../../voice-agents/lines.js';
import { previewMessage } from '../../voice-agents/typed-test.js';

const runtime = '/v1/voice-agents/runtime/conversations/:id';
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
  agentLine?: PhoneLine,
) {
  /** The line of an agent's call. A voice agent's conversation has none. */
  const lineOf = async (workspaceId: string, id: string) =>
    (await agentLine?.owns(workspaceId, id)) ? agentLine : undefined;
  const lineWith = (token: string, id: string) =>
    lineOf(readConversation(token, id).workspaceId, id);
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
  app.post(`${runtime}/messages/:messageId/file`, async (c) => {
    const token = auth(c.req.header('authorization'));
    const messageId = c.req.param('messageId');
    if (!isUuid(messageId)) throw customerUnauthorized();
    return c.json({ url: await lines.fileLink(idParam(c), token, messageId) });
  });
  app.post(`${runtime}/messages/:messageId/typing`, async (c) => {
    const token = auth(c.req.header('authorization'));
    const messageId = c.req.param('messageId');
    if (!isUuid(messageId)) throw customerUnauthorized();
    await lines.showTyping(idParam(c), token, messageId);
    return c.json({});
  });
  app.post(`${runtime}/claim`, async (c) => {
    const credential = auth(c.req.header('authorization'));
    const { admission, callSid } = await readBody(
      c,
      z.strictObject({
        admission: z.string().max(200),
        callSid: twilioCallSid.optional(),
      }),
      1024,
    );
    const id = idParam(c);
    const line = await lineOf(readAdmission(admission, id).workspaceId, id);
    return c.json(
      await (line ?? conversations).claim(id, admission, credential, c.req.raw.signal, callSid),
    );
  });
  app.post(`${runtime}/actions/:name`, async (c) => {
    const token = auth(c.req.header('authorization'));
    const { key, input } = await readBody(c, customerActionRequest, bodyLimit);
    const id = idParam(c);
    const line = await lineWith(token, id);
    const name = c.req.param('name');
    return c.json(
      await (line
        ? line.action(id, token, name, key, input)
        : actions.run(id, token, name, key, input)),
    );
  });
  app.post(`${runtime}/recording/parts`, async (c) => {
    const token = auth(c.req.header('authorization'));
    const part = await readBody(c, recordingPartSchema, 1024);
    const line = await lineWith(token, idParam(c));
    if (line)
      return c.json(
        await line.recording(idParam(c), token, (tx, call) => recordings.callPart(tx, call, part)),
      );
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
    const line = await lineWith(token, idParam(c));
    if (line)
      return c.json(
        await line.recording(idParam(c), token, (tx, call) =>
          recordings.sealCall(tx, call.id, seal),
        ),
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
    const finish = await readBody(c, customerFinish, bodyLimit);
    const line = await lineWith(token, idParam(c));
    return c.json(await (line ?? conversations).finish(idParam(c), token, finish));
  });
}

export function voiceAgentRoutes(
  app: Hono<AppEnv>,
  conversations: CustomerConversations,
  builds: FeatureBuilds,
) {
  const { agents } = conversations;
  app.get('/voice-agents', requireScope('read'), async (c) =>
    c.json(await agents.list(c.get('caller'))),
  );
  app.get('/voice-agents/:id', requireScope('read'), async (c) =>
    c.json(await agents.read(c.get('caller'), idParam(c))),
  );
  app.post('/voice-agents/:id/publish', requireScope('write'), async (c) => {
    const { proposalId, allowAccess, reviewImpact } = await readBody(
      c,
      z.strictObject({
        proposalId: z.uuid(),
        allowAccess: z.string().optional(),
        reviewImpact: z.string().optional(),
      }),
      1024,
    );
    return c.json(
      await agents.publish(c.get('caller'), idParam(c), proposalId, allowAccess, reviewImpact),
    );
  });
  app.post('/voice-agents/:id/access', requireScope('write'), async (c) => {
    const input = await readBody(
      c,
      z.discriminatedUnion('action', [
        z.strictObject({
          proposalId: z.uuid(),
          action: z.literal('request'),
          digest: z.string().optional(),
        }),
        z.strictObject({
          proposalId: z.uuid(),
          action: z.enum(['allow', 'decline']),
          digest: z.string(),
        }),
      ]),
      1024,
    );
    const id = idParam(c);
    return c.json(
      input.action === 'request'
        ? await agents.requestAccess(c.get('caller'), id, input.proposalId, input.digest)
        : await agents.decideAccess(
            c.get('caller'),
            id,
            input.proposalId,
            input.digest,
            input.action === 'allow',
          ),
    );
  });
  app.delete('/voice-agents/:id/versions/:versionId/access', requireScope('write'), async (c) =>
    c.json(await agents.revokeAccess(c.get('caller'), idParam(c), idParam(c, 'versionId'))),
  );
  app.post('/voice-agents/:id/restore', requireScope('write'), async (c) => {
    const input = await readBody(
      c,
      z.strictObject({ versionId: z.uuid(), baseVersionId: z.uuid() }),
      1024,
    );
    return c.json(
      await agents.restore(c.get('caller'), idParam(c), input.versionId, input.baseVersionId),
      202,
    );
  });
  app.get('/voice-numbers', requireScope('read'), async (c) =>
    c.json(await agents.numbers(c.get('caller'))),
  );
  app.put('/voice-lines', requireScope('write'), async (c) =>
    c.json(await agents.setLine(c.get('caller'), await readBody(c, voiceLineInput, 1024))),
  );
  app.post('/voice-agents/:id/lines', requireScope('admin'), async (c) =>
    c.json(await agents.addWebLink(c.get('caller'), idParam(c)), 201),
  );
  app.delete('/voice-agents/:id/lines/:lineId', requireScope('admin'), async (c) => {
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
  app.get('/customer-conversations/:id', requireScope('read'), async (c) =>
    c.json(await readCustomerConversation(agents.sql, c.get('caller'), idParam(c))),
  );
  app.post('/voice-agents/:id/pause', requireScope('write'), async (c) => {
    const { paused } = await readBody(c, z.strictObject({ paused: z.boolean() }), 1024);
    return c.json(await agents.pause(c.get('caller'), idParam(c), paused));
  });
  app.post('/voice-agents/:id/test', requireScope('write'), async (c) => {
    if (c.req.header('authorization')) throw notFound('voice agent preview');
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
    if (!definition) throw notFound('voice agent proposal');
    if (input.channel === 'text' && !input.text)
      throw new AppError(400, 'customer_text_required', 'Enter a message to begin a typed preview');
    return c.json(
      input.channel === 'voice'
        ? await conversations.preview(caller, definition, 'voice', input)
        : await previewMessage(agents, caller, definition, { ...input, text: input.text ?? '' }),
    );
  });
}
