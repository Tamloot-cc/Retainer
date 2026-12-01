import { createEmulator, type Emulator } from 'emulate';
import { afterAll, beforeAll } from 'vitest';
import { GmailProvider } from './gmail-provider.js';

/**
 * A Gmail reader that sends the provider's requests to the real Gmail host
 * through `transport`, as the runner's mailbox reader does.
 */
export function gmailProviderFor(
  transport: typeof fetch,
  signal: AbortSignal = new AbortController().signal,
) {
  return new GmailProvider((path, query, signal) => {
    const target = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
    target.search = query.toString();
    return transport(target, { signal });
  }, signal);
}

/**
 * Starts vercel-labs/emulate's Google service for one test file, signed in as
 * `email`, and returns a transport that sends any googleapis.com request to it.
 * `seed` takes emulate's `google` seed keys (messages, calendars, ...).
 */
export function useGoogleEmulator(email: string, seed: Record<string, unknown> = {}) {
  const token = 'retainer-test-token';
  let emulator: Emulator | undefined;
  beforeAll(async () => {
    emulator = await createEmulator({
      service: 'google',
      port: 0,
      seed: {
        tokens: { [token]: { login: email } },
        google: { users: [{ email }], ...seed },
      },
    });
  });
  afterAll(() => emulator?.close());

  const transport: typeof fetch = (input, init) => {
    if (!emulator) throw new Error('Google emulator is not running');
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${token}`);
    return fetch(`${emulator.url}${url.pathname}${url.search}`, { ...init, headers });
  };
  return { transport };
}
