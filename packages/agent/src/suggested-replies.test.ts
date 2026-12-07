import { describe, expect, it } from 'vitest';
import { ReplyFooter } from './suggested-replies.js';

function decode(...deltas: string[]) {
  const decoder = new ReplyFooter();
  const text = deltas.map((delta) => decoder.push(delta)).join('') + decoder.finish();
  return { text, replies: decoder.replies };
}

describe('assistant reply footer', () => {
  it('keeps the prose and parses replies even when every character arrives in its own delta', () => {
    const prose = '**Which one?**\n';
    const footer = '<!--retainer-replies:[" Acme Labs ","Acme --> Sales","Acme Labs"]-->';
    expect(decode(...(prose + footer))).toEqual({
      text: prose,
      replies: ['Acme Labs', 'Acme --> Sales'],
    });
  });

  it.each([
    ['Which one?\n', '<!--retainer-replies:["Only one"'],
    ['Which one?\n', '<!--retainer-repl'],
    ['Which one?\n', '<!--retainer-replies:[123]-->'],
    ['Which one?\n', '<!--retainer-replies:["One","Two","Three","Four"]-->'],
    ['Which one?\n', '<!--retainer-replies:["First\\nSecond"]-->'],
    ['Which one?\n', `<!--retainer-replies:["${'x'.repeat(5000)}"]-->`],
    ['', '<!--retainer-replies:["First","Second"]-->'],
  ])('strips an unusable footer after %j', (prose, footer) => {
    expect(decode(prose, footer.slice(0, 32), footer.slice(32))).toEqual({
      text: prose,
      replies: [],
    });
  });

  it('keeps later prose and discards replies that do not end the answer', () => {
    expect(decode('Continue?\n<!--retainer-replies:["Yes","No"]--> ', 'More context.')).toEqual({
      text: 'Continue?\n More context.',
      replies: [],
    });
  });

  it('accepts options spelled out in the answer and JSON formatted over multiple lines', () => {
    const prose = 'Which company did you mean?\n- Acme Labs\n- Acme Holdings\n';
    expect(
      decode(prose, '<!--retainer-replies:[\n"Acme Labs",\n', '"Acme Holdings"\n]-->'),
    ).toEqual({
      text: prose,
      replies: ['Acme Labs', 'Acme Holdings'],
    });
  });

  it('leaves ordinary prose and markdown intact', () => {
    expect(decode('See <!-- an example --> and <', 'details>')).toEqual({
      text: 'See <!-- an example --> and <details>',
      replies: [],
    });
    expect(decode('A formula: A <')).toEqual({ text: 'A formula: A <', replies: [] });
  });
});
