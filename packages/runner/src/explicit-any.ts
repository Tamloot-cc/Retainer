/**
 * Finds the `any` type written in plan source. TypeScript has no option that
 * refuses an explicit `any`, and an `any` turns off the checks that catch a
 * misread SDK result (such as comparing a tool status to a value it never has).
 * A small lexer skips comments and string text, so `any` inside them is not
 * reported; a property (`x.any`), a key (`{ any: 1 }`) or a call (`any()`) is
 * not the type either.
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
      const prior = source.slice(0, start).trimEnd().at(-1);
      const after = source.slice(i).trimStart()[0];
      if (prior !== '.' && after !== ':' && after !== '(') found.push(at(start));
    } else i++;
  }
  return found;
}
