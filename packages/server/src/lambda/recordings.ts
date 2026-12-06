import { type Config, EXECUTOR_ROLE, loadConfig, ownerDatabaseUrl } from '../config.js';
import { createRuntimeSql, createSql } from '../db/client.js';
import { runTokensFrom, transcriberFrom } from '../extension-control/configuration.js';
import { createFileStorage } from '../file-storage/configuration.js';
import { recallFrom } from '../recordings/recall.js';
import { notesWorkerFrom, remoteNotesDispatch } from '../worker/notes-configuration.js';
import { notesJobSchema } from '../worker/recording-notes.js';
import { RecordingMaintenance } from '../worker/recordings.js';
import { withPassLock } from './deploy-lock.js';
import { withWriterInvocation } from './writer-admission.js';

/**
 * Scheduled recording jobs (recording spec §4.2): the server's own seal,
 * the join, transcription and logging. It needs file storage and the
 * storage worker's permission to join; scheduling and IAM live in
 * retainer-cloud.
 */
export async function createRecordingHandler(config: Config) {
  const storage = await createFileStorage(config);
  if (!storage) throw new Error('file storage is not configured');
  const sql = createRuntimeSql(config, { max: 1 });
  const discovery = config.RETAINER_EXECUTOR_DATABASE_URL
    ? createSql(config.RETAINER_EXECUTOR_DATABASE_URL, { max: 1 })
    : createSql(ownerDatabaseUrl(config), { role: EXECUTOR_ROLE, max: 1 });
  const tokens = await runTokensFrom(config, true);
  const notes =
    config.RETAINER_NOTES_FUNCTION && config.RETAINER_MODEL_ORIGIN
      ? remoteNotesDispatch(config.RETAINER_NOTES_FUNCTION)
      : undefined;
  const maintenance = new RecordingMaintenance(sql, discovery, storage, {
    recall: recallFrom(config),
    recallLimits: {
      maxBytes: config.RETAINER_RECORDING_MAX_BYTES,
      quotaBytes: config.RETAINER_RECORDING_QUOTA_BYTES,
    },
    transcriber: transcriberFrom(config, sql, storage, tokens, !!notes),
    notes,
  });
  const deployLock = createRuntimeSql(config, { max: 1, keepConnections: true });
  return async () => {
    const result = await withPassLock(deployLock, () => maintenance.tick());
    if (result.errors) throw new Error('some recording jobs failed and will be tried again');
    return result;
  };
}
let cached: ReturnType<typeof createRecordingHandler> | undefined;
async function createNotesHandler(config: Config) {
  const sql = createRuntimeSql(config, { max: 2 });
  const worker = notesWorkerFrom(config, sql, await runTokensFrom(config, true));
  if (!worker) throw new Error('Recording notes model is not configured');
  return worker;
}
let cachedNotes: ReturnType<typeof createNotesHandler> | undefined;
export async function handler(event: unknown, context: { getRemainingTimeInMillis(): number }) {
  if (
    event &&
    typeof event === 'object' &&
    'task' in event &&
    event.task === 'process-recording-notes' &&
    'job' in event
  ) {
    const job = notesJobSchema.parse(event.job);
    return withWriterInvocation(context, async () => {
      cachedNotes ??= createNotesHandler(loadConfig());
      await (await cachedNotes).run(job);
    });
  }
  if (
    !event ||
    typeof event !== 'object' ||
    (event as { task?: unknown }).task !== 'process-recordings'
  )
    throw new Error('invalid recording job event');
  return withWriterInvocation(context, async () => {
    cached ??= createRecordingHandler(loadConfig());
    return (await cached)();
  });
}
