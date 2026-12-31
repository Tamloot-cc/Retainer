import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { type ExecutionResult, type Invocation, isRetryLater } from '@retainer/extension';
import { RetainerApiError, RetainerClient } from '@retainer/sdk';
import { EVENT_CONTENT_MAX, rtlEmailHtml } from '@retainer/shared';
import { convert } from 'html-to-text';
import { z } from 'zod';
import { apiFetch, readBounded, retryAfterSeconds, transient } from './outcome.js';
import {
  RESEND_INBOX,
  RESEND_INBOX_FUNCTION_IDS,
  RESEND_INBOX_LIMITS,
} from './resend-inbox-contract.js';

export const RESEND_ORIGIN = 'https://api.resend.com';
/** The most of one Resend answer the runner reads. */
const ANSWER_BYTES = 16 * 1024 * 1024;
/**
 * Provider pages (thread lists and email lists) one scheduled poll may read.
 */
export const POLL_PAGE_BUDGET = 10;
/** Each completed scan reaches this far below the previous one's upper watermark. */
export const POLL_OVERLAP_MS = 5 * 60_000;
/** Pages of 100 earlier source items one poll rechecks during a recovery pass. */
export const RECOVERY_PAGE_BUDGET = 4;
export const RECOVERY_INTERVAL_MS = 24 * 3_600_000;
/** Waits before the same-key replays of a send whose answer was lost. */
const SEND_REPLAY_DELAYS_MS = [500, 2_000];
/** A replay starts only with this much of the run left: one request timeout and a margin. */
const SEND_REPLAY_ROOM_MS = 25_000;
/** Resend keeps idempotency keys for 24 hours; a send older than this has an unknown outcome. */
export const SEND_KEY_WINDOW_MS = 23 * 3_600_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A fixed reason. Never carries Resend's message, a response body, a header or the key. */
export class ResendError extends Error {
  constructor(
    readonly code: string,
    readonly retry = false,
    readonly status?: number,
    readonly retryAfterSeconds = 30,
  ) {
    super(code);
  }
}
/** A refusal the caller sees by code (spec §3.1, §3.4). */
class Refusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const resendId = z.string().regex(uuid);
const time = z.iso.datetime({ offset: true });
const addressList = z
  .union([z.string().max(5000), z.array(z.string().max(5000)).max(1000)])
  .nullable()
  .optional()
  .transform((v) => (v == null ? [] : typeof v === 'string' ? [v] : v));
const domainList = z.object({
  data: z
    .array(
      z.object({
        name: z.string().max(253),
        status: z.string().max(50),
        capabilities: z
          .object({ receiving: z.string().max(50).optional() })
          .nullable()
          .optional(),
      }),
    )
    .max(100),
  has_more: z.boolean().optional(),
});
/** What creating an inbox or draft, sending and replying all answer. */
const createdId = z.object({ id: resendId });
const inboxView = z.object({ id: resendId, name: z.string().max(200).nullable().optional() });
const listedThread = z.object({ id: resendId, received_at: time });
const threadPage = z.object({
  data: z.array(listedThread).max(100),
  has_more: z.boolean(),
});
const emailPage = z.object({
  data: z.array(z.object({ id: resendId })).max(100),
  has_more: z.boolean(),
});
export const resendEmail = z.object({
  id: resendId,
  direction: z.enum(['inbound', 'outbound']),
  from: z.string().max(5000),
  to: addressList,
  cc: addressList,
  reply_to: addressList,
  subject: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  attachments: z
    .array(
      z.object({
        filename: z.string().max(1000).nullable().optional(),
        size: z.number().nonnegative().nullable().optional(),
      }),
    )
    .max(1000)
    .nullable()
    .optional(),
  received_at: time,
});
export type ResendEmail = z.infer<typeof resendEmail>;

/**
 * The only way the bundle talks to Resend (spec §4.5, safeguard 3): a fixed
 * origin, a closed set of operations and validated path segments. Apart from
 * setup's three team calls, every path is under `/inboxes/<own id>/`, and the
 * inbox ID comes only from installation KV.
 */
