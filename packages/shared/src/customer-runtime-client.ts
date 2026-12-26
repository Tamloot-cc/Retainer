import type { RecordingPartInput, RecordingPartTransfer } from './recordings.js';
import type {
  CustomerActionResult,
  CustomerFinish,
  CustomerLineJob,
  CustomerLineReply,
  CustomerSession,
} from './voice-agents.js';

export class CustomerRuntimeError extends Error {
  constructor(readonly status: number) {
    super(`Customer runtime API returned ${status}`);
  }
}

export class CustomerRuntimeApi {
  constructor(
    private readonly origin: string,
    private readonly credential: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async post<T>(
    id: string,
    method: string,
    token: string,
    body: unknown,
    signal?: AbortSignal,
  ) {
    const path = `/v1/voice-agents/runtime/conversations/${encodeURIComponent(id)}/${method}`;
    const response = await this.fetcher(new URL(path, this.origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new CustomerRuntimeError(response.status);
    return (await response.json()) as T;
  }

  claim(id: string, admission: string, signal?: AbortSignal, callSid?: string) {
    return this.post<{
      token: string;
      turn: number;
      session: CustomerSession;
      line?: CustomerLineJob;
    }>(id, 'claim', this.credential, { admission, ...(callSid && { callSid }) }, signal);
  }

  action(
    id: string,
    token: string,
    name: string,
    key: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    return this.post<CustomerActionResult>(
      id,
      `actions/${encodeURIComponent(name)}`,
      token,
      { key, input },
      signal,
    );
  }

  recordingPart(id: string, token: string, part: RecordingPartInput) {
    return this.post<RecordingPartTransfer>(id, 'recording/parts', token, part);
  }

  recordingSeal(id: string, token: string, parts: RecordingPartInput[], durationMs: number) {
    return this.post<{ id: string }>(id, 'recording/seal', token, { parts, durationMs });
  }

  reply(id: string, token: string, result: CustomerFinish) {
    return this.post<{ outcome: CustomerFinish['outcome']; eventId: string | null }>(
      id,
      'reply',
      token,
      result,
    );
  }

  lineReply(id: string, token: string, messageId: string, reply: CustomerLineReply) {
    return this.post<{ status: CustomerLineReply['status'] }>(
      id,
      `messages/${encodeURIComponent(messageId)}/reply`,
      token,
      reply,
    );
  }

  /** The bytes of a file the customer sent, or null when it is larger than the model takes. */
  async file(id: string, token: string, messageId: string, maxBytes: number, signal: AbortSignal) {
    const { url } = await this.post<{ url: string }>(
      id,
      `messages/${encodeURIComponent(messageId)}/file`,
      token,
      {},
      signal,
    );
    // The provider's temporary address. It needs no credential, so none is sent.
    const response = await this.fetcher(url, { redirect: 'error', signal });
    if (!response.ok || !response.body) throw new CustomerRuntimeError(response.status);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  finish(id: string, token: string, result: CustomerFinish) {
    return this.post<{ outcome: CustomerFinish['outcome']; eventId: string | null }>(
      id,
      'finish',
      token,
      result,
    );
  }
}
