import type { AgentDefinition } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { DEFAULT_INSTRUCTIONS } from '../src/agents/context.js';
import { builderWarnings } from '../src/agents/definition.js';

const base: AgentDefinition = {
  instructions: 'Arrange deliveries.',
  tools: [],
  channels: {},
  limits: { days: 30, runs: 20, sends: 5, modelUsd: 5 },
};

describe('builder guidance', () => {
  it('keeps the default text within its prompt budget', () => {
    expect(DEFAULT_INSTRUCTIONS.length).toBeLessThan(1500);
  });
  it('reviews an extra delivery after a call only with another channel', () => {
    const phone = {
      numberId: crypto.randomUUID(),
      instructions: 'Take a message.',
      greeting: 'Hi.',
      language: 'en',
    };
    expect(builderWarnings({ ...base, channels: { phone } })).toEqual([]);
    expect(
      builderWarnings({ ...base, channels: { phone, whatsapp: { numberId: phone.numberId } } }),
    ).toEqual([expect.stringContaining('call')]);
  });
  it('names only direct sends that can bypass code', () => {
    const code = 'export const tools = {};';
    expect(builderWarnings({ ...base, tools: ['email_send'] })).toEqual([]);
    expect(builderWarnings({ ...base, code })).toEqual([]);
    const warnings = builderWarnings({ ...base, code, tools: ['search', 'phone_call'] }, [
      'send_document',
    ]);
    expect(warnings).toEqual([expect.stringContaining('phone_call, send_document')]);
    expect(warnings.join(' ')).not.toContain('search');
  });
});
