/**
 * Finds the `any` type written in plan source. TypeScript has no option that
 * refuses an explicit `any`, and an `any` turns off the checks that catch a
 * misread SDK result (such as comparing a tool status to a value it never has).
 * A small lexer skips comments, string text and regular expression literals,
 * so `any` inside them is not reported, and `any` used as a name (see
 * `namesSomething`) is not the type either.
 */
export function explicitAnyPositions(source: string): { line: number; column: number }[] {
  const found: { line: number; column: number }[] = [];
  // Brace depth of each open template expression, innermost last.
  const templates: number[] = [];
  // Open brackets, innermost last.
  const open: string[] = [];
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
        open.push('{');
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
    } else if (c === '{' || c === '(' || c === '[') {
      if (c === '{') depth++;
      open.push(c);
      i++;
    } else if (c === ')' || c === ']') {
      open.pop();
      i++;
    } else if (c === '}') {
      depth--;
      open.pop();
      i++;
      if (templates.length && templates.at(-1) === depth) {
        templates.pop();
        templateText();
      }
    } else if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < source.length && /[\w$]/.test(source[i] as string)) i++;
      if (source.slice(start, i) !== 'any') continue;
      if (!namesSomething(source.slice(0, start), source.slice(i), open.at(-1)))
        found.push(at(start));
    } else i++;
  }
  return found;
}

/**
 * Whether an `any` between `before` and `after` is a name rather than the type:
 * a property (`x.any`, `x?.any`), a call (`any()`), a key or parameter
 * (`{ any: 1 }`, `{ any?: T }`, `(any: T)`), a shorthand or destructured
 * property (`{ any }`, `{ a, any = 1 }`) or a declared name (`const any`).
 * A colon after a type `any` (`ok ? x as any : y`) does not make it a key.
 */
function namesSomething(before: string, after: string, innermost: string | undefined): boolean {
  const head = before.trimEnd();
  const prior = head.at(-1);
  const rest = after.trimStart();
  const next = rest[0];
  if (prior === '.' || next === '(' || rest.startsWith('?.')) return true;
  if ((next === ':' || rest.startsWith('?:')) && ['{', ',', ';', '('].includes(prior ?? ''))
    return true;
  if (innermost === '{' && (prior === '{' || prior === ',') && [',', '}', '='].includes(next ?? ''))
    return true;
  const word = /[\w$]+$/.exec(head)?.[0];
  return word === 'const' || word === 'let' || word === 'var' || word === 'function';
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
