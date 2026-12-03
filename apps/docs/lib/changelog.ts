import type { Root } from 'mdast';

type VFile = { data: Record<string, unknown> };

// Reads each changelog entry's structure once, when it compiles: whether the day has
// anything to highlight (exported as `quiet`), and how many items each <More> folds.
export function remarkChangelog() {
  return (tree: Root, file: VFile) => {
    let notable = false;
    for (const node of tree.children) {
      if (node.type !== 'mdxJsxFlowElement') continue;
      if (node.name === 'Highlight' || node.name === 'HeadsUp') notable = true;
      if (node.name !== 'More') continue;
      const count = node.children.reduce(
        (sum, child) => sum + (child.type === 'list' ? child.children.length : 0),
        0,
      );
      node.attributes.push({ type: 'mdxJsxAttribute', name: 'count', value: String(count) });
    }
    file.data.quiet = !notable;
  };
}
