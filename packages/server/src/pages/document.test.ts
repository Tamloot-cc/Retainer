import { describe, expect, it } from 'vitest';
import { checkSource, renderDocument, sourcePart, sourceWarnings } from './document.js';

const render = (html: string, data: Record<string, unknown> = {}) =>
  renderDocument(html, { base: '/r/HANDLE/', data });

describe('renderDocument', () => {
  it.each([
    ['<!doctype html><p>a', '<!doctype html>'],
    ['\uFEFF<!DOCTYPE html>\n<p>a', '<!DOCTYPE html>'],
    [' <!-- note --> <!doctype html><p>a', ' <!-- note --> <!doctype html>'],
    ['<!--> <!doctype html><p>a', '<!--> <!doctype html>'],
    ['<p>no doctype', ''],
    ['<!-- never closed <!doctype html>', ''],
    // An abruptly closed comment does not hide the script after it.
    ['<!--><script>first()</script>--><!doctype html>', ''],
  ])('puts the base first, after the prologue of %j', (html, before) => {
    expect(render(html).startsWith(`${before}<base href="/r/HANDLE/"><script>`)).toBe(true);
  });

  it('reads a hostile prologue once', () => {
    const html = '<!-- x -->'.repeat(50_000);
    const started = performance.now();
    render(html);
    sourceWarnings(html);
    sourceWarnings('<script '.repeat(60_000));
    sourceWarnings(`<img ${' '.repeat(400_000)}`);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('cannot be closed or escaped by a value', () => {
    const data = {
      name: '</script><script>alert(1)</script><!--',
      quote: `"'\\\u2028\u2029&amp;`,
      __proto__x: 1,
    };
    const html = render('<!doctype html>', data);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    const literal = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)/.exec(html)?.[1] ?? '';
    expect(JSON.parse(JSON.parse(literal))).toEqual(data);
  });
});

it('refuses sources that cannot be served', () => {
  expect(() => checkSource('  \n')).toThrow('empty');
  expect(() => checkSource('a\0b')).toThrow('NUL');
  expect(() => checkSource('א'.repeat(256 * 1024 + 1))).toThrow('at most 524288');
  expect(() => checkSource('א'.repeat(256 * 1024))).not.toThrow();
});

it('warns about what isolation breaks, and nothing in a self-contained page', () => {
  for (const html of [
    '<base href="https://x.test/">',
    '<script src="https://cdn.test/a.js"></script>',
    '<img alt="logo" src=logo.png>',
    '<link rel="stylesheet" href="//cdn.test/a.css">',
    '<style>@import "a.css";</style>',
    '<style>a{background:url(https://x.test/a.png)}</style>',
    '<iframe src="data:text/html,a"></iframe>',
    '<script>localStorage.setItem("a", 1)</script>',
  ])
    expect(sourceWarnings(html), html).toHaveLength(1);
  expect(
    sourceWarnings(
      '<img data-src="x" src="data:image/png;base64,AA"><a href="https://x.test">x</a>' +
        '<style>a{fill:url(#g)}</style><script>submit()</script>',
    ),
  ).toEqual([]);
});

it('knows the page’s own files, and names what is missing', () => {
  const html =
    '<link rel="stylesheet" href="look.css"><img src="./logo.png"><script src="a.js"></script>' +
    '<style>@import "more.css"; b{background:url("bg.png")}</style>';
  expect(sourceWarnings(html, ['look.css', 'logo.png', 'a.js', 'more.css', 'bg.png'])).toEqual([]);
  const [warning, ...rest] = sourceWarnings(html, ['look.css', 'a.js']);
  expect(rest).toEqual([]);
  expect(warning).toContain('will not load: ./logo.png, more.css, bg.png.');
});

it.each([1, 2, 3])('reads a source to its end in parts of %i, keeping characters whole', (size) => {
  const html = 'a😀😀b';
  let read = '';
  let offset: number | null = 0;
  for (let part = 0; offset !== null && part < 10; part++) {
    const { html: text, nextOffset } = sourcePart(html, offset, size);
    expect(Buffer.from(text).toString()).toBe(text);
    read += text;
    offset = nextOffset;
  }
  expect(read).toBe(html);
});
