import assert from 'node:assert/strict';
import test from 'node:test';
import { lintSource } from './i18n-lint.mjs';

for (const jsx of [
  '<p>Retry</p>',
  '<p>{"Retry"}</p>',
  '<p>{failed ? "Retry" : `Loading`}</p>',
  '<button title="Retry" />',
  '<input placeholder="Search" />',
  '<img alt="A cat" />',
  '<Panel failure="Loading failed" />',
  '<Td mobileLabel="Name" />',
  '<Sheet eyebrow="Field" />',
  '<Tooltip content="Read only" />',
  '<RunSection label="Output" />',
  '<RunSection preview="No results" />',
  '<button aria-label={failed && "Retry"} />',
  '<button aria-description={label ?? "Retry"} />',
  `<button aria-valuetext={\`Retry \${count}\`} />`,
  `<button aria-label={\`\${failed ? "Retry" : "Save"}\`} />`,
]) {
  test(`rejects ${jsx}`, () => assert.ok(lintSource(jsx, 'fixture.tsx').length));
}

test('accepts macros and aliases, technical props, dynamic text and nested translated children', () => {
  assert.deepEqual(
    lintSource(
      `
    import { Trans as Tx, useLingui as useTranslation } from '@lingui/react/macro';
    function Example() {
      const { t: tr } = useTranslation();
      return <Tx>Retry <button id="retry" name="retry" aria-controls="panel" className="button" aria-label={tr\`Retry\`}>now</button></Tx>;
    }
  `,
      'fixture.tsx',
    ),
    [],
  );
});
test('still checks nested accessible props inside Trans', () => {
  assert.equal(
    lintSource(
      `import { Trans as Tx } from '@lingui/react/macro'; <Tx><button aria-label="Retry">Retry</button></Tx>`,
      'fixture.tsx',
    ).length,
    1,
  );
});
test('a local component named Trans does not translate children', () => {
  assert.equal(lintSource('<Trans>Retry</Trans>', 'fixture.tsx').length, 1);
});
test('requires a reason for a suppression', () => {
  assert.ok(lintSource('// i18n-lint-ignore\n<p>Retry</p>', 'fixture.tsx').length);
  assert.deepEqual(
    lintSource('// i18n-lint-ignore: technical term\n<p>Retry</p>', 'fixture.tsx'),
    [],
  );
});

test('rejects a suppression that hides nothing', () => {
  assert.equal(
    lintSource('// i18n-lint-ignore: technical term\n<p>{label}</p>', 'fixture.tsx').length,
    1,
  );
});

test('accepts the product name without a suppression', () => {
  assert.deepEqual(lintSource('<span>Retainer</span>', 'fixture.tsx'), []);
});

test('allows punctuation and nonlinguistic separators in visible text', () => {
  assert.deepEqual(lintSource('<span>— · →</span>', 'fixture.tsx'), []);
});
