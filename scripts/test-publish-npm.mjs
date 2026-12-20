// Exercise release validation and publication decisions without publishing.
// Fixture packs are real tarballs and npm installs them in an empty directory;
// the registry lookup and publication commands are stubs.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkRelease } from './check-release.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const NPM = `#!/bin/sh
echo "npm $*" >> "$LOG"
case "$1" in
  install) exec "$REAL_NPM" "$@" --offline ;;
  view)
    if [ -n "$REGISTRY_FAILURE" ]; then echo '{"error":{"code":"E401"}}'; exit 1; fi
    grep -qxF "$2" "$PUBLISHED" && printf '"%s"\\n' "\${2##*@}" && exit 0
    echo '{"error":{"code":"E404"}}'; exit 1 ;;
  publish) [ -n "$FAIL" ] && case "$2" in *"$FAIL"*) exit 1 ;; esac; exit 0 ;;
esac
`;
const PNPM = `#!/bin/sh
echo "pnpm $*" >> "$LOG"
name=$(basename "$PWD")
tar -czf "$3/$name.tgz" -C "$PACKAGES/$name" package
echo "$3/$name.tgz"
`;

function publicPackage(name, dependencies = {}) {
  return {
    name: `@retainer/${name}`,
    version: '1.0.0',
    license: 'MIT',
    repository: {
      url: 'git+https://github.com/Tamloot-cc/Retainer.git',
      directory: `packages/${name}`,
    },
    dependencies,
    type: 'module',
    main: './index.js',
    ...(name === 'cli' ? { bin: { retainer: './index.js' } } : {}),
    ...(name === 'mcp' ? { bin: { 'retainer-mcp': './index.js' } } : {}),
  };
}
const workspace = {
  cli: publicPackage('cli', { '@retainer/sdk': 'workspace:*', '@retainer/shared': 'workspace:*' }),
  sdk: publicPackage('sdk', {
    '@retainer/shared': 'workspace:*',
    '@retainer/extension': 'workspace:*',
  }),
  extension: publicPackage('extension', { '@retainer/shared': 'workspace:*' }),
  mcp: publicPackage('mcp'),
  shared: publicPackage('shared'),
  server: { name: '@retainer/server', version: '2.0.0', private: true },
  worker: { name: '@retainer/worker', version: '2.0.0', private: true },
};

function fixture(packages, version = '1.0.0') {
  const root = mkdtempSync(join(tmpdir(), 'retainer-release-'));
  for (const [dir, pkg] of Object.entries(packages)) {
    mkdirSync(join(root, 'packages', dir), { recursive: true });
    writeFileSync(join(root, 'packages', dir, 'package.json'), JSON.stringify(pkg));
  }
  writeFileSync(join(root, 'CHANGELOG.npm.md'), `# npm\n\n## ${version}\n`);
  writeFileSync(join(root, 'CHANGELOG.md'), '# Server\n\n## 2.0.0\n');
  return root;
}
function withFixture(packages, run) {
  const root = fixture(packages, packages.cli.version);
  try {
    run(pathToFileURL(`${root}/`), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('each tag validates only its own distribution and changelog', () => {
  withFixture(workspace, (root, path) => {
    assert.deepEqual(checkRelease(root, 'npm-v1.0.0'), { kind: 'npm', npm_version: '1.0.0' });
    assert.deepEqual(checkRelease(root, 'refs/tags/v2.0.0'), {
      kind: 'server',
      server_version: '2.0.0',
    });
    assert.deepEqual(checkRelease(root), {
      kind: 'both',
      npm_version: '1.0.0',
      server_version: '2.0.0',
    });
    rmSync(join(path, 'CHANGELOG.md'));
    assert.equal(checkRelease(root, 'npm-v1.0.0').kind, 'npm');
    assert.throws(() => checkRelease(root, 'v2.0.0'));
  });
});

test('workflow routes each tag to its own publisher and manual runs to both dry runs', () => {
  const workflow = readFileSync(join(REPO, '.github/workflows/release.yml'), 'utf8');
  const job = (name) => workflow.split(`\n  ${name}:\n`)[1].split(/\n {2}[a-z-]+:\n/)[0];
  assert.match(workflow, /tags: \["v\*", "npm-v\*"\]/);
  assert.match(workflow, /DRY_RUN: \$\{\{ github.event_name != 'push' \}\}/);
  assert.match(job('check'), /if \[ "\$GITHUB_EVENT_NAME" = push \]/);
  assert.match(
    job('npm-pack'),
    /if: needs.check.outputs.kind == 'npm' \|\| needs.check.outputs.kind == 'both'/,
  );
  assert.match(job('npm-smoke'), /needs: npm-pack/);
  assert.match(job('npm-smoke'), /node scripts\/publish-npm.mjs --smoke/);
  assert.match(job('npm'), /needs: \[npm-pack, npm-smoke\]/);
  assert.match(job('npm'), /if: github.event_name == 'push'/);
  assert.match(job('npm'), /node scripts\/publish-npm.mjs --publish/);
  assert.match(job('npm'), /artifact-ids: \$\{\{ needs.npm-pack.outputs.artifact-id \}\}/);
  assert.match(job('npm-smoke'), /artifact-ids: \$\{\{ needs.npm-pack.outputs.artifact-id \}\}/);
  assert.doesNotMatch(job('npm-pack'), /id-token: write/);
  assert.doesNotMatch(job('npm-smoke'), /id-token: write/);
  assert.doesNotMatch(job('npm'), /pnpm install|pnpm build|--smoke/);
  assert.match(
    job('docker'),
    /if: needs.check.outputs.kind == 'server' \|\| needs.check.outputs.kind == 'both'/,
  );
  assert.match(job('docker'), /push: \$\{\{ env.DRY_RUN != 'true' \}\}/);
  assert.match(job('github-release'), /needs: \[check, docker\]/);
  assert.match(
    job('github-release'),
    /if: github.event_name == 'push' && needs.check.outputs.kind == 'server'/,
  );
});

test('rejects invalid and mismatched tags, package versions and publisher metadata', () => {
  withFixture(workspace, (root, path) => {
    for (const tag of [
      '1.0.0',
      'npm-1.0.0',
      'v01.0.0',
      'npm-v1.0.0-01',
      'v1.0.0-',
      'v1.0.0+metadata',
    ])
      assert.throws(() => checkRelease(root, tag), /invalid release tag/);
    for (const tag of ['v1.0.0', 'npm-v2.0.0'])
      assert.throws(() => checkRelease(root, tag), /expected/);
    writeFileSync(join(path, 'CHANGELOG.npm.md'), '# Missing section\n');
    assert.throws(() => checkRelease(root, 'npm-v1.0.0'), /CHANGELOG.npm.md has no/);
    assert.equal(checkRelease(root, 'v2.0.0').kind, 'server');
  });
  for (const broken of [
    { ...workspace, cli: { ...workspace.cli, private: true } },
    { ...workspace, server: { ...workspace.server, private: false } },
    { ...workspace, cli: { ...workspace.cli, license: 'AGPL-3.0-only' } },
    { ...workspace, cli: { ...workspace.cli, repository: { url: 'wrong' } } },
    { ...workspace, cli: { ...workspace.cli, dependencies: { '@retainer/sdk': '^1.0.0' } } },
    {
      ...workspace,
      cli: { ...workspace.cli, dependencies: { '@retainer/server': 'workspace:*' } },
    },
    { ...workspace, shared: { ...workspace.shared, version: '99.0.0' } },
  ]) {
    withFixture(broken, (root) => assert.throws(() => checkRelease(root, 'npm-v1.0.0')));
  }
});

function publish(
  packages,
  { published = [], args = [], fail, badPack, registryFailure, tamper } = {},
) {
  const root = fixture(packages, packages.cli.version);
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    for (const [name, body] of [
      ['npm', NPM],
      ['pnpm', PNPM],
    ]) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    const realNpm = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
    for (const [dir, pkg] of Object.entries(packages)) {
      if (pkg.private) continue;
      const path = join(root, 'packs', dir, 'package');
      mkdirSync(path, { recursive: true });
      const dependencies = Object.fromEntries(
        Object.keys(pkg.dependencies).map((name) => [
          name,
          badPack === dir ? '0.0.0' : pkg.version,
        ]),
      );
      writeFileSync(join(path, 'package.json'), JSON.stringify({ ...pkg, dependencies }));
      writeFileSync(
        join(path, 'index.js'),
        pkg.bin ? '#!/usr/bin/env node\n' : 'export class RetainerClient {}\n',
      );
      chmodSync(join(path, 'index.js'), 0o755);
    }
    writeFileSync(join(root, 'published'), published.map((id) => `${id}\n`).join(''));
    writeFileSync(join(root, 'log'), '');
    const invoke = (args) =>
      spawnSync(process.execPath, [join(REPO, 'scripts/publish-npm.mjs'), ...args], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RETAINER_PUBLISH_ROOT: root,
          REAL_NPM: realNpm,
          PACKAGES: join(root, 'packs'),
          LOG: join(root, 'log'),
          PUBLISHED: join(root, 'published'),
          FAIL: fail ?? '',
          REGISTRY_FAILURE: registryFailure ?? '',
        },
        encoding: 'utf8',
      });
    const artifact = join(root, 'artifact');
    let result;
    let publishCalls = [];
    if (args.includes('--dry-run')) {
      result = invoke(args);
    } else {
      result = invoke(['--pack', artifact]);
      if (result.status === 0) result = invoke(['--smoke', artifact]);
      if (result.status === 0) {
        if (tamper) appendFileSync(join(artifact, 'sdk.tgz'), 'changed');
        const before = readFileSync(join(root, 'log'), 'utf8');
        const publication = invoke(['--publish', artifact]);
        publishCalls = readFileSync(join(root, 'log'), 'utf8')
          .slice(before.length)
          .trim()
          .split('\n')
          .filter(Boolean);
        result = { ...publication, stdout: result.stdout + publication.stdout };
      }
    }
    const calls = readFileSync(join(root, 'log'), 'utf8').trim().split('\n').filter(Boolean);
    const publishes = calls
      .filter((call) => call.startsWith('npm publish'))
      .map((call) => call.split(' ')[2].split('/').pop());
    const packs = calls.filter((call) => call.startsWith('pnpm pack'));
    return { ...result, calls, publishes, packs, publishCalls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const packOrder = ['shared.tgz', 'extension.tgz', 'sdk.tgz', 'cli.tgz', 'mcp.tgz'];

test('packs all public packages, smoke installs and publishes dependencies first', () => {
  const result = publish(workspace);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.publishes, packOrder);
  assert.equal(result.packs.length, 5);
  assert.match(result.stdout, /Clean tarball install, SDK import and both binaries passed/);
  assert.ok(
    result.calls.findIndex((call) => call.startsWith('npm install')) <
      result.calls.findIndex((call) => call.startsWith('npm publish')),
  );
  assert.ok(
    result.calls
      .filter((call) => call.startsWith('npm publish'))
      .every((call) => / --access public --ignore-scripts$/.test(call)),
  );
});

test('publisher revalidates immutable artifact and never runs npm install or pnpm', () => {
  const result = publish(workspace);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.publishCalls.every((call) => /^npm (view|publish) /.test(call)));
  const tampered = publish(workspace, { tamper: true });
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /checksum mismatch: sdk.tgz/);
  assert.deepEqual(tampered.publishes, []);
});

