import { createHash, randomUUID } from 'node:crypto';
import {
  disconnectInputSchema,
  type ExecutionResult,
  type Invocation,
  isRetryLater,
  type ManagedSourceTask,
  retryLaterResult,
} from '@retainer/extension';
import { RetainerApiError, RetainerClient } from '@retainer/sdk';
import { type SourceScan, sourceScanSchema } from '@retainer/shared';
import { z } from 'zod';
import { runModel } from './model-call.js';
import { apiFetch, transient } from './outcome.js';
import {
  type AccessDeps,
  connectOAuth,
  readSecret,
  releaseAll,
  TamlootAccess,
} from './tamloot-access.js';
import { configureTamloot } from './tamloot-configure.js';
import {
  TAMLOOT,
  TAMLOOT_FUNCTION_IDS,
  TAMLOOT_SECRETS,
  tamlootChanges,
  tamlootHead,
  tamlootMe,
  tamlootSession,
  tamlootSessions,
  tamlootTasks,
} from './tamloot-contract.js';
import { refreshFailure, TokenRefused } from './tamloot-oauth.js';
import { type TamlootCredential, TamlootError, TamlootProvider } from './tamloot-provider.js';

const DAY = 86400000,
  FEED = 'tamloot-feed',
  PAGE = 'tamloot-scan';
