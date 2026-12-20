#!/usr/bin/env node
// Pack five public packages, smoke-test the immutable artifact in a separate
// job, then publish from that artifact without executing its code. Local
// --dry-run packs and smoke-tests in a temporary directory. Run pnpm build first.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkVersions, releasePackages } from './check-release.mjs';

const [mode, directory] = process.argv.slice(2);
// RETAINER_PUBLISH_ROOT points the script at a fixture repository in tests.
const root = process.env.RETAINER_PUBLISH_ROOT
  ? pathToFileURL(`${process.env.RETAINER_PUBLISH_ROOT}/`)
  : new URL('../', import.meta.url);
const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const { npm } = releasePackages(root);
const version = npm.find((pkg) => pkg.name === '@retainer/cli').version;
checkVersions(npm, version);

// Publish dependencies first. All internal runtime dependencies must refer to
// one of these five packages, including optional and peer dependencies.
const byName = new Map(npm.map((pkg) => [pkg.name, pkg]));
const pending = new Set();
const packages = [];
const dependencyKinds = ['dependencies', 'optionalDependencies', 'peerDependencies'];
const visit = (pkg) => {
  if (packages.includes(pkg)) return;
  if (pending.has(pkg.name)) throw new Error(`cyclic public package dependency: ${pkg.name}`);
  pending.add(pkg.name);
  for (const kind of dependencyKinds) {
    for (const dep of Object.keys(pkg[kind] ?? {})) {
      if (byName.has(dep)) visit(byName.get(dep));
    }
  }
  pending.delete(pkg.name);
  packages.push(pkg);
};
for (const pkg of npm) visit(pkg);

function published(id, version) {
  try {
    const result = JSON.parse(run('npm', ['view', id, 'version', '--json']));
    if (result !== version) throw new Error(`unexpected registry version for ${id}`);
    return true;
  } catch (error) {
    // A network or authentication failure is not evidence that publishing is safe.
    if (error.stdout && JSON.parse(error.stdout)?.error?.code === 'E404') return false;
    throw error;
  }
}

const filename = (pkg) => `${pkg.dir}.tgz`;
const checksum = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

function checkManifest(pkg, tarball) {
  const manifest = JSON.parse(run('tar', ['-xOf', tarball, 'package/package.json']));
  if (
    manifest.name !== pkg.name ||
    manifest.version !== pkg.version ||
    manifest.license !== pkg.license ||
    manifest.repository?.url !== pkg.repository.url ||
    manifest.repository?.directory !== pkg.repository.directory
  )
    throw new Error(`packed package identity changed: ${pkg.name}`);
  for (const kind of dependencyKinds) {
    for (const [name, range] of Object.entries(pkg[kind] ?? {})) {
      if (byName.has(name) && manifest[kind]?.[name] !== byName.get(name).version)
        throw new Error(`packed ${pkg.name} has incorrect ${kind} version for ${name}: ${range}`);
    }
  }
}

function pack(out) {
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length) throw new Error('pack directory must be empty');
  const checksums = {};
  for (const pkg of packages) {
    const cwd = fileURLToPath(new URL(`packages/${pkg.dir}/`, root));
    const created = run('pnpm', ['pack', '--pack-destination', out], cwd).trim().split('\n').pop();
    const name = filename(pkg);
    const tarball = join(out, name);
    if (created !== tarball) renameSync(created, tarball);
    checkManifest(pkg, tarball);
    checksums[name] = checksum(tarball);
  }
  writeFileSync(join(out, 'checksums.json'), JSON.stringify(checksums));
}

function readArtifact(out) {
  const checksums = JSON.parse(readFileSync(join(out, 'checksums.json'), 'utf8'));
  const files = readdirSync(out);
  if (files.length !== packages.length + 1 || Object.keys(checksums).length !== packages.length)
    throw new Error('unexpected files in npm release artifact');
  return packages.map((pkg) => {
    const name = filename(pkg);
    const tarball = join(out, name);
    if (!lstatSync(tarball).isFile() || checksum(tarball) !== checksums[name])
      throw new Error(`checksum mismatch: ${name}`);
    checkManifest(pkg, tarball);
    return { pkg, tarball };
  });
}

function smokeInstall(packed, out) {
  const cwd = join(out, 'consumer');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  // A new project outside the workspace prevents local links from satisfying
  // any Retainer dependency. All five archives are supplied together so the
  // install can test unpublished versions too.
  run(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      ...packed.map(({ tarball }) => tarball),
    ],
    cwd,
  );
  const lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8'));
  for (const { pkg, tarball } of packed) {
    const path = join(cwd, 'node_modules', pkg.name);
    const entry = lock.packages[`node_modules/${pkg.name}`];
    const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
    const installed = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    if (
      lstatSync(path).isSymbolicLink() ||
      installed.version !== pkg.version ||
      entry?.integrity !== integrity
    )
      throw new Error(`incorrect clean install of ${pkg.name}`);
  }
  run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import { RetainerClient } from "@retainer/sdk"; if (typeof RetainerClient !== "function") process.exit(1)',
    ],
    cwd,
  );
  for (const bin of ['retainer', 'retainer-mcp'])
    run(join(cwd, 'node_modules', '.bin', bin), ['--help'], cwd);
  console.log('Clean tarball install, SDK import and both binaries passed.');
}

function smoke(out) {
  const scratch = mkdtempSync(join(tmpdir(), 'retainer-npm-consumer-'));
  try {
    smokeInstall(readArtifact(out), scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function publish(out) {
  // Verify every tarball up front. The OIDC job does not install dependencies,
  // build packages, import the SDK or execute the binaries.
  for (const { pkg, tarball } of readArtifact(out)) {
    const id = `${pkg.name}@${pkg.version}`;
    if (published(id, pkg.version)) {
      console.log(`${id} is already on npm; skipped.`);
      continue;
    }
    const args = ['publish', tarball, '--access', 'public', '--ignore-scripts'];
    if (pkg.version.includes('-')) args.push('--tag', 'next');
    run('npm', args);
    console.log(`${id} published.`);
  }
}

if (mode === '--dry-run' && !directory) {
  const out = mkdtempSync(join(tmpdir(), 'retainer-npm-'));
  try {
    pack(out);
    smoke(out);
    console.log(`All ${packages.length} packages packed and checked (dry run).`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
} else if (directory && mode === '--pack') {
  pack(resolve(directory));
} else if (directory && mode === '--smoke') {
  smoke(resolve(directory));
} else if (directory && mode === '--publish') {
  publish(resolve(directory));
} else {
  throw new Error('use --dry-run or --pack, --smoke, --publish with an artifact directory');
}
