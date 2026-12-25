export type Direction = 'ltr' | 'rtl' | undefined;

const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const WORD = /\p{L}[\p{L}\p{M}'’"״׳]*/gu;

/** Where a word that is or ends in a web or email address starts being one, or -1. */
function addressAt(word: string) {
  const url = word.search(/https?:\/\/|www\./);
  if (url >= 0) return url;
  const at = word.indexOf('@');
  return at > 0 && word.indexOf('.', at) > at + 1 ? 0 : -1;
}

/** Whether a text is one web or email address. */
export const isAddress = (text: string) => !/\s/.test(text) && addressAt(text) === 0;

/**
 * The direction a text reads in, or undefined when it has no words, such as a number. Unlike
 * `dir="auto"`, a Hebrew sentence that opens with an English name stays right to left. Hebrew
 * text is often full of English names and English rarely quotes much Hebrew, so two words in five
 * are enough. Inside text of a known direction (`base`), a part needs a clear reason to differ.
 * Addresses don't count as words, but text with nothing else reads left to right on its own.
 */
export function textDirection(text: string, base?: Direction): Direction {
  let addresses = false;
  const words = text.split(/\s+/).flatMap((word) => {
    const address = addressAt(word);
    if (address >= 0) addresses = true;
    return (address < 0 ? word : word.slice(0, address)).match(WORD) ?? [];
  });
  if (!words.length) return addresses && !base ? 'ltr' : undefined;
  const rtl = words.filter((word) => RTL.test(word)).length;
  if (base === 'rtl') return rtl > 0 ? 'rtl' : 'ltr';
  return rtl > words.length * (base ? 0.5 : 0.39) ? 'rtl' : 'ltr';
}
