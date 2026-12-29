import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { stream as honoStream } from 'hono/streaming';
import { z } from 'zod';
import { type AgentSessions, MAX_STREAM_BODY_BYTES } from '../../agent-sessions/service.js';
import type { WhatsAppTransport } from '../../agent-sessions/whatsapp-provider.js';
import type { WhatsAppWorker } from '../../agent-sessions/whatsapp-worker.js';
import { bearerToken } from '../../auth/middleware.js';
import { AppError } from '../../errors.js';
import { readBody } from '../../http/request.js';
import { type AppEnv, errorResponse, toAppError } from '../../http/response.js';
import { log } from '../../log.js';

/**
 * Bodies the runtime routes read, refused with 413 before they are buffered
 * or parsed: the routes sit outside `/v1`'s authentication, so the check
 * comes before any credential is looked at. A tool call carries the model's
 * input for one Retainer or extension tool; the rest carry a few fields.
 */
const TOOL_BODY_BYTES = 6 * 1024 * 1024;
const RUNTIME_BODY_BYTES = 64 * 1024;
const limitBody = (maxSize: number) =>
  bodyLimit({ maxSize, onError: (c) => c.json({ code: 'payload_too_large' }, 413) });

/** The runtime routes answer errors as `{ code, message }` (agent spec §6.1). */
function runtimeError(c: Context, error: unknown) {
  const appError = toAppError(error);
  return c.json(
    { code: appError.code, message: appError.message },
    appError.status as 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503,
  );
}

const param = (c: Context, name: string) => c.req.param(name) ?? '';

async function jsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new AppError(400, 'invalid_request', 'send a JSON body');
  }
}

/**
 * The routes the agent runtime calls for each turn (agent spec §6.1), outside
 * `/v1`'s authentication: a claim takes the runtime credential and the
 * client's stream token, everything else a turn token. These are the only
 * routes a turn token reaches; every other route refuses it.
 */
export function agentRuntimeRoutes(
  app: Hono<AppEnv>,
  agent: AgentSessions,
  whatsapp?: { provider: WhatsAppTransport; worker: WhatsAppWorker },
) {
  const base = '/v1/agent/runtime/sessions/:id';
  const run =
    (fn: (c: Context, token: string | undefined) => Promise<Response>) => async (c: Context) => {
      try {
        return await fn(c, bearerToken(c.req.header('authorization')));
      } catch (error) {
        return runtimeError(c, error);
      }
    };
  const turnToken = (token: string | undefined) => {
    if (!token) throw new AppError(401, 'unauthorized', 'send the turn token');
    return token;
  };
  const small = limitBody(RUNTIME_BODY_BYTES);
  app.post(
    `${base}/claim`,
    small,
    run(async (c, token) => {
      const claim = await agent.claim(token, param(c, 'id'), await jsonBody(c));
      if (claim.channel) {
        const { typingMessageId, ...channel } = claim.channel;
        if (typingMessageId)
          await whatsapp?.provider
            .typing(typingMessageId)
            .catch(() => log.warn('WhatsApp typing failed'));
        return c.json({ ...claim, channel });
      }
      return c.json(claim);
    }),
  );
  app.post(
    `${base}/tools/:name`,
    limitBody(TOOL_BODY_BYTES),
    run(async (c, token) =>
      c.json(
        await agent.tool(turnToken(token), param(c, 'id'), param(c, 'name'), await jsonBody(c)),
      ),
    ),
  );
  app.post(
    `${base}/report`,
    small,
    run(async (c, token) =>
      c.json(await agent.report(turnToken(token), param(c, 'id'), await jsonBody(c))),
    ),
  );
  app.post(
    `${base}/input-saved`,
    small,
    run(async (c, token) => {
      await agent.inputSaved(turnToken(token), param(c, 'id'));
      return c.body(null, 204);
    }),
  );
  // WhatsApp only: Meta drops the typing indicator after 25 seconds, and an
  // answer goes out when its turn closes rather than at the worker's next pass.
  app.post(
    `${base}/typing`,
    small,
    run(async (c, token) => {
      const target = await agent.typingTarget(turnToken(token), param(c, 'id'));
      if (target)
        await whatsapp?.provider.typing(target).catch(() => log.warn('WhatsApp typing failed'));
      return c.body(null, 204);
    }),
  );
  app.post(
    `${base}/deliver`,
    small,
    run(async (c, token) => {
      const closed = await agent.closedWhatsAppTurn(turnToken(token), param(c, 'id'));
      if (closed && whatsapp) {
        const deadline = Date.now() + 20_000;
        await whatsapp.worker.deliverTurn(closed.workspaceId, closed.turnId, deadline);
        // Messages that came in during the turn start the next one now.
        await whatsapp.worker.dispatch(deadline);
      }
      return c.body(null, 204);
    }),
  );
  app.get(
    `${base}/turn`,
    run(async (c, token) => c.json(await agent.turn(turnToken(token), param(c, 'id')))),
  );
  app.post(
    `${base}/close`,
    small,
    run(async (c, token) =>
      c.json(await agent.close(turnToken(token), param(c, 'id'), await jsonBody(c))),
    ),
  );
}

/** A UI message stream error event, for a stream the agent stopped sending mid-turn. */
const LOST_UPSTREAM = `data: ${JSON.stringify({
  type: 'error',
  errorText: 'connection to the agent was lost',
})}\n\n`;

