import type { VoiceAgentDefinition } from '@retainer/shared';
import { expect, it } from 'vitest';
import { addsVoicePower } from './power.js';

const before = {
  name: 'Reception',
  language: 'English',
  instructions: 'Answer.',
  event: 'call',
  records: { match: ['phone'], links: [], brief: ['name'] },
  actions: [{ kind: 'book', description: 'Book a visit' }],
  voice: { greeting: 'Hello.', style: '', maxSeconds: 300, silenceSeconds: 20, record: false },
} as unknown as VoiceAgentDefinition;
const voice = (change: Partial<VoiceAgentDefinition['voice']>) => ({
  ...before,
  voice: { ...before.voice, ...change },
});

it('sees words and narrower limits as no new power', () => {
  expect(addsVoicePower(before, { ...before, instructions: 'Be brief.' })).toBe(false);
  expect(addsVoicePower(before, voice({ greeting: 'Hi.', maxSeconds: 60 }))).toBe(false);
  expect(addsVoicePower(before, { ...before, actions: [] })).toBe(false);
});

it.each([
  ['recording', voice({ record: true })],
  ['longer calls', voice({ maxSeconds: 600 })],
  ['calling out', voice({ outboundGreeting: 'Hello from the clinic.' })],
  ['more of a record', { ...before, records: { ...before.records, brief: ['name', 'notes'] } }],
  [
    'another action',
    { ...before, actions: [{ kind: 'cancel' }] } as unknown as VoiceAgentDefinition,
  ],
])('sees %s as new power', (_name, after) => {
  expect(addsVoicePower(before, after)).toBe(true);
});

it('counts a new place for the same action as power, and fewer places as none', () => {
  const at = (channels?: ('voice' | 'text')[]) =>
    ({
      ...before,
      actions: [{ kind: 'book', description: 'Book a visit', ...(channels && { channels }) }],
    }) as unknown as VoiceAgentDefinition;
  expect(addsVoicePower(at(['voice']), at(['voice', 'text']))).toBe(true);
  expect(addsVoicePower(at(['voice', 'text']), at())).toBe(true);
  expect(addsVoicePower(at(), at(['voice']))).toBe(false);
  expect(addsVoicePower(at(['voice', 'text']), at(['text']))).toBe(false);
});