const settingsSchema = z.object({
  shareMeetings: z.literal(true),
  backfillDays: z.number().int().min(0).max(3650),
  createPeople: z.enum(['never', 'everyone']),
  onlyKnownPeople: z.boolean().default(false),
});
const feedSchema = z.object({
  cursor: z.string().min(1).max(8000),
  /**
   * The start of the history the member chose. The feed also reports edits to
   * older meetings, which aren't imported unless they already were. Absent on
   * connections made before it was kept: those import any edited meeting.
   */
  since: z.iso.datetime().optional(),
});
const progressSchema = z.strictObject({
  scanId: z.uuid(),
  epoch: z.uuid(),
  page: z.number().int().nonnegative(),
  pass: z.number().int().min(0).max(2),
  offset: z.number().int().nonnegative(),
  localCursor: z.uuid().nullable(),
  done: z.boolean(),
});
type Child = { functionId: string; input: unknown; dedupeKey: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const scanChild = (scan: SourceScan, key: string): Child => ({
  functionId: TAMLOOT.scan,
  input: scan,
  dedupeKey: key,
});
const importChild = (item: string, key: string): Child => ({
  functionId: TAMLOOT.sync,
  input: { sourceItemId: item },
  dedupeKey: `sync:${key}:${item}`,
});
/** Covers the chosen history, and everything since the last scan when the feed lost its place. */
function recoveryScan(days: number, lastSuccessfulScanAt: string | null): SourceScan {
  const scan = backfill(days);
  return lastSuccessfulScanAt && Date.parse(lastSuccessfulScanAt) < Date.parse(scan.from)
    ? { ...scan, from: new Date(lastSuccessfulScanAt).toISOString() }
    : scan;
}
function backfill(days: number): SourceScan {
  const now = Date.now();
  return {
    scanId: randomUUID(),
    mode: 'created',
    from: new Date(now - days * DAY).toISOString(),
    through: new Date(now).toISOString(),
  };
}
async function reserve(sdk: RetainerClient, id: string, externalIds: string[], key: string) {
  if (!externalIds.length) return [];
  const source = await sdk.sourceConnection(id);
  const result = await sdk.reserveSourceItems(id, {
    sourceAccountId: source.sourceAccountId,
    externalIds: [...new Set(externalIds)],
  });
  return result.items.flatMap((item) =>
    'code' in item ? [] : [importChild(item.sourceItemId, key)],
  );
}
async function start(
  sdk: RetainerClient,
  id: string,
  days: number,
  kick: string,
  created: boolean,
) {
  const status = await sdk.sourceSyncStatus(id);
  const active = status.activeScan;
  const scan: SourceScan = active
    ? { scanId: active.scanId, mode: active.mode, from: active.from, through: active.through }
    : created
      ? backfill(days)
      : {
          scanId: randomUUID(),
          mode: 'updated',
          from: status.lastSuccessfulScanAt ?? new Date(Date.now() - days * DAY).toISOString(),
          through: new Date().toISOString(),
        };
  await sdk.beginSourceScan(id, scan);
  await sdk.extensionCheckpoint(id, { children: [scanChild(scan, `kick:${scan.scanId}:${kick}`)] });
}
/** Imports again the meetings with someone added to the workspace since. */
async function importAwaited(sdk: RetainerClient, id: string) {
  const { items } = await sdk.awaitedSourceItems(id);
  if (!items.length) return;
  // One that keeps failing is tried again hourly, or at once when someone else in it is added.
  const hour = Math.floor(Date.now() / 3600000);
  await sdk.extensionCheckpoint(id, {
    children: items.map(({ sourceItemId, people }) =>
      importChild(sourceItemId, `awaited:${hour}:${digest(people.join())}`),
    ),
  });
}
async function scanPage(
  sdk: RetainerClient,
  id: string,
  provider: TamlootProvider,
  scan: SourceScan,
  days: number,
) {
  const status = await sdk.sourceSyncStatus(id);
  if (status.activeScan && status.activeScan.scanId !== scan.scanId) return;
  if (
    !status.activeScan &&
    status.lastSuccessfulScanAt &&
    Date.parse(status.lastSuccessfulScanAt) >= Date.parse(scan.through)
  )
    return;
  await sdk.beginSourceScan(id, scan);
  if (scan.mode === 'updated') {
    const saved = await sdk.extensionKv(id, FEED),
      parsed = feedSchema.safeParse(saved?.value);
    if (!parsed.success) {
      const head = await provider.request('/v1/changes/head', tamlootHead),
        recovery = recoveryScan(days, status.lastSuccessfulScanAt);
      await sdk.extensionCheckpoint(id, {
        scanComplete: { scanId: scan.scanId, through: scan.through },
        kv: {
          key: FEED,
          expectedRevision: saved?.revision ?? null,
          value: { cursor: head.data.cursor },
        },
        children: [scanChild(recovery, `recovery:${recovery.scanId}`)],
      });
      return;
    }
    let page: z.infer<typeof tamlootChanges>;
    try {
      page = await provider.request('/v1/changes', tamlootChanges, {
        cursor: parsed.data.cursor,
        limit: '25',
      });
    } catch (error) {
      if (!(error instanceof TamlootError) || error.code !== 'provider_cursor_expired') throw error;
      const head = await provider.request('/v1/changes/head', tamlootHead),
        recovery = recoveryScan(days, status.lastSuccessfulScanAt);
      await sdk.extensionCheckpoint(id, {
        scanComplete: { scanId: scan.scanId, through: scan.through },
        kv: {
          key: FEED,
          expectedRevision: saved!.revision,
          value: { ...parsed.data, cursor: head.data.cursor },
        },
        children: [scanChild(recovery, `recovery:${recovery.scanId}`)],
      });
      return;
    }
    if (page.has_more && page.next_cursor === parsed.data.cursor)
      throw new TamlootError('provider_pagination_stalled');
    const sessions = [
      ...new Set(
        page.data.flatMap((c) =>
          c.entity === 'session' ? [c.entity_id] : c.session_id ? [c.session_id] : [],
        ),
      ),
    ];
    if (sessions.length > 30) throw new TamlootError('provider_invalid_response');
    const key = digest(parsed.data.cursor),
      children = await reserve(sdk, id, sessions, key);
    if (page.has_more)
      children.push(scanChild(scan, `feed:${scan.scanId}:${digest(page.next_cursor)}`));
    await sdk.extensionCheckpoint(id, {
      children,
      kv: {
        key: FEED,
        expectedRevision: saved!.revision,
        value: { ...parsed.data, cursor: page.next_cursor },
      },
      ...(!page.has_more ? { scanComplete: { scanId: scan.scanId, through: scan.through } } : {}),
    });
    return;
  }
  const saved = await sdk.extensionKv(id, PAGE),
    parsed = progressSchema.safeParse(saved?.value);
  const progress =
    parsed.success && parsed.data.scanId === scan.scanId
      ? parsed.data
      : {
          scanId: scan.scanId,
          epoch: randomUUID(),
          page: 0,
          // No history was asked for: only meetings imported before are checked again.
          pass: scan.from === scan.through ? 2 : 0,
          offset: 0,
          localCursor: null,
          done: false,
        };
  if (progress.done) return;
  const next = { ...progress, page: progress.page + 1 },
    children: Child[] = [];
  if (progress.pass < 2) {
    const page = await provider.request('/v1/sessions', tamlootSessions, {
      from: scan.from,
      to: scan.through,
      limit: '25',
      offset: String(progress.offset),
    });
    children.push(
      ...(await reserve(
        sdk,
        id,
        page.data.filter((s) => s.recording_status === 'completed').map((s) => s.id),
        `${scan.scanId}:${progress.epoch}:${progress.page}`,
      )),
    );
    if (page.pagination.has_more) {
      if (page.pagination.next_offset === null || page.pagination.next_offset <= progress.offset)
        throw new TamlootError('provider_pagination_stalled');
      next.offset = page.pagination.next_offset;
    } else {
      next.pass++;
      next.offset = 0;
    }
  } else {
    const page = await sdk.sourceRecoveryItems(id, {
      limit: 25,
      ...(progress.localCursor ? { cursor: progress.localCursor } : {}),
    });
    children.push(
      ...page.items.map((item) =>
        importChild(item.sourceItemId, `${scan.scanId}:${progress.epoch}:local`),
      ),
    );
    next.localCursor = page.nextCursor;
    next.done = !page.nextCursor;
  }
  if (!next.done)
    children.push(scanChild(scan, `page:${scan.scanId}:${progress.epoch}:${next.page}`));
  await sdk.extensionCheckpoint(id, {
    children,
    kv: { key: PAGE, expectedRevision: saved?.revision ?? null, value: next },
    ...(next.done ? { scanComplete: { scanId: scan.scanId, through: scan.through } } : {}),
  });
}
export function tamlootParticipants(session: z.infer<typeof tamlootSession>['data']) {
  return session.participants.flatMap(({ name, emails, phones }) => {
    const [email, ...otherEmails] = emails;
    if (!email && !phones.length) return [];
    return [
      {
        ...(email ? { email } : {}),
        ...(otherEmails.length ? { otherEmails } : {}),
        ...(phones.length ? { phones } : {}),
        ...(name ? { name } : {}),
        contacted: false,
      },
    ];
  });
}
export function tamlootSummary(notes: z.infer<typeof tamlootSession>['data']['notes']) {
  return notes
    .map((note) =>
      [note.title ? `## ${note.title}` : '', note.content ?? ''].filter(Boolean).join('\n\n'),
    )
    .filter(Boolean)
    .join('\n\n');
}
async function tasks(
  sdk: RetainerClient,
  id: string,
  item: string,
  revision: string | null,
  taskRevision: number,
  values: ManagedSourceTask[],
  complete: boolean,
) {
  const result = await sdk.syncSourceTasks(id, item, {
    expectedRevisionId: revision,
    expectedTaskRevision: taskRevision,
    tasks: values,
    complete,
  });
  if (result.hasMore)
    await sdk.extensionCheckpoint(id, {
      children: [importChild(item, `tasks:${result.checkpoint}`)],
    });
  if (result.bindingStatus === 'degraded') throw new TamlootError('source_task_schema_degraded');
  if (result.warnings.includes('source_tasks_incomplete'))
    throw new TamlootError('source_tasks_incomplete');
}
async function importSession(
  sdk: RetainerClient,
  id: string,
  provider: TamlootProvider,
  itemId: string,
  onlyKnownPeople: boolean,
  approvedBindings?: Invocation['bindings'],
) {
  const bindings = approvedBindings ?? (await sdk.extensionBindings(id));
  const syncTasks = bindings.bindings.task?.status === 'ok';
  const item = await sdk.sourceItem(id, itemId);
  if (['deleted', 'retracted'].includes(item.state)) {
    if (syncTasks) await tasks(sdk, id, itemId, item.revisionId, item.taskWriteRevision, [], true);
    return;
  }
  let session: z.infer<typeof tamlootSession>['data'], snapshot: z.infer<typeof tamlootTasks>;
  try {
    session = (
      await provider.request(`/v1/sessions/${z.uuid().parse(item.externalId)}`, tamlootSession)
    ).data;
    if (session.id !== item.externalId) throw new TamlootError('provider_identity_mismatch');
    if (session.recording_status !== 'completed') return;
    if (!item.revisionId) {
      const { since } = feedSchema.safeParse((await sdk.extensionKv(id, FEED))?.value).data ?? {};
      if (since && Date.parse(session.session_date) < Date.parse(since)) return;
    }
    snapshot = syncTasks
      ? await provider.request('/v1/tasks', tamlootTasks, { session_id: session.id })
      : { data: [] };
  } catch (error) {
    if (!(error instanceof TamlootError) || error.code !== 'provider_session_deleted') throw error;
    await sdk.markSourceUnavailable(id, itemId, {
      status: 'deleted',
      evidence: 'definitive_lookup',
    });
    if (syncTasks) await tasks(sdk, id, itemId, item.revisionId, item.taskWriteRevision, [], true);
    return;
  }
  const participants = tamlootParticipants(session);
  await sdk.prepareSourceItem(
    id,
    itemId,
    participants.flatMap((p) => p.email ?? []),
  );
  const result = await sdk.syncSourceEvent(id, {
    sourceItemId: itemId,
    providerRevision: session.revision,
    expectedRevisionId: item.revisionId,
    event: {
      binding: 'meeting',
      occurredAt: session.session_date,
      title: session.title ?? 'Tamloot meeting',
      summary: tamlootSummary(session.notes),
      participants,
      ...(onlyKnownPeople ? { onlyKnownPeople } : {}),
      awaitPeople: true,
    },
  });
  if ('skipped' in result || result.stale || !syncTasks) return;
  await tasks(
    sdk,
    id,
    itemId,
    result.revisionId,
    item.taskWriteRevision,
    snapshot.data.map((task) => ({
      externalId: task.id,
      title: task.content,
      status: task.status,
      contactEmails: task.contact_emails,
      ...(task.contact_phones.length ? { contactPhones: task.contact_phones } : {}),
    })),
    snapshot.data.length < 500,
  );
}
/** Test seams: a clock, request pacing and timeouts. Production uses the defaults. */
export type TamlootRunOptions = { now?: () => number; pacingMs?: number; timeoutMs?: number };
export async function executeTamloot(
  invocation: Invocation,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
  options: TamlootRunOptions = {},
): Promise<ExecutionResult> {
  const sdk = new RetainerClient({
      baseUrl: invocation.apiOrigin,
      apiKey: invocation.runToken,
      fetch: apiFetch(transport, signal),
    }),
    id = invocation.installationId;
  const deps: AccessDeps = {
    sdk,
    installationId: id,
    signal,
    transport,
    now: options.now ?? Date.now,
    ...(options.pacingMs !== undefined ? { pacingMs: options.pacingMs } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  if (invocation.functionId === TAMLOOT.disconnect) {
    const input = disconnectInputSchema.safeParse(invocation.input);
    if (!input.success) return { status: 'failed', code: 'invalid_input' };
    return outcome(() => releaseAll(deps, input.data, () => sdk.extensionOAuthClient(id)));
  }
  // Configure reads only the workspace: it runs before anyone connects Tamloot.
  if (invocation.functionId === TAMLOOT.configure)
    return outcome(() =>
      configureTamloot(sdk, id, runModel(invocation, transport), invocation.bindings, signal),
    );
  let access: TamlootAccess | undefined;
  // `connect` reports every lost exchange; imports report only what they tried (spec 4.7).
  const includeLost = invocation.functionId === TAMLOOT.connect;
  return outcome(
    async () => {
      const installation = await sdk.extension(id),
        settings = settingsSchema.safeParse(installation.settings);
      if (!settings.success) return { status: 'failed', code: 'invalid_settings' };
      // The method is fixed per connection: its stored secrets say which (connect spec 5.2).
      const oauth = !!(
        installation.secrets?.[TAMLOOT_SECRETS.tokens] ||
        installation.secrets?.[TAMLOOT_SECRETS.code]
      );
      let provider: TamlootProvider;
      if (oauth) {
        access = new TamlootAccess(deps, await sdk.extensionOAuthClient(id));
        await access.load();
        provider = access.provider;
      } else {
        const key = await sdk.extensionSecret(id, TAMLOOT_SECRETS.key);
        provider = new TamlootProvider(key.value, signal, transport, {
          ...(options.pacingMs !== undefined ? { pacingMs: options.pacingMs } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
      }
      const verify = async (credential?: TamlootCredential) => {
        const me = await provider.request('/v1/me', tamlootMe, {}, credential);
        await sdk.verifySource(id, { accountId: me.data.user_id, sharing: 'workspace' });
      };
      const importStep = async () => {
        const cursor = await sdk.extensionKv(id, FEED);
        if (!cursor) {
          const head = await provider.request('/v1/changes/head', tamlootHead),
            scan = backfill(settings.data.backfillDays);
          // Persist recovery work first, then publish the active scan before connection activation.
          // Retried setup can reuse that scan, and a poll cannot overtake its backfill.
          await sdk.extensionCheckpoint(id, {
            children: [scanChild(scan, `connect:${scan.scanId}`)],
            kv: {
              key: FEED,
              expectedRevision: null,
              value: { cursor: head.data.cursor, since: scan.from },
            },
          });
          await sdk.beginSourceScan(id, scan);
        } else {
          // Reconnecting can reach further back, never less: meetings held while disconnected count.
          const feed = feedSchema.safeParse(cursor.value),
            from = backfill(settings.data.backfillDays).from;
          if (feed.success && feed.data.since && Date.parse(from) < Date.parse(feed.data.since))
            await sdk.extensionCheckpoint(id, {
              children: [],
              kv: {
                key: FEED,
                expectedRevision: cursor.revision,
                value: { ...feed.data, since: from },
              },
            });
          await start(sdk, id, settings.data.backfillDays, invocation.runId, true);
        }
      };
      if (invocation.functionId === TAMLOOT.connect) {
        if (access) {
          const [code, verifier] = await Promise.all([
            readSecret(sdk, id, TAMLOOT_SECRETS.code),
            readSecret(sdk, id, TAMLOOT_SECRETS.verifier),
          ]);
          await connectOAuth(
            access,
            { code: code?.value ?? null, verifier: verifier?.value ?? null },
            verify,
            importStep,
          );
        } else {
          await verify();
          await importStep();
        }
        return { status: 'succeeded' };
      }
      if (!TAMLOOT_FUNCTION_IDS.includes(invocation.functionId))
        return { status: 'failed', code: 'function_not_bundled' };
      if (access) {
        // Every run of the connection drains `release` before it imports (connect spec 5.6).
        if (!access.store?.current) throw new TamlootError('provider_unauthorized');
        await access.drain();
      }
      if (invocation.functionId === TAMLOOT.poll) {
        await start(sdk, id, settings.data.backfillDays, invocation.runId, false);
        await importAwaited(sdk, id);
      } else if (invocation.functionId === TAMLOOT.scan)
        await scanPage(
          sdk,
          id,
          provider,
          sourceScanSchema.parse(invocation.input),
          settings.data.backfillDays,
        );
      else if (invocation.functionId === TAMLOOT.sync)
        await importSession(
          sdk,
          id,
          provider,
          z.strictObject({ sourceItemId: z.uuid() }).parse(invocation.input).sourceItemId,
          settings.data.onlyKnownPeople,
          invocation.bindings,
        );
      return { status: 'succeeded' };
    },
    (result) => (access ? access.decorate(result, includeLost) : result),
  );
}
/** Maps what a run threw to its result; `finish` adds the run's release incidents. */
async function outcome(
  run: () => Promise<ExecutionResult>,
  finish: (result: ExecutionResult) => ExecutionResult = (result) => result,
): Promise<ExecutionResult> {
  try {
    return finish(await run());
  } catch (error) {
    if (error instanceof TokenRefused)
      return finish({ status: 'failed', code: refreshFailure(error.answer) });
    if (error instanceof TamlootError)
      return finish({
        status: error.retry ? 'retry' : 'failed',
        code: error.code,
        ...(error.retry ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      });
    if (error instanceof RetainerApiError && error.code === 'source_deleted')
      return finish({ status: 'succeeded' });
    if (
      error instanceof RetainerApiError &&
      ['source_task_delete_conflict', 'source_task_conflict', 'oauth_unavailable'].includes(
        error.code,
      )
    )
      return finish({ status: 'failed', code: error.code });
    const retryable = transient(error);
    if (isRetryLater(retryable)) return finish(retryLaterResult(retryable));
    return finish({
      status: 'failed',
      code: error instanceof RetainerApiError ? 'source_api_rejected' : 'provider_invalid_response',
    });
  }
}
