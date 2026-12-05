import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RecallClient, recallDelivery, verifyRecallSignature } from './recall.js';

describe('Recall configuration', () => {
  it('rejects a provider media URL outside Recall/S3, including embedded credentials', async () => {
    const client = new RecallClient('us-west-2', 'test-provider-key');
    for (const url of [
      'http://127.0.0.1:9000/audio',
      'https://us-west-2.recall.ai.example.test/audio',
      'https://ignored:ignored@us-west-2.recall.ai/audio',
    ]) {
      await expect(client.media(url, AbortSignal.timeout(100))).rejects.toThrow(
        'unexpected media host',
      );
    }
  });
});

it('checks the exact webhook bytes, rotation, tolerance and the upload ID shape', () => {
  const key = randomBytes(32);
  const previous = `whsec_${key.toString('base64')}`;
  const current = `whsec_${randomBytes(32).toString('base64')}`;
  const raw = Buffer.from(
    JSON.stringify({
      event: 'sdk_upload.complete',
      data: { sdk_upload: { id: 'db5dd1ff-09ef-4e86-b3fd-83f906fa26fc' } },
    }),
  );
  const at = 1800000000;
  const id = 'msg_fixture';
  const hmac = createHmac('sha256', key).update(`${id}.${at}.`).update(raw).digest('base64');
  const headers = new Headers({
    'webhook-id': id,
    'webhook-timestamp': String(at),
    'webhook-signature': `v2,unused v1,${hmac}`,
  });
  expect(verifyRecallSignature(headers, raw, [current, previous], at * 1000 + 300000)).toBe(true);
  expect(verifyRecallSignature(headers, raw, [current, previous], at * 1000 + 300001)).toBe(false);
  expect(verifyRecallSignature(headers, raw, [current], at * 1000)).toBe(false);
  expect(
    verifyRecallSignature(headers, Buffer.concat([raw, Buffer.from('\n')]), [previous], at * 1000),
  ).toBe(false);
  expect(recallDelivery(raw)).toBe('db5dd1ff-09ef-4e86-b3fd-83f906fa26fc');
  expect(recallDelivery(Buffer.from('{"event":"recording.done"}'))).toBeUndefined();
});
