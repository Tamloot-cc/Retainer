import type { RecordingPartInput, RecordingPartTransfer } from './recordings.js';
import type {
  CustomerActionResult,
  CustomerFinish,
  CustomerLineJob,
  CustomerLineReply,
  CustomerSession,
} from './voice-agents.js';

/** How long the runtime waits for a typing request. The API gives up on the provider sooner. */
export const CUSTOMER_TYPING_WAIT_MS = 5_000;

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

  /** Shows typing in the customer's chat for up to 25 more seconds. */
  async lineTyping(id: string, token: string, messageId: string) {
    const path = `messages/${encodeURIComponent(messageId)}/typing`;
    await this.post(id, path, token, {}, AbortSignal.timeout(CUSTOMER_TYPING_WAIT_MS));
  }

  /** A temporary address for the file of a message. It needs no credential. */
  async fileLink(id: string, token: string, messageId: string, signal: AbortSignal) {
    const path = `messages/${encodeURIComponent(messageId)}/file`;
    return (await this.post<{ url: string }>(id, path, token, {}, signal)).url;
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
