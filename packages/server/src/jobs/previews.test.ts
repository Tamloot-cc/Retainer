import { describe, expect, it } from 'vitest';
import { previewOutcome } from './previews.js';

describe('previewOutcome', () => {
  it('says where a dry run stopped and why', () => {
    const at = (operation: string) =>
      previewOutcome({
        status: 'incomplete',
        code: 'requires_live_result',
        operations: [
          { operation: 'records.get', disposition: 'sample_read' },
          { operation, disposition: 'requires_live_result' },
        ],
      }).problems;
    expect(at('agent.turn')).toEqual([
      'The dry run stopped at agent.turn. Dry runs do not call the agent, so the steps after it did not run.',
    ]);
    expect(at('model.generate')?.[0]).toContain('Dry runs do not call a model');
    expect(at('records.context')?.[0]).toContain('Dry runs read only the sample record');
    expect(at('gmail_send_email')?.[0]).toContain('Dry runs do not send, write or call tools');
    expect(at('records.patch')?.[0]).toContain('Dry runs do not send, write or call tools');
  });

  it('adds nothing to a finished or failed dry run', () => {
    const complete = { status: 'complete' as const, operations: [], ending: 'finish' as const };
    expect(previewOutcome(complete)).toEqual({ evidence: complete });
    const failed = { status: 'failed' as const, operations: [], code: 'invalid_job_report' };
    expect(previewOutcome(failed)).toEqual({ evidence: failed });
  });
});
