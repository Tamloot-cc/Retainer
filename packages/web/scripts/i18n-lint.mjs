import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';
import { groupFor, productionFiles, webRoot } from './catalog-groups.mjs';

// Add covered files as each group finishes its migration.
const coveredByGroup = {
  shell: [
    'src/accounts/account-errors.tsx',
    'src/accounts/authorization-errors.tsx',
    'src/accounts/approval-card.tsx',
    'src/accounts/cli-approval.tsx',
    'src/accounts/oauth.tsx',
    'src/accounts/format.ts',
    'src/accounts/memory.tsx',
    'src/accounts/settings.tsx',
    'src/accounts/settings-navigation.tsx',
    'src/accounts/settings-dialog.tsx',
    'src/accounts/settings-errors.tsx',
    'src/accounts/simple-sidebar.tsx',
    'src/accounts/time-zone.tsx',
    'src/accounts/whatsapp.tsx',
    'src/accounts/language.tsx',
    'src/accounts/your-account.tsx',
    'src/accounts/connections.tsx',
    'src/accounts/screens.tsx',
    'src/accounts/workspace-template.tsx',
    'src/accounts/onboarding.tsx',
    'src/accounts/platform-admin.tsx',
    'src/auth/sign-in.tsx',
    'src/main.tsx',
    'src/routes/route-loading.tsx',
    'src/routes/command.tsx',
    'src/routes/developer.tsx',
    'src/routes/briefing/briefing.tsx',
  ],
  conversations: ['src/routes/recordings/list.tsx', 'src/routes/recordings/panel.tsx'],
  shared: [
    'src/ui/key-language.tsx',
    'src/ui/sign-in-frame.tsx',
    'src/ui/command.tsx',
    'src/ui/shell.tsx',
    'src/ui/view-level.ts',
    'src/ui/theme.ts',
    'src/ui/shortcuts.tsx',
    'src/ui/home-navigation.tsx',
    'src/ui/index.tsx',
    'src/ui/section-nav.tsx',
    'src/api/maintenance.tsx',
  ],
};
const visibleProps = new Set([
  'title',
  'placeholder',
  'alt',
  'aria-label',
  'aria-description',
  'aria-valuetext',
  'label',
  'description',
  'tooltip',
  'emptyText',
]);

