/**
 * Finds the `any` type written in plan source. TypeScript has no option that
 * refuses an explicit `any`, and an `any` turns off the checks that catch a
 * misread SDK result (such as comparing a tool status to a value it never has).
 * A small lexer skips comments and string text, so `any` inside them is not
 * reported. It reports an `any` word inside a regular expression literal too,
 * since telling a regex from a division is a guess that must fail closed:
 * write `/an[y]/` instead.
 *
 * Plain text cannot reliably tell the type from a binding, key or parameter
 * named `any`, so every `any` name is reported except a property read after a
 * member dot (`x.any`, `x?.any`; a spread `...any` is not one). Plans don't
 * name anything `any`; a key can be quoted (`{ 'any': 1 }`).
 */
export function explicitAnyPositions(source: string): { line: number; column: number }[] {
  const found: { line: number; column: number }[] = [];
  // Brace depth of each open template expression, innermost last.
  const templates: number[] = [];
  let depth = 0;
  let i = 0;
  // The last token outside comments and whitespace: did it end a value (so a
  // `/` after it divides), and was it a member dot?
  let afterValue = false;
  let afterDot = false;
  const token = (value: boolean, dot = false) => {
    afterValue = value;
    afterDot = dot;
  };
  const at = (index: number) => {
    const before = source.slice(0, index).split('\n');
    return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
  };
  const templateText = () => {
    // From just after a backtick or `}`: skip to the closing backtick or a `${`.
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') i += 2;
      else if (c === '`') {
        i++;
        return token(true);
      } else if (c === '$' && source[i + 1] === '{') {
        i += 2;
        templates.push(depth++);
        return token(false);
      } else i++;
    }
  };
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === '"' || c === "'") {
      i++;
      while (i < source.length && source[i] !== c && source[i] !== '\n')
        i += source[i] === '\\' ? 2 : 1;
      i++;
      token(true);
    } else if (c === '/' && !afterValue) {
      // A regular expression literal: skip its body, escapes and character
      // classes included. It never spans a line, so an unclosed one was a
      // division after all.
      let j = i + 1;
      let inClass = false;
      while (j < source.length && source[j] !== '\n') {
        const r = source[j];
        if (r === '\\') j++;
        else if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        j++;
      }
      if (source[j] === '/') {
        for (const match of source.slice(i + 1, j).matchAll(/(?<![\w$])any(?![\w$])/g))
          found.push(at(i + 1 + match.index));
        i = j + 1;
        while (i < source.length && /[a-z]/.test(source[i] as string)) i++;
        token(true);
      } else {
        i++;
        token(false);
      }
    } else if (c === '`') {
      i++;
      templateText();
    } else if (c === '{') {
      depth++;
      i++;
      token(false);
    } else if (c === '}') {
      depth--;
      i++;
      if (templates.length && templates.at(-1) === depth) {
        templates.pop();
        templateText();
      } else token(true);
    } else if (/[\w$]/.test(c)) {
      const start = i;
      while (i < source.length && /[\w$]/.test(source[i] as string)) i++;
      const word = source.slice(start, i);
      if (word === 'any' && !afterDot) found.push(at(start));
      // A member named like a keyword (`x.in`) is still a value.
      token(afterDot || !BEFORE_REGEX.has(word));
    } else if ((c === '+' || c === '-') && next === c && afterValue) {
      // Postfix `++` or `--` ends the value it follows.
      i += 2;
      token(true);
    } else if (c === '.') {
      // A spread is three dots; one alone is a member dot.
      const spread = next === '.' || source[i - 1] === '.';
      i++;
      token(false, !spread);
    } else {
      // A closing bracket ends a value, and so does a postfix `!` (a non-null
      // assertion) after one; any other operator starts an expression.
      i++;
      token(c === ')' || c === ']' || (c === '!' && afterValue && next !== '='));
    }
  }
  return found;
}

// Keywords after which a `/` starts a regular expression, not a division.
const BEFORE_REGEX = new Set([
  'return',
  'typeof',
  'case',
  'do',
  'else',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'instanceof',
  'yield',
  'await',
]);
