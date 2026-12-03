import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Root, RootContent } from 'mdast';
import { remarkChangelog } from './changelog.ts';

const item = { type: 'listItem' as const, children: [] };
const list = (items: number) =>
  ({ type: 'list', children: Array.from({ length: items }, () => item) }) satisfies RootContent;
const element = (name: string, children: RootContent[] = []) =>
  ({ type: 'mdxJsxFlowElement', name, attributes: [], children }) as unknown as RootContent;

function run(children: RootContent[]) {
  const tree: Root = { type: 'root', children };
  const file = { data: {} as Record<string, unknown> };
  remarkChangelog()(tree, file);
  return { tree, quiet: file.data.quiet };
}

test('a day with only folded changes is quiet', () => {
  assert.equal(run([element('More', [list(2)])]).quiet, true);
  assert.equal(run([element('Highlight'), element('More', [list(1)])]).quiet, false);
  assert.equal(run([element('HeadsUp')]).quiet, false);
});

test('More is told how many items it folds, counting only list items', () => {
  const paragraph = { type: 'paragraph', children: [{ type: 'text', value: 'note' }] };
  const { tree } = run([element('More', [list(3), paragraph as RootContent, list(2)])]);
  const more = tree.children[0] as unknown as { attributes: { name: string; value: string }[] };
  assert.deepEqual(more.attributes, [{ type: 'mdxJsxAttribute', name: 'count', value: '5' }]);
});
