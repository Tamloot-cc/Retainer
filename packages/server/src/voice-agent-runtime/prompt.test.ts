import { voiceAgentDefinition } from '@retainer/shared';
import { expect, it } from 'vitest';
import { agentCore, agentPrompt } from './prompt.js';

const agent = voiceAgentDefinition.parse({
  name: 'Front desk',
  language: 'Hebrew',
  instructions: 'Be kind.',
  knowledge: 'Open at nine.',
  event: '00000000-0000-4000-8000-000000000001',
  voice: { greeting: 'Hello.', style: 'Voice tone.' },
  text: { style: 'Text tone.' },
  email: { style: 'Email tone.' },
});
const work = { goal: 'Book the visit.', completionCriteria: 'The visit is booked.' };
const channels = ['voice', 'text', 'email'] as const;

it('starts every channel with the same words and adds only that channel’s style', () => {
  const core = agentCore(agent, work);
  for (const part of ['Front desk', 'Hebrew', 'Be kind.', 'Open at nine.', ...Object.values(work)])
    expect(core).toContain(part);
  const added = channels.map((channel) => {
    const prompt = agentPrompt(agent, work, channel, false);
    expect(prompt.startsWith(core)).toBe(true);
    return prompt.slice(core.length);
  });
  expect(added.map((text) => text.match(/\w+ tone\./g))).toEqual([
    ['Voice tone.'],
    ['Text tone.'],
    ['Email tone.'],
  ]);
});

it('leaves out what an agent does not have', () => {
  const { email: _, ...rest } = agent;
  const prompt = agentPrompt({ ...rest, knowledge: '' }, undefined, 'email', false);
  expect(prompt).not.toMatch(/goal|knowledge|undefined|false|tone/);
});

it('says how to search only where search is offered, and to keep the person out of it', () => {
  const searcher = voiceAgentDefinition.parse({
    ...agent,
    actions: [{ kind: 'web_search', name: 'web_search', description: 'Find imaging centers.' }],
  });
  expect(agentPrompt(searcher, work, 'email', false)).not.toContain('web_search');
  expect(agentPrompt(searcher, work, 'email', true)).toMatch(
    /Find imaging centers\.[\s\S]*no names, phone numbers/,
  );
});
