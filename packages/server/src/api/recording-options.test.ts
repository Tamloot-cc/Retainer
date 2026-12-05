import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { recordingOptions } from './app.js';

describe('whether the server reports transcription (§6, §9)', () => {
  const ready = {
    RETAINER_SPEECH_API_KEY: 'xi_key',
    RETAINER_EXTENSION_RUN_PUBLIC_KEY: 'public',
    RETAINER_PUBLIC_ORIGIN: 'https://retainer.example',
  };

  it('reports it when the speech route and its tokens can work', () => {
    expect(recordingOptions(ready).transcription).toBe(true);
    expect(
      recordingOptions({
        RETAINER_SPEECH_ORIGIN: 'http://retainer:8787/v1/extensions/runtime/model',
        RETAINER_EXTENSION_RUN_PUBLIC_KEY: 'public',
      }).transcription,
    ).toBe(true);
  });

  it('does not promise a transcript without the run key or an address', () => {
    expect(
      recordingOptions({ ...ready, RETAINER_EXTENSION_RUN_PUBLIC_KEY: undefined }).transcription,
    ).toBe(false);
    expect(recordingOptions({ ...ready, RETAINER_PUBLIC_ORIGIN: undefined }).transcription).toBe(
      false,
    );
    expect(recordingOptions({}).transcription).toBe(false);
  });
});

describe('Recall recorder configuration', () => {
  it('validates the SDK region and keeps the test transport on IPv4 loopback', () => {
    const opts = { DATABASE_URL: 'postgres://retainer:retainer@localhost/retainer' };
    expect(() => loadConfig({ ...opts, RETAINER_RECALL_REGION: 'us-east-7' })).toThrow();
    expect(() =>
      loadConfig({ ...opts, RETAINER_RECALL_TEST_ORIGIN: 'http://localhost:9000' }),
    ).toThrow();
    expect(recordingOptions(loadConfig({ ...opts })).recall).toBeUndefined();
    expect(
      recordingOptions(
        loadConfig({
          ...opts,
          RETAINER_RECALL_REGION: 'ap-northeast-1',
          RETAINER_RECALL_API_KEY: 'test-provider-key',
        }),
      ).recall?.region,
    ).toBe('ap-northeast-1');
  });
});
