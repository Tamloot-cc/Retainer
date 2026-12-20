# Releasing

Retainer has two independently versioned distributions. The five MIT packages
share one npm version. The server and the private distribution packages
(agent, runner, voice, web) share another version.

| Tag | Artifacts |
| --- | --- |
| `npm-vX.Y.Z` | `@retainer/shared`, `@retainer/extension`, `@retainer/sdk`, `@retainer/mcp` (`retainer-mcp`), `@retainer/cli` (`retainer`) |
| `vX.Y.Z` | `ghcr.io/tamloot-cc/retainer:<version>` (server, workers, web app, `retainer-ops`) and GitHub release |

Both tags run `.github/workflows/release.yml`. Its version check validates the
tag's distribution and matching changelog. It also verifies the exact public
package set, MIT licenses, repository provenance metadata and public package
`workspace:*` dependency declarations. The npm publisher checks the packed
versions and tests a clean consumer install before publishing. A coordinated
release uses both tags on the same commit.

Hosted deployment still follows merges to main and CI. Neither tag starts it.
Compatibility with hosted Retainer depends on the API deployed there, not on
matching either distribution's version. See
[independent releases](specs/independent-releases.md).

## One-time setup

1. Create the `retainer` organization on npmjs.com (the `@retainer` scope).
2. npm only lets a package trust a publisher once the package exists, so
   publish each new package's first version by hand (below).
3. Make each package trust the release workflow. No npm token is stored in
   GitHub. The GitHub-hosted npm job signs in with its OIDC token.

   ```sh
   npm trust github @retainer/<package> --repo Tamloot-cc/Retainer --file release.yml --allow-publish
   ```

   Before the first `npm-v*` tag and whenever the publishing configuration
   changes, check all five relationships using an authorized npm owner
   account. Confirm the GitHub repository is Tamloot-cc/Retainer, the
   workflow is release.yml, and direct publishing is allowed for each.

   ```sh
   for package in shared extension sdk mcp cli; do
     npm trust list "@retainer/$package"
   done
   ```

   The split keeps the existing workflow file, npm job, GitHub-hosted runner
   and OIDC identity. Resolve any missing or inaccessible trust setting before
   tagging. Prior successful publication gives historical evidence only.
4. After the first image push, make the `retainer` package on GitHub
   Container Registry public if the image should be pullable without login.

## Prepare an npm release

1. Derive the public package version from the changes to this group since the
   last published npm release. A breaking change in any of the five packages
   bumps the group's major version. Update their five `package.json` versions
   together and leave their internal dependencies as `workspace:*`.
2. Add a `## <version>` section to `CHANGELOG.npm.md`.
3. Check locally and merge the release changes to main.

   ```sh
   release_tag="npm-v$(node -p 'require("./packages/cli/package.json").version')"
   pnpm release:check "$release_tag"
   pnpm build && node scripts/publish-npm.mjs --dry-run
   ```

4. Verify against the actual API revision in the intended deployment. For
   hosted Retainer, identify the live product commit from the hosted
   deployment evidence and exercise compatibility using credentials for a
   test workspace. Check the previous supported server as well when the
   public package contract changes. A newly dependent CLI command or SDK
   operation needs its endpoint deployed first. Use the relevant capability
   signal or targeted feature probe and verify both absence and support.
   Preserve authorization, missing-resource, network and server error behavior.
5. Verify all five npm trusted-publishing relationships as above. From the
   merged release commit on main, verify the tag and publish it.

   ```sh
   release_tag="npm-v$(node -p 'require("./packages/cli/package.json").version')"
   pnpm release:check "$release_tag" &&
     git tag "$release_tag" HEAD &&
     git push origin "refs/tags/$release_tag"
   ```

6. Check the npm workflow's result. Verify the intended versions and
   provenance of all five packages, and install them from the registry into
   an empty project. Import the SDK and run both binaries.

The workflow packs all five together, checks their internal dependency
versions and uploads an immutable artifact. A separate job smoke-tests that
artifact outside the workspace. Neither job has OIDC publishing permission.
The GitHub-hosted npm job downloads the original artifact, rechecks checksums
and manifests, and publishes dependencies first without executing package
code. A partial publication can be retried using the same tag.
Versions already on npm are skipped only after the pack and install checks.
npm versions are immutable. A pre-release uses npm's `next` dist-tag.

## Prepare a server release

1. Derive the version from changes to the server distribution. Update
   `packages/{server,web,agent,runner,voice}/package.json`.
2. Add a `## <version>` section to `CHANGELOG.md`.
3. Refresh the treg extension's catalog snapshot, which reads only its public
   catalog.

   ```sh
   node scripts/snapshot-treg-catalog.mjs > /tmp/treg-plans.jsonl
   ```

   It rewrites `packages/runner/src/treg-catalog.json` and prints each
   route's provider plan. Check the plans against the fixed route settings in
   `packages/runner/src/treg-routes.ts` (`docs/specs/extensions-treg.md` §5).
   Change the settings if a ceiling now skips most providers or a new
   provider requires exclusion. Commit the refreshed snapshot with the
   release changes. A route treg dropped or changed fails the script. Fix
   the route list first.
4. Check locally and merge the release changes to main.

   ```sh
   release_tag="v$(node -p 'require("./packages/server/package.json").version')"
   pnpm release:check "$release_tag"
   docker build -f docker/Dockerfile .
   ```

5. From the merged release commit on main, verify the tag and publish it.

   ```sh
   release_tag="v$(node -p 'require("./packages/server/package.json").version')"
   pnpm release:check "$release_tag" &&
     git tag "$release_tag" HEAD &&
     git push origin "refs/tags/$release_tag"
   ```

6. Verify the exact version image in GHCR and the GitHub release.

The server workflow runs CI, builds and publishes the image to GHCR
(`<version>`, `<major>.<minor>` and `latest`) and creates a GitHub release
from the matching server changelog section. A pre-release is marked as such
and stays off `latest`. npm publication is independent of these steps.

## Dry runs

Without a tag, `pnpm release:check` validates both groups using their own
versions. A manual run of the **Release** workflow from the Actions tab runs
CI, packs and installs all npm packages, and builds the multi-architecture
image. It publishes nothing even if manually run on a tag ref.

## Publish a new package by hand

A package's first version has to come from a person, because npm won't let a
package that doesn't exist yet trust a workflow. Do this for each new package,
then set up trusted publishing for it (one-time setup, step 3).

```sh
pnpm build
cd packages/<package> && pnpm pack --pack-destination /tmp/retainer-npm
npm publish /tmp/retainer-npm/retainer-<package>-<version>.tgz --access public --provenance=false --auth-type=web
```

Run it in a terminal, without an agent. npm opens a browser to confirm with
your security key, and the link expires within minutes. Ticking "do not
challenge for the next 5 minutes" covers the rest of a batch. Provenance only
works from CI, hence `--provenance=false`.
