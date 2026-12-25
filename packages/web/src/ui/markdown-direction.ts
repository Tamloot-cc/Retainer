import { isAddress, textDirection } from './direction.js';

type Direction = ReturnType<typeof textDirection>;
type Node = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
};

const BLOCKS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote']);
const LISTS = new Set(['ul', 'ol', 'table']);
/** What ends a run of inline text in a list item or cell. */
const BREAKS = new Set([...BLOCKS, ...LISTS, 'pre', 'input', 'section', 'hr']);

const isCode = ({ tagName }: Node) => tagName === 'code' || tagName === 'pre';

function words(node: Node): string {
  if (isCode(node)) return ' ';
  return node.value ?? (node.children ?? []).map(words).join('');
}

/** Text that reads the other way than its list or table keeps its place, but reads its own way. */
function isolateRuns(node: Node, base: Direction) {
  const children: Node[] = [];
  let run: Node[] = [];
  const flush = () => {
    const dir = textDirection(run.map(words).join(''), base);
    if (dir && dir !== base)
      children.push({ type: 'element', tagName: 'bdi', properties: { dir }, children: run });
    else children.push(...run);
    run = [];
  };
  for (const child of node.children ?? []) {
    if (child.tagName && BREAKS.has(child.tagName)) {
      flush();
      if (child.tagName === 'p') isolateRuns(child, base);
      children.push(child);
    } else run.push(child);
  }
  flush();
  node.children = children;
}

function visit(node: Node, base: Direction, inList: boolean) {
  for (const child of node.children ?? []) {
    const { tagName } = child;
    if (!tagName) continue;
    // Isolated, so punctuation after a linked address stays with the sentence around it.
    if (tagName === 'a' && isAddress(words(child)))
      child.properties = { ...child.properties, dir: 'ltr' };
    let next = base;
    if (LISTS.has(tagName) ? !inList : BLOCKS.has(tagName) && !inList) {
      next = textDirection(words(child), base) ?? base;
      if (next) child.properties = { ...child.properties, dir: next };
    }
    // Before going deeper, so lists nested in an item are still visited.
    if (tagName === 'li' || tagName === 'td' || tagName === 'th') isolateRuns(child, next);
    if (!isCode(child)) visit(child, next, inList || LISTS.has(tagName));
  }
}

/**
 * Gives each block of rendered Markdown its direction. A list or table has one direction for all of
 * it, so its markers and columns line up on the side it starts from.
 */
export function rehypeDirection({ base }: { base: Direction }) {
  return (tree: Node) => visit(tree, base, false);
}

/** The direction of a whole Markdown text, leaving out its code. */
export function markdownDirection(text: string): Direction {
  return textDirection(
    text.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1|$(?![\s\S]))|`[^`\n]*`/gm, ' '),
  );
}
