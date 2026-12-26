import {
  GOOGLE_CALENDAR_REGISTRATION_ID,
  LINKEDIN_SNAPSHOT_LIMITS,
  LINKEDIN_SYNC_MODE,
  nameSpeakersSchema,
  readCapped,
  recordingPartSchema,
  recordingSettingsSchema,
  sealRecordingSchema,
  startRecordingSchema,
  updateRecordingSchema,
} from '@retainer/shared';
import type { Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import type { Sql } from '../../db/client.js';
import { recheckRecorder } from '../../db/recorder.js';
import { inWorkspace } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import type { FileStorage } from '../../file-storage/contract.js';
import { idParam, limitParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import {
  DELIVERY_MAX_BYTES,
  readDelivery,
  receiveDelivery,
  verifySpeechSignature,
} from '../../recordings/delivery.js';
import { recordingNotesPlan } from '../../recordings/notes-settings.js';
import { recallDelivery, verifyRecallSignature } from '../../recordings/recall.js';
import { isAdmin, type RecordingOptions, Recordings } from '../../recordings/service.js';
import { withRead } from '../../records/service.js';
import {
  importLinkedInSnapshot,
  linkedInContactInput,
  linkedInSnapshotInput,
  lookupLinkedInContact,
} from '../../sources/linkedin.js';

/** The recording API (docs/specs/recording.md §9), under /v1. */
export function recordingRoutes(
  app: Hono<AppEnv>,
  sql: Sql,
  storage: FileStorage | undefined,
  options: RecordingOptions,
) {
  const recordings = new Recordings(sql, storage, options);
  const query = <T extends z.ZodType>(schema: T, value: unknown): z.infer<T> => {
    const parsed = schema.safeParse(value);
    if (!parsed.success)
      throw new AppError(
        400,
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'invalid query',
      );
    return parsed.data;
  };

  app.get('/recorder/me', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    const identity = caller.recorder;
    if (!identity) throw new AppError(403, 'forbidden', 'a recorder login is required');
    return c.json(
      await inWorkspace(sql, caller.workspaceId, async (tx) => {
        const access = await recheckRecorder(tx, caller);
        if (!access) throw new AppError(401, 'unauthorized', 'this recorder login has ended');
        const [workspace] = await tx<{ slug: string; installation: string | null }[]>`
        select slug, (select id from extension_installations
          where workspace_id=w.id and registration_id=${GOOGLE_CALENDAR_REGISTRATION_ID}
            and state<>'uninstalled' order by created_at desc limit 1) as installation
        from workspaces w where id=${caller.workspaceId}`;
        if (!workspace) throw new AppError(401, 'unauthorized', 'the workspace is unavailable');
        return {
          workspace: { id: caller.workspaceId, name: access.workspace_name, slug: workspace.slug },
          person: { id: identity.userId, name: access.user_name },
          canRecord: access.scopes.includes('write'),
          linkedinSyncMode: LINKEDIN_SYNC_MODE,
          canSyncLinkedIn: identity.linkedIn === true && access.scopes.includes('write'),
          ...(workspace.installation && { googleCalendarInstallationId: workspace.installation }),
        };
      }),
    );
  });
  app.delete('/recorder/session', async (c) => {
    const caller = c.get('caller');
    if (!caller.recorder) throw new AppError(403, 'forbidden', 'a recorder login is required');
    await sql`select retainer_revoke_recorder(${caller.recorder.userId}::uuid,
      ${caller.workspaceId}::uuid, ${caller.recorder.loginId}::uuid)`;
    return c.body(null, 204);
  });
  app.get('/recorder/people', requireScope('read'), async (c) => {
    if (!c.get('caller').recorder)
      throw new AppError(403, 'forbidden', 'a recorder login is required');
    const { q } = query(z.strictObject({ q: z.string().trim().min(1).max(200) }), c.req.query());
    return c.json({ people: await recordings.people(c.get('caller'), q) });
  });
  app.post('/recorder/linkedin/contact', requireScope('write'), async (c) => {
    const input = await readBody(c, linkedInContactInput, 4096);
    return c.json(await lookupLinkedInContact(sql, c.get('caller'), input));
  });
  app.post('/recorder/linkedin/snapshots', requireScope('write'), async (c) => {
    const input = await readBody(c, linkedInSnapshotInput, LINKEDIN_SNAPSHOT_LIMITS.requestBytes);
    return c.json(await importLinkedInSnapshot(sql, c.get('caller'), input));
  });
  app.get('/recordings/config', requireScope('read'), async (c) =>
    c.json(await recordings.config(c.get('caller'))),
  );
  app.get('/recordings/settings', requireScope('read'), async (c) =>
    c.json(await recordings.settings(c.get('caller'))),
  );
  app.put('/recordings/settings', requireScope('admin'), async (c) => {
    const caller = c.get('caller');
    return c.json(
      await recordings.updateSettings(caller, await readBody(c, recordingSettingsSchema)),
    );
  });
  app.post('/recordings/settings/notes-plan', requireScope('admin'), async (c) => {
    const caller = c.get('caller');
    if (!isAdmin(caller))
      throw new AppError(403, 'forbidden', 'only a workspace admin maps AI notes');
    return c.json(
      await withRead(
        sql,
        caller,
        (tx, schema) => recordingNotesPlan(tx, schema, caller.workspaceId),
        { schema: true },
      ),
    );
  });
  app.get('/recordings/active', requireScope('read'), async (c) => {
    const meeting = query(
      z.strictObject({
        calendarEntry: z.uuid().optional(),
        meetingUrl: z.url().max(2000).optional(),
      }),
      c.req.query(),
    );
    return c.json({
      recordings: await recordings.active(c.get('caller'), {
        ...(meeting.calendarEntry ? { calendarEntry: meeting.calendarEntry } : {}),
        ...(meeting.meetingUrl ? { url: meeting.meetingUrl } : {}),
      }),
    });
  });
  app.post('/recordings', requireScope('write'), async (c) => {
    const result = await recordings.start(c.get('caller'), await readBody(c, startRecordingSchema));
    return c.json(result, result.created ? 201 : 200);
  });
  app.get('/recordings', requireScope('read'), async (c) => {
    const { all, before, outstanding } = query(
      z.object({
        all: z.enum(['true', 'false']).optional(),
        before: z.uuid().optional(),
        outstanding: z.enum(['true', 'false']).optional(),
      }),
      c.req.query(),
    );
    return c.json(
      await recordings.list(c.get('caller'), {
        all: all === 'true',
        outstanding: outstanding === 'true',
        limit: limitParam(c, 50, 200),
        ...(before ? { before } : {}),
      }),
    );
  });
  app.get('/recordings/:id', requireScope('read'), async (c) =>
    c.json(await recordings.get(c.get('caller'), idParam(c))),
  );
  app.patch('/recordings/:id', requireScope('write'), async (c) =>
    c.json(
      await recordings.updateDetails(
        c.get('caller'),
        idParam(c),
        await readBody(c, updateRecordingSchema),
      ),
    ),
  );
  app.post('/recordings/:id/parts', requireScope('write'), async (c) =>
    c.json(
      await recordings.part(c.get('caller'), idParam(c), await readBody(c, recordingPartSchema)),
    ),
  );
  app.post('/recordings/:id/seal', requireScope('write'), async (c) =>
    c.json(
      await recordings.seal(c.get('caller'), idParam(c), await readBody(c, sealRecordingSchema)),
    ),
  );
  app.post('/recordings/:id/finish', requireScope('write'), async (c) =>
    c.json(await recordings.finish(c.get('caller'), idParam(c))),
  );
  app.delete('/recordings/:id', requireScope('write'), async (c) =>
    c.json(await recordings.discard(c.get('caller'), idParam(c))),
  );
  app.post('/recordings/:id/retry', requireScope('write'), async (c) =>
    c.json(await recordings.retry(c.get('caller'), idParam(c))),
  );
  app.post('/recordings/:id/log', requireScope('write'), async (c) =>
    c.json(await recordings.addWithoutText(c.get('caller'), idParam(c))),
  );
  app.get('/recordings/:id/notes', requireScope('read'), async (c) =>
    c.json(await recordings.notes(c.get('caller'), idParam(c))),
  );
  app.get('/recordings/:id/transcript', requireScope('read'), async (c) => {
    const { after } = query(
      z.object({ after: z.coerce.number().int().min(0).optional() }),
      c.req.query(),
    );
    return c.json(await recordings.transcript(c.get('caller'), idParam(c), after ?? null));
  });
  app.post('/recordings/:id/playback', requireScope('read'), async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await recordings.playback(c.get('caller'), idParam(c)));
  });
  app.post('/recordings/:id/transcribe', requireScope('write'), async (c) =>
    c.json(await recordings.transcribe(c.get('caller'), idParam(c))),
  );
  app.put('/recordings/:id/speakers', requireScope('write'), async (c) =>
    c.json(
      await recordings.nameSpeakers(
        c.get('caller'),
        idParam(c),
        await readBody(c, nameSpeakersSchema),
      ),
    ),
  );
  app.delete('/recordings/:id/audio', requireScope('write'), async (c) =>
    c.json(await recordings.eraseAudio(c.get('caller'), idParam(c))),
  );
}

