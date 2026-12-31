import { randomUUID } from 'node:crypto';
import {
  type CustomerSession,
  jobCallRequestSchema,
  liveInstructions,
  voiceAgentDefinition,
} from '@retainer/shared';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { expect, it } from 'vitest';
import { compileCustomerSession } from '../voice-agents/session.js';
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

it('keeps an incoming call with a long goal within what the phone model takes', async () => {
  const agent = voiceAgentDefinition.parse({
    name: 'Front desk',
    language: 'English',
    instructions: '1 '.repeat(2000),
    knowledge: '2 '.repeat(2000),
    event: randomUUID(),
    voice: { greeting: 'Hello.' },
  });
  const inbound = (brief: string) =>
    compileCustomerSession(
      agent,
      {},
      { names: {}, several: () => false },
      'voice',
      { number: '+12025550123', matches: 1 },
      brief,
      [],
      new Date(),
      { provider: 'fake', model: 'fake' },
      false,
      false,
      'UTC',
      { goal: '3 '.repeat(1500), completionCriteria: '4 '.repeat(500) },
    );
  const brief = JSON.stringify([{ record: 'r1' }, ...Array(20).fill({ note: '5 '.repeat(500) })]);
  expect(countTokens(liveInstructions(inbound(brief)))).toBeGreaterThan(16_384);
  const fitted = await fitOutboundBrief(inbound, brief, true);
  expect(JSON.parse(fitted).length).toBeGreaterThan(1);
  // An ordinary prompt keeps its whole brief, without the slow count.
  const usual = JSON.stringify([{ note: 'שלום '.repeat(2000) }]);
  expect(await fitOutboundBrief(inbound, usual, true)).toBe(usual);
  // Fewer characters, but more tokens for each.
  for (const text of ['診療所の予約。'.repeat(90), 'ክሊኒኩ ከእሁድ እስከ ሐሙስ ክፍት ነው። '.repeat(12)]) {
    const dense = JSON.stringify([{ record: 'r1' }, ...Array(20).fill({ note: text })]);
    expect(dense.length).toBeLessThan(15_000);
    expect(countTokens(liveInstructions(inbound(dense)))).toBeGreaterThan(16_384);
    const kept = await fitOutboundBrief(inbound, dense, true);
    expect(countTokens(liveInstructions(inbound(kept)))).toBeLessThan(16_000);
  }
});
