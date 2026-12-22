import { PAGE_LIMITS } from '@retainer/shared';
import { AppError } from '../errors.js';
import { unstorable } from './parameters.js';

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

// Each pattern stops at the next angle bracket or quote, so it reads the source once.
const CHECKS: [RegExp, string][] = [
  [
    /<base[\s/>]/i,
    'Remove the <base> element: Retainer sets its own, and forms and fetch("submit") depend on it.',
  ],
  [
    /<(?:script|img|source|video|audio|track|embed|object|input)(?=\s)[^<>]*?[\s"'](?:src|srcset|data|poster)\s*=\s*(?:["']\s*)?(?!data:|blob:|["'\s>])/i,
    'A script, image or media file is loaded from an address and will not load. Put it inline, with images as data URLs.',
  ],
  [
    /<link(?=\s)[^<>]*?[\s"']href\s*=\s*(?:["']\s*)?(?!data:|["'\s>])/i,
    'A stylesheet, font or icon is linked from an address and will not load. Put it inline.',
  ],
  [
    /@import\s|url\(\s*["']?\s*(?:https?:)?\/\//i,
    'The CSS loads a file from another address, which will not load. Embed it as a data URL.',
  ],
  [/<i?frame[\s>]/i, 'Frames do not load in a page.'],
  [
    /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\.cookie\b/,
    'Browser storage and cookies are blocked in a page and throw an error.',
  ],
];

/** What the page's isolation will break, for its author. Advice, not a security check. */
export function sourceWarnings(html: string): string[] {
  return CHECKS.filter(([pattern]) => pattern.test(html)).map(([, warning]) => warning);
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
      const short = /^-?>/.exec(html.slice(at + 4, at + 6));
      const end = short ? null : /--!?>/g;
      if (end) end.lastIndex = at + 4;
      const close = end?.exec(html);
      if (!short && !close) return 0;
      at = short ? at + 4 + short[0].length : (end?.lastIndex ?? 0);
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