/** Where the last complete SSE event in `bytes` ends (after its blank line), or 0. */
function completeEvents(bytes: Uint8Array) {
  for (let i = bytes.length - 1; i > 0; i--)
    if (bytes[i] === 10 && bytes[i - 1] === 10) return i + 1;
  return 0;
}

/**
 * Self-hosted: the server forwards a chat's stream to the agent container
 * (agent spec §13), so the web app keeps one origin. Unbuffered; the stream
 * token travels as is and the container checks it at its claim. When the
 * client leaves, the upstream response is still read to its end, so the turn
 * runs to its end and is saved.
 */
export function agentStreamForward(app: Hono<AppEnv>, upstream: string | undefined) {
  // Refused before it is buffered: this route is outside `/v1`'s authentication.
  app.post('/v1/agent/chats/:id/stream', limitBody(MAX_STREAM_BODY_BYTES), async (c) => {
    if (!upstream)
      return errorResponse(
        c,
        new AppError(503, 'agent_unavailable', 'the workspace agent is not set up on this server'),
      );
    const id = param(c, 'id');
    const target = new URL(
      `chats/${encodeURIComponent(id)}/stream`,
      `${upstream.replace(/\/$/, '')}/`,
    );
    const headers = new Headers();
    for (const name of ['authorization', 'content-type', 'accept']) {
      const value = c.req.header(name);
      if (value) headers.set(name, value);
    }
    let response: Response;
    try {
      response = await fetch(target, {
        method: 'POST',
        headers,
        body: await c.req.arrayBuffer(),
      });
    } catch {
      return errorResponse(c, new AppError(503, 'agent_unavailable', 'the agent is not reachable'));
    }
    const body = response.body;
    const out = new Headers();
    for (const name of ['content-type', 'cache-control', 'x-vercel-ai-ui-message-stream'])
      if (response.headers.get(name)) out.set(name, response.headers.get(name) as string);
    out.set('x-accel-buffering', 'no');
    if (!body) return new Response(null, { status: response.status, headers: out });
    c.status(response.status as 200);
    for (const [name, value] of out) c.header(name, value);
    const reader = body.getReader();
    const stream = response.headers.get('content-type')?.startsWith('text/event-stream') ?? false;
    return honoStream(c, async (sink) => {
      let clientGone = false;
      sink.onAbort(() => {
        clientGone = true;
      });
      const write = async (data: Uint8Array | string) => {
        if (clientGone || data.length === 0) return;
        await sink.write(data).catch(() => {
          clientGone = true;
        });
      };
      // Only whole events are passed on: the agent writes `data: …\n\n`, and the
      // bytes after the last blank line wait for the chunk that completes them.
      let held = new Uint8Array(0);
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch {
          // The agent's connection dropped mid-turn (a crash, a redeploy): drop the
          // event it was cut off in, which the client can't parse, and end the
          // client's stream with an error event it can show, instead of failing here.
          await write(LOST_UPSTREAM);
          break;
        }
        if (chunk.done) {
          // A stream that ends partway through an event lost its connection all the
          // same; a reply that isn't a stream (a JSON error) goes on as it is.
          await write(held.length && stream ? LOST_UPSTREAM : held);
          break;
        }
        let bytes = chunk.value;
        if (held.length) {
          bytes = new Uint8Array(held.length + chunk.value.length);
          bytes.set(held);
          bytes.set(chunk.value, held.length);
        }
        const end = completeEvents(bytes);
        await write(bytes.subarray(0, end));
        held = bytes.slice(end);
      }
    });
  });
}

/** A person's chats (agent spec §6.1): their session or the CLI login. */
export function agentChatRoutes(
  app: Hono<AppEnv>,
  agent: AgentSessions | undefined,
  publicOrigin: string | undefined,
) {
  const need = () => {
    if (!agent)
      throw new AppError(
        503,
        'agent_unavailable',
        'the workspace agent is not set up on this server',
      );
    return agent;
  };
  app.post('/agent/chats', async (c) => {
    const { client } = await readBody(
      c,
      z.strictObject({ client: z.enum(['web', 'cli']).optional() }),
      1024,
    );
    return c.json(await need().createChat(c.get('caller'), client), 201);
  });
  app.post('/agent/automation-chats/:id', async (c) =>
    c.json(await need().automationChat(c.get('caller'), param(c, 'id'))),
  );
  app.post('/agent/automation-request-chats/:id', async (c) =>
    c.json(await need().automationChat(c.get('caller'), param(c, 'id'), 'request')),
  );
  app.post('/agent/voice-automation-chats/:id', async (c) =>
    c.json(await need().automationChat(c.get('caller'), param(c, 'id'), 'voice_agent')),
  );
  app.post('/agent/page-chats/:id', async (c) =>
    c.json(await need().pageChat(c.get('caller'), param(c, 'id'))),
  );
  app.get('/agent/chats', async (c) => c.json(await need().listChats(c.get('caller'))));
  app.get('/agent/chats/:id', async (c) =>
    c.json(await need().getChat(c.get('caller'), param(c, 'id'))),
  );
  app.post('/agent/chats/:id/token', async (c) =>
    c.json(
      await need().streamToken(
        c.get('caller'),
        param(c, 'id'),
        publicOrigin ?? new URL(c.req.url).origin,
      ),
    ),
  );
  app.post('/agent/chats/:id/cancel', async (c) =>
    c.json(await need().cancel(c.get('caller'), param(c, 'id'))),
  );
  app.delete('/agent/chats/:id', async (c) => {
    await need().deleteChat(c.get('caller'), param(c, 'id'));
    return c.body(null, 204);
  });
}