export class Resend {
  constructor(
    private readonly key: string,
    private readonly signal: AbortSignal,
    private readonly transport: typeof fetch = fetch,
  ) {}
  private async request<T>(
    method: 'GET' | 'POST',
    segments: string[],
    schema: z.ZodType<T>,
    options: { query?: Record<string, string>; body?: unknown; idempotencyKey?: string } = {},
  ): Promise<T> {
    const url = new URL(`/${segments.map(encodeURIComponent).join('/')}`, RESEND_ORIGIN);
    for (const [name, value] of Object.entries(options.query ?? {}))
      url.searchParams.set(name, value);
    let response: Response;
    try {
      response = await this.transport(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(20_000)]),
        headers: {
          authorization: `Bearer ${this.key}`,
          'user-agent': 'retainer-resend-inbox/1',
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch (error) {
      if (this.signal.aborted) throw error;
      throw new ResendError('provider_unavailable', true);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const status = response.status;
      if (status === 429)
        throw new ResendError(
          'provider_rate_limited',
          true,
          status,
          retryAfterSeconds(response.headers),
        );
      if (status >= 500) throw new ResendError('provider_unavailable', true, status);
      if (status === 401 || status === 403)
        throw new ResendError('provider_unauthorized', false, status);
      if (status === 404) throw new ResendError('provider_not_found', false, status);
      if (status === 409) throw new ResendError('provider_conflict', false, status);
      throw new ResendError('provider_rejected', false, status);
    }
    let text: string | null;
    try {
      text = await readBounded(response, ANSWER_BYTES);
    } catch (error) {
      if (this.signal.aborted) throw error;
      throw new ResendError('provider_unavailable', true);
    }
    if (text === null) throw new ResendError('provider_response_too_large');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ResendError('provider_invalid_response');
    }
    const result = schema.safeParse(parsed);
    if (!result.success) throw new ResendError('provider_invalid_response');
    return result.data;
  }
  /**
   * The domain workspace addresses go on (spec §4.2, step 5): always one named `inbox.…`,
   * so setup never puts a workspace on a domain with the team's own mail.
   */
  async receivingDomain(): Promise<string> {
    const page = await this.request('GET', ['domains'], domainList, { query: { limit: '100' } });
    const domains = page.data.map((d) => ({ ...d, name: d.name.toLowerCase() }));
    const usable = domains.filter(
      (d) =>
        d.name.startsWith('inbox.') &&
        d.status === 'verified' &&
        d.capabilities?.receiving === 'enabled',
    );
    const domain = usable[0]?.name;
    if (page.has_more || usable.length !== 1 || !domain || !/^[a-z0-9.-]+$/.test(domain))
      throw new Refusal('domain_not_configured');
    return domain;
  }
  createInbox(body: { email_address: string; name: string; from_name?: string }) {
    return this.request('POST', ['inboxes'], createdId, { body });
  }
  inboxByAddress(address: string) {
    if (!/^[^\s/@]{1,64}@[a-z0-9.-]{1,253}$/.test(address))
      throw new ResendError('invalid_provider_path');
    return this.request('GET', ['inboxes', address], inboxView);
  }
  /** Operations on one inbox, built from the ID stored at install. */
  inbox(inboxId: string) {
    const id = (value: string) => {
      if (!uuid.test(value)) throw new ResendError('invalid_provider_path');
      return value;
    };
    const base = ['inboxes', id(inboxId)];
    const page = (after: string | null) => ({
      limit: '100',
      ...(after ? { after: id(after) } : {}),
    });
    return {
      view: () => this.request('GET', base, inboxView),
      threads: (after: string | null) =>
        this.request('GET', [...base, 'threads'], threadPage, {
          query: { folders: 'inbox,archive,sent', ...page(after) },
        }),
      threadEmails: (thread: string, after: string | null) =>
        this.request('GET', [...base, 'threads', id(thread), 'emails'], emailPage, {
          query: page(after),
        }),
      email: (thread: string, email: string) =>
        this.request('GET', [...base, 'threads', id(thread), 'emails', id(email)], resendEmail),
      createDraft: (body: { to: string[]; subject: string } & EmailBody, key: string) =>
        this.request('POST', [...base, 'drafts'], createdId, { body, idempotencyKey: key }),
      sendDraft: (draft: string, key: string) =>
        this.request('POST', [...base, 'drafts', id(draft), 'send'], createdId, {
          idempotencyKey: key,
        }),
      reply: (thread: string, email: string, body: EmailBody, key: string) =>
        this.request(
          'POST',
          [...base, 'threads', id(thread), 'emails', id(email), 'reply'],
          createdId,
          { body, idempotencyKey: key },
        ),
    };
  }
}

// --- Email shape -------------------------------------------------------------

