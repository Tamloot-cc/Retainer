import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { RecallUploadAccess } from '../recordings/recall.js';
import { createRecallUploadHandler, hostedRecallUpload } from './recall-upload.js';

it('creates and retrieves uploads through an upload-only Lambda contract', async () => {
  const recordingId = randomUUID();
  const uploadId = randomUUID();
  const uploadToken = 'test-upload-token';
  const recall = {
    region: 'us-west-2',
    create: vi.fn(async () => ({ uploadId, token: uploadToken })),
    upload: vi.fn(async (id: string) =>
      id === uploadId
        ? { id: uploadId, status: { code: 'pending' }, upload_token: uploadToken }
        : null,
    ),
  } satisfies RecallUploadAccess;
  const handler = createRecallUploadHandler(recall);
  const client = hostedRecallUpload('retainer-recall-upload', 'us-west-2', async (target, body) => {
    expect(target).toBe('retainer-recall-upload');
    const output = await handler(JSON.parse(Buffer.from(body).toString('utf8')));
    return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(output)) };
  });
  expect(client?.region).toBe('us-west-2');
  await expect(client?.create(recordingId)).resolves.toEqual({ uploadId, token: uploadToken });
  await expect(client?.upload(uploadId)).resolves.toMatchObject({ upload_token: uploadToken });
  await expect(client?.upload(randomUUID())).resolves.toBeNull();
  await expect(
    handler({ kind: 'create', recordingId, host: 'https://example.com' }),
  ).rejects.toThrow();
  await expect(handler({ kind: 'erase', recordingId })).rejects.toThrow();
  await expect(handler({ kind: 'retrieve', uploadId: '../recording' })).rejects.toThrow();
  expect(recall.create).toHaveBeenCalledExactlyOnceWith(recordingId);
  expect(recall.upload).toHaveBeenCalledTimes(2);
});

it('rejects a mismatched upload and disregards a failed Lambda response', async () => {
  const wrongUpload = hostedRecallUpload('retainer-recall-upload', 'us-west-2', async () => ({
    StatusCode: 200,
    Payload: Buffer.from(JSON.stringify({ id: randomUUID(), status: { code: 'pending' } })),
  }));
  await expect(wrongUpload?.upload(randomUUID())).rejects.toThrow('a different upload');

  const failed = hostedRecallUpload('retainer-recall-upload', 'us-west-2', async () => ({
    StatusCode: 200,
    FunctionError: 'Unhandled',
    Payload: Buffer.from('sensitive error details'),
  }));
  await expect(failed?.create(randomUUID())).rejects.toThrow('Recall upload function failed');
});
