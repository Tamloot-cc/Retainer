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
    const prompt = agentPrompt(agent, work, channel);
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
  const prompt = agentPrompt({ ...rest, knowledge: '' }, undefined, 'email');
  expect(prompt).not.toMatch(/goal|knowledge|undefined|false|tone/);
});

it('says how to search only where the agent can, and to keep the person out of it', () => {
  const search = (channels?: ('voice' | 'text')[]) => ({
    ...agent,
    actions: [
      {
        kind: 'web_search' as const,
        name: 'web_search' as const,
        description: 'Find imaging centers.',
        ...(channels && { channels }),
      },
    ],
  });
  const told = (candidate: typeof agent) =>
    channels.filter((channel) => agentPrompt(candidate, work, channel).includes('web_search'));
  expect(told(agent)).toEqual([]);
  expect(told(search())).toEqual(['voice', 'text', 'email']);
  // Kept to chats, it is out of assignments too.
  expect(told(search(['text']))).toEqual(['text']);
  expect(agentPrompt(search(), work, 'text')).toMatch(
    /Find imaging centers\.[\s\S]*no names, phone numbers/,
  );
});
