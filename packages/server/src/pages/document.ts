import { PAGE_LIMITS, type PageEdit } from '@retainer/shared';
import { AppError } from '../errors.js';
import { unstorable } from './text.js';

/** Refuses a source that cannot be stored or served. */
export function checkSource(html: string): void {
  const bytes = Buffer.byteLength(html);
  if (bytes > PAGE_LIMITS.htmlBytes)
    throw new AppError(
      413,
      'page_too_large',
      `the HTML is ${bytes} bytes; a page takes at most ${PAGE_LIMITS.htmlBytes}. Shrink embedded images first`,
      { bytes, limit: PAGE_LIMITS.htmlBytes },
    );
  if (!html.trim()) throw new AppError(422, 'invalid_page', 'the HTML is empty');
  if (unstorable(html))
    throw new AppError(
      422,
      'invalid_page',
      'the HTML holds a NUL character or broken Unicode; remove it',
    );
}

/** Applies replacements in order. Each must match exactly once where it is applied, or none is saved. */
export function applyEdits(html: string, edits: readonly PageEdit[]): string {
  let result = html;
  for (const [index, { oldText, newText }] of edits.entries()) {
    const at = result.indexOf(oldText);
    const again = at !== -1 && result.indexOf(oldText, at + 1) !== -1;
    if (at === -1 || again)
      throw new AppError(
        422,
        'page_edit_failed',
        `edit ${index + 1} of ${edits.length} ${
          again
            ? 'matches more than one place. Add the text around it to oldText'
            : 'matches nothing. Read the source again and copy oldText exactly'
        }. No edit was saved`,
        { edit: index, reason: again ? 'repeated' : 'missing', oldText: oldText.slice(0, 200) },
      );
    result = result.slice(0, at) + newText + result.slice(at + oldText.length);
  }
  return result;
}

/** One part of a source, never cutting a character in half. */
export function sourcePart(html: string, offset = 0, limit = html.length) {
  const boundary = (at: number) => (/[\udc00-\udfff]/.test(html[at] ?? '') ? at - 1 : at);
  const start = boundary(Math.min(offset, html.length));
  const cut = boundary(Math.min(start + limit, html.length));
  // A part always moves on, even when it has room for only half a character.
  const end = cut > start ? cut : Math.min(start + 2, html.length);
  return {
    html: html.slice(start, end),
    offset: start,
    nextOffset: end < html.length ? end : null,
    length: html.length,
  };
}

// Each pattern stops at the next angle bracket or quote, so it reads the source once.
const CHECKS: [RegExp, string][] = [
  [
    /<base[\s/>]/i,
    'Remove the <base> element: Retainer sets its own, and forms and fetch("submit") depend on it.',
  ],
  [/<i?frame[\s>]/i, 'Frames do not load in a page.'],
  [
    /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\.cookie\b/,
    'Browser storage and cookies are blocked in a page and throw an error.',
  ],
];

/** Where a page loads something from. Each match ends at the next quote, space or bracket. */
const LOADS = [
  /<(?:script|img|source|video|audio|track|embed|object|input)(?=\s)[^<>]*?[\s"'](?:src|srcset|data|poster)\s*=\s*(?:["']\s*)?([^"'\s<>]+)/gi,
  /<link(?=\s)[^<>]*?[\s"']href\s*=\s*(?:["']\s*)?([^"'\s<>]+)/gi,
  /@import\s+["']([^"'\s<>]+)/gi,
  /\burl\(\s*["']?\s*([^"'\s()<>]+)/gi,
];
/** Named in a warning at most, so a broken page does not answer with a wall of text. */
const NAMED = 5;

/** Addresses that load neither from the document itself nor from the page's files. */
function unloadable(html: string, files: readonly string[]): string[] {
  const own = new Set(files);
  const missing = new Set<string>();
  for (const pattern of LOADS)
    for (const [, address = ''] of html.matchAll(pattern))
      if (!/^(?:data:|blob:|#)/i.test(address) && !own.has(address.replace(/^\.\//, '')))
        missing.add(address.slice(0, 100));
  return [...missing];
}

/** What the page's isolation will break, for its author. Advice, not a security check. */
export function sourceWarnings(html: string, files: readonly string[] = []): string[] {
  const missing = unloadable(html, files);
  const more = missing.length - NAMED;
  return [
    ...CHECKS.filter(([pattern]) => pattern.test(html)).map(([, warning]) => warning),
    ...(missing.length
      ? [
          `These will not load: ${missing.slice(0, NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}. Add each as one of the page's files and use its plain name, such as logo.png, or put it inline.`,
        ]
      : []),
  ];
}

/**
 * Where the head starts: after a leading doctype, which must stay first or the
 * browser switches to quirks mode. Reads the prologue as the HTML parser does,
 * by hand: a pattern with nested comments could be made to backtrack for ever.
 */
function prologueEnd(html: string): number {
  let at = 0;
  for (;;) {
    while (/\s/.test(html[at] ?? '')) at++;
    if (html.startsWith('<!--', at)) {
      // `<!-->` and `<!--->` are whole comments.
      const end = /-?>|[\s\S]*?--!?>/y;
      end.lastIndex = at + 4;
      if (!end.test(html)) return 0;
      at = end.lastIndex;
    } else if (/^<!doctype/i.test(html.slice(at, at + 9))) {
      const close = html.indexOf('>', at);
      return close === -1 ? 0 : close + 1;
    } else return 0;
  }
}

/** JSON as a JavaScript string literal that no value can close or escape from. */
const inlineJson = (data: unknown) =>
  JSON.stringify(JSON.stringify(data)).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

/**
 * `#section` links would follow the injected base away from the page, so a
 * click on one scrolls the page instead.
 */
const FRAGMENT_LINKS = `addEventListener("click",function(e){if(e.defaultPrevented||e.button||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;var a=e.target.closest&&e.target.closest("a[href]"),h=a&&a.getAttribute("href");if(!h||h[0]!=="#")return;e.preventDefault();location.hash=h;var t;try{t=document.getElementById(decodeURIComponent(h.slice(1)))}catch(_){}if(t)t.scrollIntoView();else if(h==="#"||h==="#top")scrollTo(0,0)});`;

/** Preview only: tells the framing Retainer page what a scripted form would have saved. */
const REPORT_PREVIEW = `(function(){var f=window.fetch;window.fetch=function(){return f.apply(this,arguments).then(function(r){if(r.url===new URL("submit",document.baseURI).href)r.clone().json().then(function(b){parent.postMessage({type:"retainer:page-preview",ok:r.ok,answers:b.preview?b.preview.answers:null,error:b.error||null},"*")},function(){});return r})}})();`;

/**
 * The document a visitor receives: the author's HTML with Retainer's base and
 * data placed before anything the author wrote. The parser opens the head for
 * them, and still applies the author's own <html> attributes.
 */
export function renderDocument(
  html: string,
  options: { base: string; data: Record<string, unknown>; preview?: boolean },
): string {
  const source = html.replace(/^\uFEFF/, '');
  const at = prologueEnd(source);
  const script = `window.retainer={data:JSON.parse(${inlineJson(options.data)})};${FRAGMENT_LINKS}${options.preview ? REPORT_PREVIEW : ''}`;
  return `${source.slice(0, at)}<base href="${options.base}"><script>${script}</script>${source.slice(at)}`;
}
