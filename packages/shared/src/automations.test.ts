import { describe, expect, it } from 'vitest';
import { automationPrepareInput, automationPreviewInput } from './automations.js';
import { jobEditRouting } from './jobs-api.js';

const id = '01900000-0000-7000-8000-000000000000';

describe('automation authoring contract', () => {
  it('requires an exact revision and retry key without caller-supplied identity', () => {
    const input = {
      intent: 'cancel',
      requestId: id,
      expectedRevision: id,
      idempotencyKey: 'cancel-1',
    };
    expect(automationPrepareInput.safeParse(input).success).toBe(true);
    expect(automationPrepareInput.safeParse({ ...input, actor: id }).success).toBe(false);
    expect(
      automationPrepareInput.safeParse({ ...input, expectedRevision: undefined }).success,
    ).toBe(false);
    expect(automationPrepareInput.safeParse({ ...input, idempotencyKey: '' }).success).toBe(false);
  });

  it('requires a rule plus a pending-work decision for replacement', () => {
    const source = { kind: 'schedule', cron: '0 8 * * *' };
    expect(jobEditRouting.safeParse({ kind: 'preserve' }).success).toBe(true);
    expect(
      jobEditRouting.safeParse({ kind: 'replace', triggers: [], pending: 'drain' }).success,
    ).toBe(false);
    const triggers = [{ mode: 'start', source }];
    expect(jobEditRouting.safeParse({ kind: 'replace', triggers }).success).toBe(false);
    expect(jobEditRouting.safeParse({ kind: 'replace', triggers, pending: 'drain' }).success).toBe(
      true,
    );
  });

  it('limits synthetic call evidence to an outcome and identity marker', () => {
    const preview = { component: 'job', expectedRevision: id, idempotencyKey: 'preview-1' };
    expect(
      automationPreviewInput.safeParse({
        ...preview,
        callSample: { outcome: 'answered', identified: true },
      }).success,
    ).toBe(true);
    expect(
      automationPreviewInput.safeParse({
        ...preview,
        callSample: {
          direction: 'outbound',
          outcome: 'answered',
          identified: true,
          to: '+12025550123',
        },
      }).success,
    ).toBe(false);
  });
});