const emailAddress = z
  .email()
  .max(RESEND_INBOX_LIMITS.address)
  .transform((s) => s.toLowerCase());
const oneLine = (value: string) => value.replace(/[\r\n\t]+/g, ' ').trim();
/** Cuts to `max` UTF-16 units without leaving half a surrogate pair. */
function cut(value: string, max: number) {
  if (value.length <= max) return value;
  const sliced = value.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
}

/** `Dana Levi <dana@example.com>` or a bare address; null when it is no valid address. */
export function parseAddress(raw: string): { email: string; name?: string } | null {
  const match = /^\s*(.*?)\s*<([^<>]*)>\s*$/.exec(raw);
  const parsed = emailAddress.safeParse((match ? match[2] : raw)?.trim());
  if (!parsed.success) return null;
  const name = match?.[1]
    ? oneLine(match[1].replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1'))
    : '';
  return { email: parsed.data, ...(name ? { name: cut(name, 200) } : {}) };
}

/**
 * From, To and Cc without the inbox's own address. Outbound recipients count as
 * contacted. Addresses the importer would refuse are left out (they still show in
 * the header), and the list stops at the importer's 200 (spec §3.2).
 */
export function emailParticipants(email: ResendEmail, inboxAddress: string) {
  const own = inboxAddress.toLowerCase();
  const people = new Map<string, { email: string; name?: string; contacted: boolean }>();
  const add = (raw: string, contacted: boolean) => {
    const person = parseAddress(raw);
    if (!person || person.email === own) return;
    const previous = people.get(person.email);
    if (!previous && people.size >= 200) return;
    const name = previous?.name ?? person.name;
    people.set(person.email, {
      email: person.email,
      ...(name ? { name } : {}),
      contacted: (previous?.contacted ?? false) || contacted,
    });
  };
  const outbound = email.direction === 'outbound';
  add(email.from, false);
  for (const raw of [...email.to, ...email.cc]) add(raw, outbound);
  return [...people.values()];
}

/** Inert text from an HTML body: no element survives, nothing remote is loaded. */
export function htmlText(html: string): string {
  return convert(cut(html, 4 * EVENT_CONTENT_MAX), {
    wordwrap: false,
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      ...['img', 'script', 'style', 'head', 'title', 'template'].map((selector) => ({
        selector,
        format: 'skip',
      })),
      ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((selector) => ({
        selector,
        options: { uppercase: false },
      })),
    ],
  })
    .replace(/\u00a0/g, ' ')
    .trim();
}

