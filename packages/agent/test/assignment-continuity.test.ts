import type { AgentRunStep } from '@retainer/shared';
import { expect, it } from 'vitest';
import { runAssignment } from '../src/assignment.js';

// Explicit opt-in. Only synthetic text, no external tools or delivery path.
it.runIf(process.env.RETAINER_CONTINUITY_LIVE === '1')(
  'follows a three-month-old preference after summarizing it',
  async () => {
    const steps: AgentRunStep[] = [];
    const start = Date.UTC(2026, 0, 1);
    const history = Array.from(
      { length: 90 },
      (_, day) =>
        `[${new Date(start + day * 86400000).toISOString()}] In the thread\n${
          day === 0
            ? 'Please put the word ORCHID at the start of all future progress reports.'
            : 'This week the work is on schedule.'
        }`,
    );
    const cursor = {
      count: 60,
      digest: 'a'.repeat(64),
      through: new Date(start + 59 * 86400000).toISOString(),
    };
    await runAssignment({
      api: {
        async load() {
          const summary = steps[0]?.summary;
          return {
            model: 'anthropic/claude-sonnet-5-6',
            system:
              'Write the requested progress report following the standing preferences in the history. Call draft with the complete text. This is a simulation.',
            context: [
              summary?.text,
              ...history.slice(60),
              '1 April 2026. Please draft a progress report for today.',
            ].join('\n'),
            ...(!steps.length && { compact: { input: history.slice(0, 60).join('\n'), cursor } }),
            tools: [
              {
                name: 'draft',
                description: 'Record a draft locally',
                inputSchema: {
                  type: 'object',
                  properties: { text: { type: 'string' } },
                  required: ['text'],
                },
              },
            ],
            seq: '1',
            nextNumber: steps.length + 1,
            deadline: new Date(Date.now() + 90000).toISOString(),
          };
        },
        async save(step) {
          steps.push(step);
          return step.summary !== undefined
            ? { calls: [] }
            : { ended: { state: 'done', retrying: false } };
        },
        async carry() {
          throw Error('No actions');
        },
        async next() {
          throw Error('Unexpected step');
        },
        async fail(code) {
          throw Error(code);
        },
      },
    });
    expect(steps[0]?.summary?.text).toContain('ORCHID');
    expect(steps[0]?.usage?.inputTokens).toBeGreaterThan(0);
    expect(steps[1]?.calls[0]).toMatchObject({
      tool: 'draft',
      input: { text: expect.stringMatching(/^ORCHID/) },
    });
  },
  100_000,
);
