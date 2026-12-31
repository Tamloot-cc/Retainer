import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

/** A Messages endpoint for the Agents Compose test. Both model paths use HTTP. */
export async function startAgentsModel(reply) {
  const requests = [];
  const problems = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/messages') {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(input);
      writeMessage(response, input, await reply(input));
    } catch (error) {
      problems.push(error.message);
      response.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: error.message },
        }),
      );
    }
  });
  // Docker Desktop reaches the host fixture via host.docker.internal.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, resolve);
  });
  return {
    port: server.address().port,
    requests,
    problems,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function writeMessage(response, input, content) {
  const stopReason = content.some(({ type }) => type === 'tool_use') ? 'tool_use' : 'end_turn';
  const usage = { input_tokens: 12, output_tokens: 7 };
  const message = {
    id: `msg_${randomUUID()}`,
    type: 'message',
    role: 'assistant',
    model: input.model,
  };
  if (!input.stream) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        ...message,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage,
      }),
    );
    return;
  }

  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', {
    message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  for (const [index, block] of content.entries()) {
    const tool = block.type === 'tool_use';
    event('content_block_start', {
      index,
      content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' },
    });
    event('content_block_delta', {
      index,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text },
    });
    event('content_block_stop', { index });
  }
  event('message_delta', { delta: { stop_reason: stopReason }, usage: { output_tokens: 7 } });
  event('message_stop', {});
  response.end();
}
