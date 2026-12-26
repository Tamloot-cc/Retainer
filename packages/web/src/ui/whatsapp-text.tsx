import type { ReactNode } from 'react';
import { textDirection } from './direction.js';

/** WhatsApp's own formatting: *bold*, _italic_, ~strikethrough~, `code`, lists and quotes. */
type Style = 'bold' | 'italic' | 'strike' | 'code';
type Run = string | { style: Style; runs: Run[] };
type Block =
  | { kind: 'code'; text: string }
  | { kind: 'line' | 'quote'; runs: Run[] }
  | { kind: 'item'; marker: string; runs: Run[] };

const STYLES: Record<string, Style> = { '*': 'bold', _: 'italic', '~': 'strike' };
// A mark counts only around whole words, so 2*3*4 and snake_case_names stay as written.
const INLINE =
  /`([^`\n]+)`|(?<![\p{L}\p{N}])([*_~])(?!\s)((?:(?!\2)[^\n])+?)(?<!\s)\2(?![\p{L}\p{N}])/gu;

function runs(text: string): Run[] {
  const out: Run[] = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    const [all, code, mark = '', inner = ''] = match;
    if (match.index > end) out.push(text.slice(end, match.index));
    const style = STYLES[mark];
    if (code !== undefined) out.push({ style: 'code', runs: [code] });
    else if (style) out.push({ style, runs: runs(inner) });
    end = match.index + all.length;
  }
  if (end < text.length) out.push(text.slice(end));
  return out;
}

function line(text: string): Block {
  const item = /^\s*([-*]|\d{1,3}\.) (.+)$/.exec(text);
  if (item?.[1] && item[2])
    return { kind: 'item', marker: /\d/.test(item[1]) ? item[1] : '•', runs: runs(item[2]) };
  const quote = /^> ?(.+)$/.exec(text);
  if (quote?.[1]) return { kind: 'quote', runs: runs(quote[1]) };
  return { kind: 'line', runs: runs(text) };
}

function blocks(text: string): Block[] {
  // Every second part is between triple backticks.
  return text.split(/```([\s\S]+?)```/).flatMap((part, i, parts): Block[] => {
    if (i % 2) return [{ kind: 'code', text: part.replace(/^\n|\n$/g, '') }];
    // A code block has its own lines, so the breaks around it add none.
    const lines = part.split('\n');
    if (i > 0 && !lines[0]) lines.shift();
    if (i < parts.length - 1 && !lines.at(-1)) lines.pop();
    return lines.map(line);
  });
}

const words = (run: Run): string => (typeof run === 'string' ? run : run.runs.map(words).join(''));

const plain = (list: Block[]) =>
  list
    .map((block) => (block.kind === 'code' ? block.text : block.runs.map(words).join('')))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The words of a message on one line, without its formatting marks. */
export const whatsAppPlain = (text: string) => plain(blocks(text));

function styled(list: Run[]): ReactNode[] {
  return list.map((run, i) => {
    if (typeof run === 'string') return run;
    const Tag = ({ bold: 'strong', italic: 'em', strike: 's', code: 'code' } as const)[run.style];
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a sent message never reorder.
      <Tag key={i} className={run.style === 'bold' ? 'font-semibold' : undefined}>
        {styled(run.runs)}
      </Tag>
    );
  });
}

/** A message as WhatsApp shows it, reading the way its own language does. */
export function WhatsAppText({ children }: { children: string }) {
  const parts = blocks(children);
  return (
    <div dir={textDirection(plain(parts))} className="wrap-anywhere">
      {parts.map((block, i) => {
        // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a sent message never reorder.
        const key = i;
        if (block.kind === 'code')
          return (
            <pre key={key} className="whitespace-pre-wrap font-mono text-[13px]">
              {block.text}
            </pre>
          );
        if (block.kind === 'item')
          return (
            <p key={key} className="flex gap-1.5">
              <span className="shrink-0">{block.marker}</span>
              <span className="min-w-0">{styled(block.runs)}</span>
            </p>
          );
        return (
          <p
            key={key}
            className={
              block.kind === 'quote'
                ? 'border-s-2 border-input ps-2.5 text-secondary-foreground'
                : 'min-h-5 whitespace-pre-wrap'
            }
          >
            {styled(block.runs)}
          </p>
        );
      })}
    </div>
  );
}