function size(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** The event's content: a short header, then the body (spec §3.2). */
export function emailContent(email: ResendEmail, reference: string): string {
  const join = (values: string[]) => oneLine(values.join(', '));
  const replyTo = email.reply_to.length
    ? email.reply_to
    : email.direction === 'inbound'
      ? [email.from]
      : email.to;
  const attachments = (email.attachments ?? []).map((a) => {
    const name = oneLine(a.filename ?? '') || 'unnamed';
    return typeof a.size === 'number' ? `${name} (${size(a.size)})` : name;
  });
  const header = [
    `Reply reference: ${reference}`,
    `From: ${oneLine(email.from)}`,
    `To: ${join(email.to)}`,
    ...(email.cc.length ? [`Cc: ${join(email.cc)}`] : []),
    `Reply goes to: ${join(replyTo)}`,
    `Date: ${new Date(email.received_at).toISOString()}`,
    `Direction: ${email.direction}`,
    ...(attachments.length ? [`Attachments: ${attachments.join(', ')}`] : []),
  ].join('\n');
  const body = email.text?.trim() ? email.text : email.html ? htmlText(email.html) : '';
  return cut(body ? `${header}\n\n${body}` : header, EVENT_CONTENT_MAX);
}

export function emailTitle(email: ResendEmail) {
  return cut(oneLine(email.subject ?? ''), 500) || '(no subject)';
}

// --- Installation state ------------------------------------------------------

const inboxBinding = z.object({
  id: resendId,
  address: z.string().min(3).max(320),
  /** The first inbox's ID, kept as the source account when a later inbox replaced it. */
  account: resendId.optional(),
});
type InboxBinding = z.infer<typeof inboxBinding>;
const INBOX_KEY = 'inbox';
const SCAN_KEY = 'scan';
const RECOVERY_KEY = 'recovery';
/** The pass over items whose import was cancelled or failed for good. */
const recoveryState = z.object({
  id: z.uuid(),
  cursor: z.uuid().nullable(),
  finishedAt: z.number().nullable(),
});
type RecoveryState = z.infer<typeof recoveryState>;
const newRecovery = (): RecoveryState => ({ id: randomUUID(), cursor: null, finishedAt: null });
const scanState = z.object({
  // 500 UUIDs and timestamps plus one 100-thread page fit the 64 KiB checkpoint.
  read: z.record(resendId, time).default({}),
  /** The frozen upper bound of the last completed scan, in ms. */
  watermark: z.number().nullable(),
  active: z
    .object({
      scanId: z.uuid(),
      upper: z.number(),
      /** Threads whose latest activity is below this end the scan; null scans everything. */
      floor: z.number().nullable(),
      listAfter: resendId.nullable(),
      listDone: z.boolean(),
      /** Threads from the current list page still to page through, oldest last. */
      queue: z
        .array(
          z.union([
            // Checkpoints saved before activity times were kept hold bare IDs.
            resendId.transform((id) => ({ id, received_at: null })),
            listedThread.extend({ received_at: time.nullable() }),
          ]),
        )
        .max(100),
      emailAfter: resendId.nullable(),
    })
    .nullable(),
});
type ScanState = z.infer<typeof scanState>;

async function storedInbox(sdk: RetainerClient, id: string): Promise<InboxBinding> {
  const stored = await sdk.extensionKv(id, INBOX_KEY);
  const inbox = inboxBinding.safeParse(stored?.value);
  if (!inbox.success) throw new Refusal('inbox_not_configured');
  return inbox.data;
}

const verifyInbox = (sdk: RetainerClient, id: string, inbox: InboxBinding) =>
  sdk.verifySource(id, { accountId: inbox.account ?? inbox.id, sharing: 'workspace' });

/** Whether Resend still has the inbox. Any answer but 404 fails the run, so none is replaced by mistake. */
async function inboxExists(resend: Resend, inbox: InboxBinding) {
  try {
    await resend.inbox(inbox.id).view();
    return true;
  } catch (error) {
    if (error instanceof ResendError && error.status === 404) return false;
    throw error;
  }
}

/**
 * Creates or resumes the inbox, stores it, then verifies the source account (spec §4.2).
 * An inbox deleted at Resend is replaced by a new one at the chosen address.
 */
async function setup(sdk: RetainerClient, id: string, resend: Resend) {
  const [{ settings }, stored] = await Promise.all([
    sdk.extension(id),
    sdk.extensionKv(id, INBOX_KEY),
  ]);
  const { address } = settings;
  if (typeof address !== 'string') throw new Refusal('invalid_settings');
  const old = stored && inboxBinding.parse(stored.value);
  if (old && (await inboxExists(resend, old))) {
    // The page and tools show the setting, so it must be the address that gets the mail.
    if (old.address !== address) throw new Refusal('address_permanent');
    await verifyInbox(sdk, id, old);
    // Disable, upgrade and uninstall cancel queued imports, and the scan has already
    // moved past their emails. The next polls queue them again.
    const recovery = await sdk.extensionKv(id, RECOVERY_KEY);
    await sdk.extensionCheckpoint(id, {
      children: [],
      kv: {
        key: RECOVERY_KEY,
        expectedRevision: recovery?.revision ?? null,
        value: newRecovery(),
      },
    });
    return;
  }
  const { workspace } = await sdk.me();
  if (address.split('@')[1] !== (await resend.receivingDomain()))
    throw new Refusal('domain_not_configured');
  const name = `retainer:${workspace.id}`;
  const fromName = cut(
    workspace.name
      .replace(/[\r\n]+/g, ' ')
      .replace(/[:<>]/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
    78,
  ).trim();
  let inboxId: string;
  try {
    inboxId = (
      await resend.createInbox({
        email_address: address,
        name,
        ...(fromName ? { from_name: fromName } : {}),
      })
    ).id;
  } catch (error) {
    if (!(error instanceof ResendError)) throw error;
    if (error.status === 403) throw new Refusal('inbox_limit');
    if (error.status === 422) throw new Refusal('domain_not_configured');
    if (error.status !== 409) throw error;
    // Adopt only an inbox this workspace created: a setup that died before storing it.
    const existing = await resend.inboxByAddress(address).catch((lookup) => {
      if (lookup instanceof ResendError && lookup.status === 404)
        throw new Refusal('address_taken');
      throw lookup;
    });
    if (existing.name !== name) throw new Refusal('address_taken');
    inboxId = existing.id;
  }
  const inbox: InboxBinding = {
    id: inboxId,
    address,
    ...(old ? { account: old.account ?? old.id } : {}),
  };
  try {
    await sdk.extensionCheckpoint(id, {
      children: [],
      kv: { key: INBOX_KEY, expectedRevision: stored?.revision ?? null, value: inbox },
    });
  } catch (error) {
    if (!(error instanceof RetainerApiError && error.code === 'revision_conflict')) throw error;
    const winner = await storedInbox(sdk, id);
    // Not address_taken: this installation has an inbox, so its address must stay.
    if (winner.id !== inboxId) throw new Refusal('address_permanent');
  }
  await verifyInbox(sdk, id, inbox);
}

// --- Polling -----------------------------------------------------------------

async function reserve(
  sdk: RetainerClient,
  id: string,
  sourceAccountId: string,
  externalIds: string[],
  scanId: string,
) {
  const children: { functionId: string; input: unknown; dedupeKey: string }[] = [];
  for (let offset = 0; offset < externalIds.length; offset += 30) {
    const { items } = await sdk.reserveSourceItems(id, {
      sourceAccountId,
      externalIds: externalIds.slice(offset, offset + 30),
    });
    for (const item of items) {
      // Deleted or retracted items stay gone; live ones already have their event.
      if ('code' in item || item.state === 'live') continue;
      children.push({
        functionId: RESEND_INBOX.import,
        input: { sourceItemId: item.sourceItemId },
        // The same key on a replayed page, a new one for the next scan.
        dedupeKey: `import:${scanId}:${item.sourceItemId}`,
      });
    }
  }
  return children;
}

/**
 * Queues reserved items that never became events, a few local pages per poll: imports
 * cancelled with an earlier generation, or failed for good (spec §4.3). Setup asks for
 * a pass; otherwise one starts a day after the last finished.
 */
async function recover(
  sdk: RetainerClient,
  id: string,
  stored: Awaited<ReturnType<RetainerClient['extensionKv']>>,
  now: () => number,
) {
  let revision = stored?.revision ?? null;
  let state = stored ? recoveryState.parse(stored.value) : newRecovery();
  if (state.finishedAt !== null) {
    if (now() - state.finishedAt < RECOVERY_INTERVAL_MS) return;
    state = newRecovery();
  }
  for (let pages = 0; state.finishedAt === null && pages < RECOVERY_PAGE_BUDGET; pages++) {
    const page = await sdk.sourceRecoveryItems(id, {
      limit: 100,
      ...(state.cursor ? { cursor: state.cursor } : {}),
    });
    const next: RecoveryState = {
      ...state,
      cursor: page.nextCursor,
      finishedAt: page.nextCursor ? null : now(),
    };
    const saved = await sdk.extensionCheckpoint(id, {
      children: page.items
        .filter((item) => item.state === 'reserved')
        .map((item) => ({
          functionId: RESEND_INBOX.import,
          input: { sourceItemId: item.sourceItemId },
          dedupeKey: `recover:${state.id}:${item.sourceItemId}`,
        })),
      kv: { key: RECOVERY_KEY, expectedRevision: revision, value: next },
    });
    revision = saved.revision ?? (revision ?? 0) + 1;
    state = next;
  }
}

/** One bounded step of the scan described in spec §4.3. */
async function poll(sdk: RetainerClient, id: string, resend: Resend, now: () => number) {
  const inbox = await storedInbox(sdk, id);
  const client = resend.inbox(inbox.id);
  const [{ sourceAccountId }, recovery, stored] = await Promise.all([
    sdk.sourceConnection(id),
    sdk.extensionKv(id, RECOVERY_KEY),
    sdk.extensionKv(id, SCAN_KEY),
  ]);
  await recover(sdk, id, recovery, now);
  let revision = stored?.revision ?? null;
  let state: ScanState = stored
    ? scanState.parse(stored.value)
    : { watermark: null, active: null, read: {} };
  const save = async (
    children: Awaited<ReturnType<typeof reserve>>,
    active: NonNullable<ScanState['active']>,
  ) => {
    // The step that leaves nothing to read also completes the scan.
    const next: ScanState =
      active.listDone && active.queue.length === 0
        ? {
            watermark: active.upper,
            active: null,
            read: Object.fromEntries(
              Object.entries(state.read).filter(
                ([, at]) => Date.parse(at) >= active.upper - POLL_OVERLAP_MS,
              ),
            ),
          }
        : { ...state, active };
    const saved = await sdk.extensionCheckpoint(id, {
      children,
      kv: { key: SCAN_KEY, expectedRevision: revision, value: next },
    });
    revision = saved.revision ?? (revision ?? 0) + 1;
    state = next;
  };
  let pages = 0;
  for (;;) {
    const active = state.active ?? {
      scanId: randomUUID(),
      upper: now(),
      floor: state.watermark === null ? null : state.watermark - POLL_OVERLAP_MS,
      listAfter: null,
      listDone: false,
      queue: [],
      emailAfter: null,
    };
    if (pages >= POLL_PAGE_BUDGET) {
      return;
    }
    pages++;
    const thread = active.queue[0];
    if (!thread) {
      let page: z.infer<typeof threadPage>;
      try {
        page = await client.threads(active.listAfter);
      } catch (error) {
        // A cursor thread that left the listed folders: rescan from the same floor.
        if (error instanceof ResendError && error.status === 404 && active.listAfter) {
          await save([], { ...active, listAfter: null });
          continue;
        }
        throw error;
      }
      const { floor } = active;
      const end =
        floor === null ? -1 : page.data.findIndex((t) => Date.parse(t.received_at) < floor);
      await save([], {
        ...active,
        queue: (end < 0 ? page.data : page.data.slice(0, end)).filter(
          (t) => state.read[t.id] !== t.received_at,
        ),
        listAfter: page.data.at(-1)?.id ?? active.listAfter,
        listDone: end >= 0 || !page.has_more || page.data.length === 0,
      });
      if (!state.active) return;
      continue;
    }
    const nextThread = { ...active, queue: active.queue.slice(1), emailAfter: null };
    let page: z.infer<typeof emailPage>;
    try {
      page = await client.threadEmails(thread.id, active.emailAfter);
    } catch (error) {
      if (error instanceof ResendError && error.status === 404) {
        // An invalid email cursor restarts the thread; a vanished thread is skipped.
        await save([], active.emailAfter ? { ...active, emailAfter: null } : nextThread);
        if (!state.active) return;
        continue;
      }
      throw error;
    }
    const children = await reserve(
      sdk,
      id,
      sourceAccountId,
      page.data.map((email) => `${thread.id}:${email.id}`),
      active.scanId,
    );
    const last = page.data.at(-1)?.id;
    // Commit only the activity observed before paging, with the final children.
    if (!page.has_more && thread.received_at !== null) {
      // Forgetting a read only causes another scan. Never let the cache block a checkpoint.
      if (Object.keys(state.read).length >= 500 && !(thread.id in state.read)) {
        const [oldest] = Object.entries(state.read).sort(
          ([, a], [, b]) => Date.parse(a) - Date.parse(b),
        );
        if (oldest) delete state.read[oldest[0]];
      }
      state.read[thread.id] = thread.received_at;
    }
    await save(children, page.has_more && last ? { ...active, emailAfter: last } : nextThread);
    if (!state.active) return;
  }
}

// --- Import ------------------------------------------------------------------

function splitReference(externalId: string) {
  const [thread, email, extra] = externalId.split(':');
  if (extra !== undefined || !thread || !email || !uuid.test(thread) || !uuid.test(email))
    throw new ResendError('invalid_source_item');
  return { thread, email };
}

async function importEmail(
  sdk: RetainerClient,
  id: string,
  resend: Resend,
  sourceItemId: string,
  bindings: Invocation['bindings'],
) {
  const inbox = await storedInbox(sdk, id);
  const item = await sdk.sourceItem(id, sourceItemId);
  const { thread, email: emailId } = splitReference(item.externalId);
  let email: ResendEmail;
  try {
    email = await resend.inbox(inbox.id).email(thread, emailId);
  } catch (error) {
    if (error instanceof ResendError && error.status === 404) {
      await sdk.markSourceUnavailable(id, sourceItemId, { status: 'unavailable' });
      throw new ResendError('email_unavailable');
    }
    throw error;
  }
  const plan = bindings ?? (await sdk.extensionBindings(id));
  const binding = plan.bindings.email;
  if (binding?.status !== 'ok') throw new ResendError('binding_unavailable');
  await sdk.syncSourceEvent(id, {
    sourceItemId,
    // An email never changes, so one revision per email.
    providerRevision: email.id,
    expectedRevisionId: item.revisionId,
    outbound: email.direction === 'outbound',
    event: {
      binding: 'email',
      occurredAt: new Date(email.received_at).toISOString(),
      title: emailTitle(email),
      content: emailContent(email, sourceItemId),
      participants: emailParticipants(email, inbox.address),
      fields: binding.fields.medium ? { medium: 'email' } : {},
    },
  });
}

// --- Tools -------------------------------------------------------------------

const sendInput = z.strictObject({
  to: z.email().max(RESEND_INBOX_LIMITS.address),
  subject: z
    .string()
    .min(1)
    .max(RESEND_INBOX_LIMITS.subject)
    .refine((s) => s.trim().length > 0 && !/[\r\n]/.test(s)),
  body: z.string().min(1).max(RESEND_INBOX_LIMITS.body),
  html: z
    .string()
    .max(RESEND_INBOX_LIMITS.html)
    .refine((s) => s.trim().length > 0)
    .optional(),
});
const replyInput = z.strictObject({
  replyReference: z.uuid(),
  body: z.string().min(1).max(RESEND_INBOX_LIMITS.body),
});

/** A UUIDv7's creation time in ms, or null for any other ID. */
export function uuidv7Time(id: string): number | null {
  if (!uuid.test(id) || id[14] !== '7') return null;
  return Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16);
}

/**
 * Every send key derives from the durable job ID (the run ID). A job older than
 * Resend's key window could repeat a delivered send, so it sends nothing (spec §4.6).
 */
function sendKey(runId: string, now: number) {
  const created = uuidv7Time(runId);
  if (created === null || now - created > SEND_KEY_WINDOW_MS) throw new Refusal('unknown_outcome');
  return (phase: string) => `retainer-resend-inbox:${runId}:${phase}`;
}

/** The plain text, with the designed copy, or one for right-to-left text so mail apps align it. */
type EmailBody = { text: string; html?: string };
function emailBody(text: string, designed?: string): EmailBody {
  const html = designed ?? rtlEmailHtml(text);
  return html ? { text, html } : { text };
}

/** Runs one keyed phase of a send. */
type SendPhase = <T>(
  request: () => Promise<T>,
  unfinished: 'send_failed' | 'unknown_outcome',
) => Promise<T>;

/**
 * The queue never runs a tool job twice, so a lost answer is replayed here, with
 * the same idempotency key. Resend then returns the first result instead of sending
 * again. A clear refusal is `send_failed`; `unfinished` names what is known when no
 * attempt got an answer.
 */
function sendPhase(
  signal: AbortSignal,
  deadline: number,
  now: () => number,
  replayDelaysMs: readonly number[],
): SendPhase {
  return async (request, unfinished) => {
    let ambiguous = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return await request();
      } catch (error) {
        if (!(error instanceof ResendError)) throw error;
        const { status } = error;
        const limited = status === 429;
        // 409 means the same key is still being processed.
        const refused = status !== undefined && status >= 400 && status < 500 && status !== 409;
        ambiguous ||= !refused;
        const base = replayDelaysMs[attempt];
        const wait = Math.max(base ?? 0, limited ? error.retryAfterSeconds * 1000 : 0);
        if (
          (refused && !limited) ||
          base === undefined ||
          now() + wait + SEND_REPLAY_ROOM_MS > deadline
        )
          throw new Refusal(ambiguous ? unfinished : 'send_failed');
        await delay(wait, undefined, { signal });
      }
    }
  };
}