test('packs and checks even versions already on npm, skips them on publication retries', () => {
  const result = publish(workspace, {
    published: ['@retainer/shared@1.0.0', '@retainer/sdk@1.0.0'],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.packs.length, 5);
  assert.deepEqual(result.publishes, ['extension.tgz', 'cli.tgz', 'mcp.tgz']);
  assert.match(result.stdout, /@retainer\/shared@1\.0\.0 is already on npm; skipped\./);
});

test('prerelease validation and publication use next', () => {
  const prerelease = Object.fromEntries(
    Object.entries(workspace).map(([dir, pkg]) => [
      dir,
      pkg.private ? pkg : { ...pkg, version: '2.0.0-rc.1' },
    ]),
  );
  withFixture(prerelease, (root) =>
    assert.equal(checkRelease(root, 'npm-v2.0.0-rc.1').npm_version, '2.0.0-rc.1'),
  );
  const result = publish(prerelease);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.calls
      .filter((call) => call.startsWith('npm publish'))
      .every((call) => / --tag next$/.test(call)),
  );
});

test('dry run packs and smoke installs without calling any publisher', () => {
  const result = publish(workspace, { args: ['--dry-run'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.packs.length, 5);
  assert.deepEqual(result.publishes, []);
  assert.match(result.stdout, /All 5 packages packed and checked \(dry run\)/);
});

test('a failed publish stops before its dependents; registry errors stop publication', () => {
  const result = publish(workspace, { fail: 'sdk' });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.publishes, ['shared.tgz', 'extension.tgz', 'sdk.tgz']);
  const failure = publish(workspace, { registryFailure: '1' });
  assert.notEqual(failure.status, 0);
  assert.deepEqual(failure.publishes, []);
});

test('rejects incorrect packed dependency versions before publishing anything', () => {
  const result = publish(workspace, { badPack: 'cli' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /packed @retainer\/cli has incorrect dependencies version/);
  assert.deepEqual(result.publishes, []);
});
