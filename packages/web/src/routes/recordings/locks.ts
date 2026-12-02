/**
 * Which tab owns a recording (recording spec §12). The tab that captures a
 * recording holds its capture lock until the audio is all saved, and any tab
 * that sends or seals a recording's parts holds its send lock meanwhile. Web
 * Locks are shared by every tab of one origin and are released when a tab
 * closes, so a recording another tab is still capturing is never offered
 * for recovery here. Without Web Locks a tab only knows its own recording.
 */

export type Locks = {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
  query(): Promise<{ held?: { name?: string }[] }>;
};

export const captureLock = (id: string) => `retainer-recording-capture:${id}`;
export const sendLock = (id: string) => `retainer-recording-send:${id}`;

export function browserLocks(): Locks | undefined {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks as unknown as Locks | undefined;
}

/**
 * Runs `run` holding the named lock. With `ifAvailable`, returns
 * `{ held: false }` at once when another tab holds it. Without Web Locks it
 * just runs.
 */
export async function withLock<T>(
  locks: Locks | undefined,
  name: string,
  run: () => Promise<T>,
  options: { ifAvailable?: boolean } = {},
): Promise<{ held: true; value: T } | { held: false }> {
  if (!locks) return { held: true, value: await run() };
  return locks.request(name, options, async (lock) =>
    lock ? { held: true as const, value: await run() } : { held: false as const },
  );
}

/**
 * Holds a lock until `release` is called. Resolves once the lock is held,
 * so the caller knows no other tab has it.
 */
export function holdLock(locks: Locks | undefined, name: string): Promise<() => void> {
  if (!locks) return Promise.resolve(() => {});
  return new Promise((held) => {
    void locks.request(
      name,
      {},
      () =>
        new Promise<void>((release) => {
          held(release);
        }),
    );
  });
}

/** The names of the locks any tab holds now. */
export async function heldLocks(locks: Locks | undefined): Promise<Set<string>> {
  if (!locks) return new Set();
  const state = await locks.query();
  return new Set((state.held ?? []).flatMap((l) => (l.name ? [l.name] : [])));
}

/** A stand-in for Web Locks in tests: one origin's locks, shared by "tabs". */
export class FakeLocks implements Locks {
  private readonly holders = new Map<string, Promise<void>>();
  async request<T>(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T> {
    if (options.ifAvailable && this.holders.has(name)) return callback(null);
    while (this.holders.has(name)) await this.holders.get(name);
    let release = () => {};
    this.holders.set(
      name,
      new Promise<void>((r) => {
        release = r;
      }),
    );
    try {
      return await callback({ name });
    } finally {
      this.holders.delete(name);
      release();
    }
  }
  async query() {
    return { held: [...this.holders.keys()].map((name) => ({ name })) };
  }
}