export function lintSource(source, file) {
  const ast = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
  const failures = [];
  const translatedElements = new Set();
  const translationTags = new Set();
  const hooks = new Set();
  const suppressions = new Set();

  for (const comment of ast.comments ?? []) {
    if (!comment.value.includes('i18n-lint-ignore')) continue;
    const reason = /i18n-lint-ignore:\s*(\S.*)/.exec(comment.value.trim())?.[1];
    if (!reason || comment.loc.start.line !== comment.loc.end.line) {
      failures.push(
        `${file}:${comment.loc.start.line}: i18n-lint-ignore requires a single-line reason`,
      );
    } else {
      const line = source.split('\n')[comment.loc.start.line - 1];
      const prefix = line.slice(0, comment.loc.start.column);
      const suffix = line.slice(comment.loc.end.column);
      const standalone =
        !prefix.trim().replace(/\{$/, '').trim() && !suffix.trim().replace(/^\}/, '').trim();
      suppressions.add(comment.loc.end.line + (standalone ? 1 : 0));
    }
  }

  // Only named imports from the macro packages establish translation syntax.
  for (const node of ast.program.body) {
    if (
      node.type !== 'ImportDeclaration' ||
      !['@lingui/react/macro', '@lingui/core/macro'].includes(node.source.value)
    )
      continue;
    for (const specifier of node.specifiers) {
      if (specifier.type !== 'ImportSpecifier') continue;
      const name = specifier.imported.name ?? specifier.imported.value;
      if (['Trans', 'Plural', 'Select', 'SelectOrdinal'].includes(name))
        translatedElements.add(specifier.local.name);
      if (['t', 'msg', 'defineMessage'].includes(name)) translationTags.add(specifier.local.name);
      if (name === 'useLingui') hooks.add(specifier.local.name);
    }
  }

  function visit(node, visitor) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, visitor);
      return;
    }
    if (!node.type) return;
    visitor(node);
    for (const [key, value] of Object.entries(node)) {
      if (
        !['loc', 'comments', 'leadingComments', 'trailingComments', 'innerComments'].includes(key)
      )
        visit(value, visitor);
    }
  }

  visit(ast.program, (node) => {
    if (
      node.type !== 'VariableDeclarator' ||
      node.id.type !== 'ObjectPattern' ||
      node.init?.type !== 'CallExpression' ||
      !hooks.has(node.init.callee.name)
    )
      return;
    for (const property of node.id.properties) {
      if (
        property.type === 'ObjectProperty' &&
        property.key.name === 't' &&
        property.value.type === 'Identifier'
      )
        translationTags.add(property.value.name);
    }
  });

  function report(node, literal) {
    const line =
      node.loc.start.line +
      (node.type === 'JSXText' ? (literal.match(/^\s*/)?.[0].match(/\n/g)?.length ?? 0) : 0);
    if (!literal.trim() || suppressions.has(line)) return;
    failures.push(`${file}:${line}: unmarked visible literal ${JSON.stringify(literal.trim())}`);
  }

  // Follow the expressions whose result is rendered, not tests, keys or
  // arguments to formatting functions.
  function expression(node, translated = false) {
    if (!node) return;
    switch (node.type) {
      case 'JSXElement':
      case 'JSXFragment':
        jsx(node, translated);
        break;
      case 'StringLiteral':
        if (!translated) report(node, node.value);
        break;
      case 'TemplateLiteral':
        if (!translated) {
          report(node, node.quasis.map((q) => q.value.cooked ?? q.value.raw).join(''));
          for (const part of node.expressions) expression(part);
        }
        break;
      case 'TaggedTemplateExpression':
        if (!translationTags.has(node.tag.name)) expression(node.quasi, translated);
        break;
      case 'ConditionalExpression':
        expression(node.consequent, translated);
        expression(node.alternate, translated);
        break;
      case 'LogicalExpression':
        if (node.operator !== '&&') expression(node.left, translated);
        expression(node.right, translated);
        break;
      case 'BinaryExpression':
        if (node.operator === '+') {
          expression(node.left, translated);
          expression(node.right, translated);
        }
        break;
      case 'ArrayExpression':
        for (const item of node.elements) expression(item, translated);
        break;
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
      case 'TSNonNullExpression':
      case 'JSXExpressionContainer':
        expression(node.expression, translated);
        break;
    }
  }

  const inspected = new WeakSet();
  function jsx(node, inherited = false) {
    if (inspected.has(node)) return;
    inspected.add(node);
    const name = node.openingElement?.name;
    const translated = inherited || translatedElements.has(name?.name);
    for (const attr of node.openingElement?.attributes ?? []) {
      if (attr.type === 'JSXAttribute' && visibleProps.has(attr.name.name)) expression(attr.value);
    }
    for (const child of node.children) {
      if (child.type === 'JSXText') {
        if (!translated) report(child, child.value);
      } else {
        expression(child, translated);
      }
    }
  }

  visit(ast.program, (node) => {
    if (node.type === 'JSXElement' || node.type === 'JSXFragment') jsx(node);
  });
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.includes('--all')
    ? productionFiles().filter((file) => file.endsWith('.tsx'))
    : Object.entries(coveredByGroup).flatMap(([group, paths]) => {
        for (const file of paths) {
          if (groupFor(file) !== group) throw new Error(`${file} must be covered by its own group`);
        }
        return paths;
      });
  const failures = files.flatMap((file) =>
    lintSource(readFileSync(resolve(webRoot, file), 'utf8'), file),
  );
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  }
}
