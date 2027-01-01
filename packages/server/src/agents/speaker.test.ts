import type { AgentPhone, CustomerTool } from '@retainer/shared';
import { expect, it } from 'vitest';
import { fitsOutboundPrompt } from '../voice-agent-runtime/prompt-budget.js';
import { type SpokenCall, speakerSession } from './speaker.js';

const phone = {
  numberId: '01a2c0db-7263-763d-bd19-d590ec63b7d2',
  instructions: 'Be kind.',
  greeting: 'Hello.',
  language: 'en',
} as AgentPhone;
const tools: CustomerTool[] = Array.from({ length: 80 }, (_, index) => ({
  name: `tool_${index}`,
  description: 'word '.repeat(200),
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  effect: 'none',
}));
const spoken = (outgoing: boolean): SpokenCall => ({
  name: 'Front desk',
  phone,
  person: '+15550001111',
  tools,
  deadline: new Date(),
  timeZone: 'UTC',
  model: { provider: 'fake', model: 'fake' },
  recording: false,
  ...(outgoing && { outgoing: { brief: 'Offer Tuesday.', opening: 'Hi.' } }),
});

it.each([true, false])('shortens long tool descriptions to fit, outgoing %s', async (outgoing) => {
  const session = await speakerSession(spoken(outgoing));
  expect(await fitsOutboundPrompt(session)).toBe(true);
  expect(session.tools).toHaveLength(tools.length + Number(outgoing));
  expect(session.instructions).toContain(outgoing ? 'Offer Tuesday.' : 'They are calling from');
});

it.each([true, false])(
  'keeps identity rules for a separate executor, outgoing %s',
  async (outgoing) => {
    const call = spoken(outgoing);
    const session = await speakerSession({
      ...call,
      phone: { ...phone, toolInstructions: 'Do the work.' },
    });
    expect(session.backendInstructions).toContain(
      outgoing ? 'Verify the intended person' : 'A phone number alone does not prove',
    );
  },
);
