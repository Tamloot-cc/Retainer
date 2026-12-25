import { randomUUID } from 'node:crypto';
import { type CustomerSession, jobCallRequestSchema } from '@retainer/shared';
import { expect, it } from 'vitest';
import { fitOutboundBrief, fitsOutboundPrompt } from './prompt-budget.js';

const compile = (brief: string): CustomerSession => ({
  instructions: ' hello'.repeat(14000) + brief,
  sharedLength: 0,
  tools: [],
  opening: { greeting: 'Hi, this is the clinic.', outbound: true },
  limits: { deadline: new Date().toISOString(), silenceSeconds: 10, replyLength: 1500, steps: 8 },
  model: { provider: 'fake', model: 'fake' },
  recording: false,
});

it('accepts the character ceilings and rejects blank or longer inputs', () => {
  const input = {
    object: 'person',
    id: randomUUID(),
    goal: 'a'.repeat(24000),
    opening: 'b'.repeat(2000),
  };
  expect(jobCallRequestSchema.parse(input)).toEqual(input);
  for (const change of [
    { goal: input.goal + 'a' },
    { opening: input.opening + 'b' },
    { opening: ' ' },
  ]) {
    expect(jobCallRequestSchema.safeParse({ ...input, ...change }).success).toBe(false);
  }
});

it('counts delegation instructions and treats special token spellings as text', async () => {
  const session = compile('<|endoftext|>');
  expect(await fitsOutboundPrompt(session)).toBe(true);
  session.tools.push({
    name: 'lookup',
    description: ' hello'.repeat(1000),
    effect: 'read',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  });
  expect(await fitsOutboundPrompt(session)).toBe(false);
});

it('keeps whole brief entries in priority order within the remaining budget', async () => {
  const handle = { record: 'r1' };
  const brief = JSON.stringify([handle, { note: '🦄'.repeat(2000) }, { note: 'recent' }]);
  const fitted = await fitOutboundBrief(compile, brief);
  expect(JSON.parse(fitted)).toEqual([handle, { note: 'recent' }]);
  expect(await fitOutboundBrief(compile, fitted)).toBe(fitted);
});
