// Builds the package that /design-sync publishes: an entry that re-exports the
// reusable pieces of packages/web/src/ui, their types, a short doc for each and
// the app's compiled stylesheet. The app's source is only read.
//
// Run from the repo root: node .design-sync/build.mjs
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'packages/web');
const ui = join(web, 'src/ui');
const pkg = join(root, '.design-sync/pkg');
const dist = join(pkg, 'dist');
const docs = join(pkg, 'docs');

/** What is published, by the group it is listed under and the file it lives in. */
const COMPONENTS = {
  Actions: {
    index: ['Button', 'BadgedButton', 'ActionGroup'],
    layout: ['CopyButton', 'TextButton'],
  },
  Forms: {
    index: ['Input', 'Textarea', 'FormField'],
    choice: ['Checkbox', 'Radio', 'Switch'],
    picker: ['SelectMenu', 'OptionList', 'Segmented'],
    'month-picker': ['MonthPicker'],
    popover: ['Form'],
    'settings-section': ['SettingsSelect'],
  },
  Overlays: {
    index: ['Dialog'],
    sheet: ['Sheet'],
    'bottom-sheet': ['BottomSheet'],
    popover: [
      'Popover',
      'PanelHeader',
      'PanelBody',
      'PanelFooter',
      'MenuList',
      'MenuLabel',
      'MenuItem',
    ],
    command: [
      'CommandDialog',
      'Command',
      'CommandInput',
      'CommandList',
      'CommandGroup',
      'CommandItem',
    ],
    tooltip: ['Tooltip', 'InfoHint'],
  },
  Menus: {
    menu: ['Menu', 'MenuAction', 'MenuChoices', 'MenuChoice', 'MenuHeading', 'MenuSeparator'],
  },
  Display: {
    core: ['Badge', 'CategoryTag', 'Kbd', 'ShortcutKeys'],
    identity: ['RecordAvatar', 'IdentityTag', 'ColorDot', 'ObjectIcon'],
    layout: ['Code', 'Check', 'CodeBlock'],
    markdown: ['Markdown'],
  },
  Feedback: {
    index: ['Notice', 'Loading', 'Empty'],
  },
  Lists: {
    index: ['Table', 'Tr', 'Td'],
    layout: ['Timeline', 'TimelineItem'],
    entry: ['EntryList', 'Entry', 'EntryIcon', 'EntryText', 'EntryQuote'],
    property: ['PropertyList', 'Property', 'Section'],
  },
  Layout: {
    index: ['Stack', 'Row', 'Panel', 'Tabs', 'Muted'],
    layout: ['SplitView', 'NavList', 'NavItem', 'EntityHeader', 'CardGrid', 'Disclosure'],
    'settings-section': ['SettingsSection'],
  },
  Chat: {
    message: ['Message', 'MessageContent', 'MessageFooter', 'Bubble'],
    trace: [
      'Trace',
      'TraceLine',
      'TraceIcon',
      'TraceTitle',
      'TraceDescription',
      'TraceCollapsible',
      'TraceCollapsibleTrigger',
      'TraceCollapsibleContent',
    ],
  },
  Brand: {
    brand: ['BrandMark'],
    'logo-mark': ['LogoMark'],
  },
};

/** Icons the components take as props, offered to designs as `Icons.<Name>`. */
const ICONS = `ArrowDown ArrowLeft ArrowRight ArrowUpRight Archive AtSign Bell Bot Building2
  Calendar CalendarDays Check ChevronDown ChevronLeft ChevronRight ChevronUp Circle CircleAlert
  CircleCheck Clock Code Copy Database Download Ellipsis ExternalLink Eye FileText Filter Folder
  Globe Hash History Inbox Info Link ListChecks ListFilter Lock Mail MapPin MessageSquare Mic
  Paperclip Pencil Phone Play Plus RefreshCw Search Send Settings Shield Sparkles Square Star
  Table Tag Trash2 TriangleAlert Upload User UserPlus Users Video Workflow X Zap`.split(/\s+/);

const byFile = new Map();
for (const [group, files] of Object.entries(COMPONENTS)) {
  for (const [file, names] of Object.entries(files)) {
    const source = [`${file}.tsx`, `${file}.ts`].find((f) => existsSync(join(ui, f)));
    if (!source) throw new Error(`No ui/${file}.tsx`);
    const entry = byFile.get(source) ?? [];
    byFile.set(source, entry);
    for (const name of names) entry.push({ name, group });
  }
}

rmSync(dist, { recursive: true, force: true });
rmSync(docs, { recursive: true, force: true });
mkdirSync(join(dist, 'fonts'), { recursive: true });
mkdirSync(docs, { recursive: true });

// Types and CSS tooling resolve their imports from the web app's dependencies.
const modules = join(pkg, 'node_modules');
if (!existsSync(modules)) symlinkSync(relative(pkg, join(web, 'node_modules')), modules);

const reexports = (specifier) =>
  [...byFile]
    .map(([file, entries]) => {
      const names = entries.map((e) => e.name).join(', ');
      return `export { ${names} } from '${specifier(file)}';`;
    })
    .join('\n');

// The JavaScript entry points at the sources; the converter's esbuild compiles them.
writeFileSync(join(dist, 'index.js'), `${reexports((file) => relative(dist, join(ui, file)))}\n`);
writeFileSync(
  join(dist, 'icons.js'),
  `import { ${ICONS.join(', ')} } from 'lucide-react';\nexport const Icons = { ${ICONS.join(', ')} };\n`,
);

execFileSync(join(root, 'node_modules/.bin/tsc'), ['-p', join(pkg, 'tsconfig.json')], {
  cwd: root,
  stdio: 'inherit',
});
writeFileSync(
  join(dist, 'types/index.d.ts'),
  `${reexports((file) => `./ui/${file.replace(/\.tsx?$/, '.js')}`)}\n`,
);

/** The comment written above `export function <name>` or `export const <name>`. */
function comment(source, name) {
  const at = source.search(new RegExp(`^export (function|const) ${name}\\b`, 'm'));
  if (at < 0) return '';
  const before = source.slice(0, at).trimEnd();
  if (!before.endsWith('*/')) return '';
  return before
    .slice(before.lastIndexOf('/**') + 3, -2)
    .split('\n')
    .map((line) => line.replace(/^\s*\* ?/, ''))
    .join('\n')
    .trim();
}

for (const [file, entries] of byFile) {
  const source = readFileSync(join(ui, file), 'utf8');
  for (const { name, group } of entries) {
    const about = comment(source, name) || `\`${name}\` from the Retainer web app.`;
    writeFileSync(
      join(docs, `${name}.md`),
      `---\ncategory: ${group}\n---\n\n${about}\n\nUse it as \`window.RetainerUI.${name}\`.\n`,
    );
  }
}

execFileSync(join(modules, '.bin/vite'), ['build', '--config', join(pkg, 'vite.config.mjs')], {
  cwd: pkg,
  stdio: 'inherit',
});
let css = readFileSync(join(dist, 'css/styles.css'), 'utf8');
for (const weight of [400, 500, 600]) {
  const font = `inter-latin-${weight}.woff2`;
  copyFileSync(join(web, 'public/fonts', font), join(dist, 'fonts', font));
}
css = css.replaceAll(/url\((["']?)\/fonts\//g, 'url($1./fonts/');
writeFileSync(join(dist, 'styles.css'), css);
rmSync(join(dist, 'css'), { recursive: true });

const count = [...byFile.values()].reduce((sum, entries) => sum + entries.length, 0);
console.log(`Built ${count} components into ${relative(root, dist)}`);
