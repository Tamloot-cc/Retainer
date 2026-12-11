import { describe, expect, it } from 'vitest';
import { previewStopNote } from './previews.js';

describe('previewStopNote', () => {
  it('says where a dry run stopped and why', () => {
    const at = (operation: string) =>
      previewStopNote({
        status: 'incomplete',
        code: 'requires_live_result',
        operations: [
          { operation: 'records.get', disposition: 'sample_read' },
          { operation, disposition: 'requires_live_result' },
        ],
      });
    expect(at('agent.turn')).toBe(
      'The dry run stopped at agent.turn. Dry runs do not call the agent, so the steps after it did not run.',
    );
    expect(at('model.generate')).toContain('Dry runs do not call a model');
    expect(at('records.context')).toContain('Dry runs read only the sample record');
    expect(at('gmail_send_email')).toContain('Dry runs do not send, write or call tools');
    expect(at('records.patch')).toContain('Dry runs do not send, write or call tools');
  });

  it('adds nothing to a finished, failed or pending dry run', () => {
    expect(previewStopNote({ status: 'complete', operations: [], ending: 'finish' })).toBeNull();
    expect(previewStopNote({ status: 'failed', operations: [], code: 'x' })).toBeNull();
    expect(previewStopNote(null)).toBeNull();
  });
});
