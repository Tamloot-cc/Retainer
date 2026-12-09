import { describe, expect, it } from 'vitest';
import { agentOutputSchemaSchema } from './agent-tasks.js';
import { jobAgentAnswerSchema, parseJobAgentAnswer } from './job-agent.js';

const answer = {
  ending: { kind: 'wait', next: { delayMs: 86_400_000, reason: 'Give Dana time to reply' } },
  notesJson: '{"sent":true}',
  log: 'Follow-up sent',
  changed: true,
};

describe('job agent answer', () => {
  it('accepts the provider schema and validates the ending and declared output', () => {
    const output = { type: 'string' } as const;
    expect(agentOutputSchemaSchema.safeParse(jobAgentAnswerSchema(output)).success).toBe(true);
    const { notesJson, ...report } = answer;
    expect(parseJobAgentAnswer({ ...answer, output: 'sent' }, output)).toEqual({
      ...report,
      notes: JSON.parse(notesJson),
      output: 'sent',
    });
    expect(() => parseJobAgentAnswer({ ...answer, output: 'sent' })).toThrow();
    expect(() => parseJobAgentAnswer({ ...answer, output: true }, output)).toThrow();
  });

  it('rejects incomplete endings and notes that are not JSON objects', () => {
    expect(() => parseJobAgentAnswer({ ...answer, ending: { kind: 'finish' } })).toThrow();
    expect(() => parseJobAgentAnswer({ ...answer, notesJson: 'null' })).toThrow();
  });
});
