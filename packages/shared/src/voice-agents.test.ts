import { expect, it } from 'vitest';
import { type CustomerSession, liveInstructions } from './voice-agents.js';

type Tool = CustomerSession['tools'][number];
const tool = (name: string, flags: Partial<Tool> = {}): Tool => ({
  name,
  description: `Runs ${name}`,
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  effect: 'none',
  ...flags,
});

it('gives every live voice the turn-taking and ending rules, even with no actions', () => {
  const text = liveInstructions({ instructions: 'Workspace rules.', tools: [] });
  expect(text).toMatch(/^Workspace rules\./);
  expect(text).toContain('Backchannel policy:');
  expect(text).toContain('Interruption policy:');
  expect(text).toContain('let them finish speaking first');
  expect(text).toContain('give the result without waiting for another question');
  expect(text).toContain('Finishing your task does not end the call.');
  expect(text).toMatch(/say one short goodbye, once\.$/);
  expect(text).not.toContain('Delegation policy:');
  expect(text).not.toMatch(/undefined|false/);
});

it('names the actions, the one that hangs up and the one for a mailbox', () => {
  const text = liveInstructions({
    instructions: 'Workspace rules.',
    tools: [tool('book'), tool('bye', { end: true }), tool('mailbox', { voicemail: true })],
  });
  expect(text).toContain('Delegation policy:\nBackend tools:\n- book: Runs book');
  expect(text).toContain('say one short goodbye, once, and delegate bye in that same turn.');
  expect(text).toContain('delegate mailbox at once.');
});