/**
 * The speech provider's deliveries (recording spec §6.2), outside `/v1`'s
 * authentication: the signature is the credential. Without a secret the
 * route answers 503, so a provider retrying sees it is not set up.
 */
export function speechDeliveryRoute(app: Hono<AppEnv>, sql: Sql, secret: string | undefined) {
  app.post('/hooks/speech', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!secret)
      throw new AppError(503, 'speech_unavailable', 'speech deliveries are not configured');
    const length = Number(c.req.header('content-length') ?? 0);
    if (length > DELIVERY_MAX_BYTES)
      throw new AppError(413, 'payload_too_large', 'the delivery is too large');
    // Counted in bytes as they arrive, with or without a Content-Length.
    const bytes = await readCapped(c.req.raw.body, DELIVERY_MAX_BYTES);
    if (!bytes) throw new AppError(413, 'payload_too_large', 'the delivery is too large');
    const raw = Buffer.from(bytes);
    if (!verifySpeechSignature(c.req.header('elevenlabs-signature') ?? null, raw, secret))
      throw new AppError(401, 'unauthorized', 'the delivery signature is invalid or too old');
    const delivery = readDelivery(raw.toString('utf8'));
    // Not one of ours (a shared account's other webhooks): accepted and ignored.
    if (!delivery) return c.json({ accepted: true });
    await receiveDelivery(sql, delivery);
    return c.json({ accepted: true });
  });
}

export function recallDeliveryRoute(app: Hono<AppEnv>, sql: Sql, secrets: readonly string[]) {
  app.post('/hooks/recall', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!secrets.length)
      throw new AppError(503, 'recall_unavailable', 'Recall deliveries are not configured');
    const bytes = await readCapped(c.req.raw.body, 64 * 1024);
    if (!bytes) throw new AppError(413, 'payload_too_large', 'the delivery is too large');
    const raw = Buffer.from(bytes);
    if (!verifyRecallSignature(c.req.raw.headers, raw, secrets))
      throw new AppError(401, 'unauthorized', 'the delivery signature is invalid or too old');
    const upload = recallDelivery(raw);
    if (upload) await sql`select retainer_wake_recall(${upload}::uuid)`;
    return c.json({ accepted: true });
  });
}
