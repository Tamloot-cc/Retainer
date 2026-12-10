/**
 * Finds the `any` type written in plan source. TypeScript has no option that
 * refuses an explicit `any`, and an `any` turns off the checks that catch a
 * misread SDK result (such as comparing a tool status to a value it never has).
 * A small lexer skips comments, string text and regular expression literals,
 * so `any` inside them is not reported.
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
  const at = (index: number) => {
    const before = source.slice(0, index).split('\n');
    return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
  };
  const templateText = () => {
    // From just after a backtick or `}`: skip to the closing backtick or a `${`.
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') i += 2;
      else if (c === '`') return void i++;
      else if (c === '$' && source[i + 1] === '{') {
        i += 2;
        templates.push(depth++);
        return;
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
    } else if (c === '"' || c === "'") {
      i++;
      while (i < source.length && source[i] !== c && source[i] !== '\n')
        i += source[i] === '\\' ? 2 : 1;
      i++;
    } else if (c === '/' && regexCanStart(source.slice(0, i))) {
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
        i = j + 1;
        while (i < source.length && /[a-z]/.test(source[i] as string)) i++;
      } else i++;
    } else if (c === '`') {
      i++;
      templateText();
    } else if (c === '{') {
      depth++;
      i++;
    } else if (c === '}') {
      depth--;
      i++;
      if (templates.length && templates.at(-1) === depth) {
        templates.pop();
        templateText();
      }
    } else if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < source.length && /[\w$]/.test(source[i] as string)) i++;
      if (source.slice(start, i) !== 'any') continue;
      const head = source.slice(0, start).trimEnd();
      if (!head.endsWith('.') || head.endsWith('...')) found.push(at(start));
    } else i++;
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

/** A `/` after a value (a name, number, `)` or `]`) divides; anywhere else it starts a regex. */
function regexCanStart(before: string): boolean {
  const text = before.trimEnd();
  const last = text.at(-1);
  if (last === undefined) return true;
  if (last === ')' || last === ']' || last === '}') return false;
  if (!/[\w$]/.test(last)) return true;
  const word = /[\w$]+$/.exec(text)?.[0] ?? '';
  return BEFORE_REGEX.has(word);
}
