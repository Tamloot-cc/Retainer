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

it('ignores any in comments, strings, templates, keys, properties and calls', () => {
  const source = [
    '// any here',
    '/* any */ const s = "any" + \'any\';',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: plan source text
    'const t = `any ${ { any: 1 }.any } any`;',
    'const o = { any: 2 }; o.any; list.any(); const anything = 1;',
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

it('tells a type any before a ternary colon from a property or binding named any', () => {
  const source = [
    'const res = ready ? result as any : null;',
    'const options: { any?: boolean; all: any } = {};',
    'const { any } = object; const { a, any: b = 1 } = object;',
    'function h({ any }: { any: boolean }, any2: string): void {}',
    'const any = 1; let n = object?.any; const pair: [string, any] = ["", 1];',
    'type T<A> = A extends any ? A : never;',
  ].join('\n');
  expect(explicitAnyPositions(source)).toEqual([
    { line: 1, column: 31 },
    { line: 2, column: 38 },
    { line: 5, column: 58 },
    { line: 6, column: 23 },
  ]);
});