async function sendEmail(
  resend: Resend,
  inbox: InboxBinding,
  input: z.infer<typeof sendInput>,
  key: (phase: string) => string,
  phase: SendPhase,
) {
  const client = resend.inbox(inbox.id);
  const draft = await phase(
    () =>
      client.createDraft(
        { to: [input.to], subject: input.subject, ...emailBody(input.body, input.html) },
        key('draft'),
      ),
    'send_failed', // A draft alone delivers nothing.
  );
  const sent = await phase(() => client.sendDraft(draft.id, key('send')), 'unknown_outcome');
  return { emailId: sent.id, from: inbox.address };
}

async function reply(
  sdk: RetainerClient,
  id: string,
  resend: Resend,
  inbox: InboxBinding,
  input: z.infer<typeof replyInput>,
  key: (phase: string) => string,
  phase: SendPhase,
) {
  // Retainer proves the reference belongs to this installation's inbox before any Resend call.
  let item: Awaited<ReturnType<RetainerClient['sourceItem']>>;
  try {
    item = await sdk.sourceItem(id, input.replyReference);
  } catch (error) {
    if (
      error instanceof RetainerApiError &&
      (error.status === 404 || error.code === 'source_connection_required')
    )
      throw new Refusal('not_in_inbox');
    throw error;
  }
  if (item.state !== 'live' || !item.eventId) throw new Refusal('not_in_inbox');
  const { thread, email } = splitReference(item.externalId);
  const client = resend.inbox(inbox.id);
  const sent = await phase(
    () => client.reply(thread, email, emailBody(input.body), key('reply')),
    'unknown_outcome',
  );
  return { emailId: sent.id, from: inbox.address };
}

