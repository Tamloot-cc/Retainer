import { describe, expect, it } from 'vitest';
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
