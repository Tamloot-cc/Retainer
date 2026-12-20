#!/usr/bin/env node
// Each tag validates one independently versioned distribution. No tag validates
// both for a manual dry run. Used by release.yml and pnpm release:check [tag].
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const publicNames = ['shared', 'extension', 'sdk', 'mcp', 'cli'].map((name) => `@retainer/${name}`);
export const dependencyKinds = ['dependencies', 'optionalDependencies', 'peerDependencies'];
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*))*)?$/;

export function releasePackages(directory) {
  const packages = readdirSync(new URL('packages/', directory)).map((dir) => ({
    ...JSON.parse(readFileSync(new URL(`packages/${dir}/package.json`, directory), 'utf8')),
    dir,
  }));
  const npm = packages.filter((pkg) => !pkg.private);
  const server = packages.filter((pkg) => pkg.private);
  if (
    npm.length !== publicNames.length ||
    !publicNames.every((name) => npm.some((pkg) => pkg.name === name))
  ) {
    throw new Error(`expected exactly the public packages ${publicNames.join(', ')}`);
  }

  // npm rejects provenance if repository metadata disagrees with the workflow.
  for (const pkg of npm) {
    const repo = 'git+https://github.com/Tamloot-cc/Retainer.git';
    if (pkg.license !== 'MIT') throw new Error(`${pkg.name} must be MIT`);
    if (pkg.repository?.url !== repo || pkg.repository?.directory !== `packages/${pkg.dir}`)
      throw new Error(`${pkg.name} has incorrect repository metadata`);
    for (const kind of dependencyKinds) {
      for (const [name, range] of Object.entries(pkg[kind] ?? {})) {
        if (!name.startsWith('@retainer/') && !packages.some((other) => other.name === name))
          continue;
        if (!publicNames.includes(name) || range !== 'workspace:*')
          throw new Error(
            `${pkg.name} must reference public workspace dependency ${name} with workspace:*`,
          );
      }
    }
  }
  return { npm, server };
}

export function checkVersions(packages, version) {
  if (!versionPattern.test(version ?? '')) throw new Error(`not a semver version: ${version}`);
  for (const pkg of packages) {
    if (pkg.version !== version)
      throw new Error(`packages/${pkg.dir}/package.json is ${pkg.version}, expected ${version}`);
  }
}

export function checkRelease(directory, ref) {
  const groups = releasePackages(directory);
  let kind = 'both',
    taggedVersion;
  if (ref !== undefined) {
    const tag = /^(npm-v|v)(.+)$/.exec(ref.replace(/^refs\/tags\//, ''));
    if (!tag || !versionPattern.test(tag[2])) throw new Error(`invalid release tag: ${ref}`);
    kind = tag[1] === 'npm-v' ? 'npm' : 'server';
    taggedVersion = tag[2];
  }
  const outputs = { kind };
  for (const distribution of ['npm', 'server']) {
    if (kind !== 'both' && kind !== distribution) continue;
    const packages = groups[distribution];
    const anchor = packages.find(
      (pkg) => pkg.name === `@retainer/${distribution === 'npm' ? 'cli' : 'server'}`,
    );
    if (!anchor) throw new Error(`missing version source for ${distribution}`);
    const version = taggedVersion ?? anchor.version;
    checkVersions(packages, version);
    const changelog = distribution === 'npm' ? 'CHANGELOG.npm.md' : 'CHANGELOG.md';
    if (
      !readFileSync(new URL(changelog, directory), 'utf8')
        .split('\n')
        .some((line) => line.trimEnd() === `## ${version}`)
    ) {
      throw new Error(`${changelog} has no "## ${version}" section`);
    }
    outputs[`${distribution}_version`] = version;
  }
  return outputs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const outputs = checkRelease(root, process.argv[2]);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        Object.entries(outputs)
          .map(([key, value]) => `${key}=${value}\n`)
          .join(''),
      );
    console.log('Release check passed:', outputs);
  } catch (error) {
    console.error(`Release check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