// --- Entry -------------------------------------------------------------------

export async function executeResendInbox(
  invocation: Invocation,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
  now: () => number = Date.now,
  /** Test seam: the waits between replays of a send. Production uses the default. */
  options: { replayDelaysMs?: readonly number[] } = {},
): Promise<ExecutionResult> {
  if (!RESEND_INBOX_FUNCTION_IDS.includes(invocation.functionId))
    return { status: 'failed', code: 'function_not_bundled' };
  const sdk = new RetainerClient({
    baseUrl: invocation.apiOrigin,
    apiKey: invocation.runToken,
    fetch: apiFetch(transport, signal),
  });
  const id = invocation.installationId;
  try {
    if (invocation.functionId === RESEND_INBOX.info) {
      if (!z.strictObject({}).safeParse(invocation.input).success)
        return { status: 'failed', code: 'invalid_input' };
      const inbox = await storedInbox(sdk, id);
      return { status: 'succeeded', output: { address: inbox.address } };
    }
    const apiKey = process.env.RESEND_INBOX_API_KEY?.trim();
    if (!apiKey) return { status: 'failed', code: 'provider_not_configured' };
    const resend = new Resend(apiKey, signal, transport);
    const phase = sendPhase(
      signal,
      Date.parse(invocation.deadline),
      now,
      options.replayDelaysMs ?? SEND_REPLAY_DELAYS_MS,
    );
    switch (invocation.functionId) {
      case RESEND_INBOX.setup:
        await setup(sdk, id, resend);
        return { status: 'succeeded' };
      case RESEND_INBOX.poll:
        await poll(sdk, id, resend, now);
        return { status: 'succeeded' };
      case RESEND_INBOX.import: {
        const input = z.strictObject({ sourceItemId: z.uuid() }).safeParse(invocation.input);
        if (!input.success) return { status: 'failed', code: 'invalid_input' };
        await importEmail(sdk, id, resend, input.data.sourceItemId, invocation.bindings);
        return { status: 'succeeded' };
      }
      case RESEND_INBOX.send: {
        const input = sendInput.safeParse(invocation.input);
        if (!input.success) return { status: 'failed', code: 'invalid_input' };
        const key = sendKey(invocation.runId, now());
        const inbox = await storedInbox(sdk, id);
        return {
          status: 'succeeded',
          output: await sendEmail(resend, inbox, input.data, key, phase),
        };
      }
      case RESEND_INBOX.reply: {
        const input = replyInput.safeParse(invocation.input);
        if (!input.success) return { status: 'failed', code: 'invalid_input' };
        const key = sendKey(invocation.runId, now());
        const inbox = await storedInbox(sdk, id);
        return {
          status: 'succeeded',
          output: await reply(sdk, id, resend, inbox, input.data, key, phase),
        };
      }
      default:
        return { status: 'failed', code: 'function_not_bundled' };
    }
  } catch (error) {
    if (error instanceof Refusal) return { status: 'failed', code: error.code };
    if (error instanceof ResendError)
      return error.retry
        ? { status: 'retry', code: error.code, retryAfterSeconds: error.retryAfterSeconds }
        : { status: 'failed', code: error.code };
    if (error instanceof RetainerApiError) {
      // An import whose item was deleted or retracted meanwhile has nothing left to do.
      if (['source_deleted', 'source_retracted'].includes(error.code))
        return { status: 'succeeded' };
      const retryable = transient(error);
      if (isRetryLater(retryable)) throw retryable;
      return { status: 'failed', code: 'source_api_rejected' };
    }
    const retryable = transient(error);
    if (isRetryLater(retryable)) throw retryable;
    if (signal.aborted) throw error;
    return { status: 'failed', code: 'provider_invalid_response' };
  }
}
