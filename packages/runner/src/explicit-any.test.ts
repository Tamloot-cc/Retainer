import { expect, it } from 'vitest';
import { explicitAnyPositions } from './explicit-any.js';

it('finds the any type in type positions', () => {
  const source = [
    'const a: any = 1;',
    'const b = x as any;',
    'function f(c: Record<string, any>): any[] { return []; }',
  ].join('\n');
  expect(explicitAnyPositions(source)).toEqual([
    { line: 1, column: 10 },
    { line: 2, column: 16 },
    { line: 3, column: 30 },
    { line: 3, column: 37 },
  ]);
});

it('ignores any in comments, strings, templates and member reads', () => {
  const source = [
    '// any here',
    '/* any */ const s = "any" + \'any\';',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: plan source text
    "const t = `any ${ { 'any': 1 }.any } any`;",
    'o.any; o?.any; list.any(); const anything = 1;',
  ].join('\n');
  expect(explicitAnyPositions(source)).toEqual([]);
});

it('finds any inside a template expression', () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: plan source text
  expect(explicitAnyPositions('const t = `${(x as any).y}`;')).toEqual([{ line: 1, column: 20 }]);
});

it('ignores any in regular expression literals but not around divisions', () => {
  const source = [
    'const p = /any/;',
    'const q = /[/]any\\/any/gi.test(s);',
    'if (!/any/.test(s)) f(/any/);',
    'function g() { return /any/; }',
    'const r = a / b / (c as any);',
  ].join('\n');
  expect(explicitAnyPositions(source)).toEqual([{ line: 5, column: 25 }]);
});

it('reports every name any, since text cannot tell it from the type', () => {
  const source = [
    'const res = ready ? result as any : null;',
    'const xs: [string, ...any[]] = [""];',
    'const { any } = flags; if (any) f();',
    'const o = { /* setting */ any: true };',
  ].join('\n');
  expect(explicitAnyPositions(source)).toEqual([
    { line: 1, column: 31 },
    { line: 2, column: 23 },
    { line: 3, column: 9 },
    { line: 3, column: 28 },
    { line: 4, column: 27 },
  ]);
});

it('reads the token before any or a slash past comments and non-null assertions', () => {
  const source = [
    'const m = new Map<',
    '  string,',
    '  // value is untyped.',
    '  any',
    '>();',
    'const n = total! / (value as any) / 2;',
    'const k = total /* units */ / (value as any) / 2;',
    'const ok = !/any/.test(s) && s !== "" && o./* c */any;',
  ].join('\n');
  expect(explicitAnyPositions(source)).toEqual([
    { line: 4, column: 3 },
    { line: 6, column: 30 },
    { line: 7, column: 41 },
  ]);
});
