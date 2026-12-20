---
name: retainer-release
description: Guide or carry out one or both Retainer core releases (npm packages including the CLI and SDK, or Docker image and GitHub release), plus the Homebrew formula or a macOS Companion release to the production update feed and Homebrew. Takes core, macos, or windows as the target. The Windows workflow is deferred.
argument-hint: "core [npm|server|both] | macos (Companion) | windows (deferred)"
---

# Release Retainer

Invoke as `$retainer-release core`, `$retainer-release macos`, or `$retainer-release windows`. Select one workflow. If the target is missing or ambiguous, ask which one the user wants.

For instructions, explain the selected workflow. For an authorized release, inspect the source, distribution channel, and Homebrew tap before editing version files. If a release is already in progress or one channel is behind, verify the published artifacts and resume the requested release from its first incomplete step. Keep any requested preparation-only boundary.

## Determine the bump

For a new release, use the target's live stable version and the commit that built it as the baseline. Fetch current refs and inspect the commits and diff from that baseline to the intended release commit. Use commit labels as clues and check the actual changes, including shared code and unscoped commits that affect what ships.

- **Major** for a breaking change to supported behavior or a public contract.
- **Minor** for a new backward-compatible feature.
- **Patch** for fixes or maintenance that affects the shipped package or installer.

Pick the highest applicable bump. If the release contents already match what's live, report that and check whether a distribution step is still pending. Apply an explicitly requested version or bump when compatible with the existing release state. State the previous version, proposed version, bump type, and the change that drove it before editing or publishing. Proceed with the authorized release without waiting for approval of the inferred bump.

The public tap is `Tamloot-cc/homebrew-retainer`. Use the versioned artifact and its SHA-256 in the package definition. Merge the tap update after the artifact is public and Homebrew can install it. Record the exact source commit in the tap update PR or commit message so future releases can find it. Report the live artifacts and verification results.

## core

1. Work in `~/Development/Retainer` (`Tamloot-cc/Retainer`). Read `docs/releasing.md` and `.github/workflows/release.yml`. Choose npm, server or both from the requested distribution. If the user asks for an overall core release, classify changes against each independent live version. For npm, get the stable version from `npm view @retainer/cli@latest version` and identify its source through `npm-v<version>` (or the historical combined `v<version>`) and npm provenance. For the server, identify the latest stable GitHub release and verify the matching container image and source tag.
2. For npm, bump the five public packages together, prepare `CHANGELOG.npm.md`, run `pnpm release:check npm-v<version>` and `pnpm build && node scripts/publish-npm.mjs --dry-run`. Verify compatibility against the actual deployed server revision as described in the release runbook, including any capability-dependent operation. Before the first split npm tag, verify all five packages' trust settings. For the server, update the private distribution packages together, prepare `CHANGELOG.md` and refresh the treg catalog snapshot (see the runbook). Run `pnpm release:check v<version>` and the server's Docker checks. Merge the release changes to main.
3. Check each version and changelog at the exact merged commit. Push only the authorized distribution's tag (`npm-v<version>` or `v<version>`), or both tags for a coordinated release. Manual dispatch of **Release** checks both distributions without publishing. A tag push runs CI and its own publisher. Verify all five npm versions, provenance and a clean registry install for npm, or verify the Docker image and GitHub release for the server. npm versions are immutable. Retry a partial publication with the same workflow and tag after resolving its failure. The publisher packs and tests all five versions before skipping those already on npm.
4. For a stable npm release, get the URL with `npm view @retainer/cli@<version> dist.tarball`. Download that exact tarball with HTTP error checking and compute its SHA-256 with `shasum -a 256`. Update `url` and `sha256` in `Formula/retainer.rb`. Prereleases use npm's `next` tag and leave the stable formula at its current version.
5. On a clean test machine, run `brew install --build-from-source tamloot-cc/retainer/retainer` and `brew test tamloot-cc/retainer/retainer`. If an npm-installed `retainer` already owns the executable path, use an isolated test setup or test the installed keg directly with `retainer --help` from its `bin` directory. Verify the formula on the tap's default branch after publishing.

## macos

1. Work in `~/Development/retainer-companion` (`Tamloot-cc/retainer-companion`). Read `docs/mac-distribution.md` and `.github/workflows/prepare-mac-release.yml`. Read the live version from the production `latest-mac.yml` feed in step 3. Match it to the source commit recorded in the production build or tap release record. The initial `1.0.0` production build came from `98ab1e589fef0d0634d418efd1b127287094c179`. Classify changes that affect the Mac app or its distribution. Bump the app version and lockfile, for example with `npm version <version> --no-git-tag-version`, and merge to `main`. Keep the production bundle identifier and Developer ID signing team consistent.
2. Dispatch **Prepare macOS release** on `main` with `channel=production`. Verify the run built the intended commit, then download and unpack the production artifact. This workflow builds, signs, notarizes, and smoke-tests the package. If CI signing is unavailable, use the same `npm run release:mac` on an Apple silicon Mac with the established signing identity and notarization profile. Use `RETAINER_MAC_CHANNEL=production` and `RETAINER_MAC_UPDATE_URL=https://downloads.tamloot.cc/retainer/mac/`. Read the runbook for credentials and verification settings.
3. Read the current production version from `https://downloads.tamloot.cc/retainer/mac/latest-mac.yml` and use it as the expected previous version. On an authorized Apple silicon Mac with the AWS profile, `RETAINER_MAC_TEAM_ID`, and `RETAINER_MAC_CLOUDFRONT_ID` set, run:

   ```sh
   npm run publish:mac -- verify /absolute/path/to/mac-production-<version>
   npm run publish:mac -- production /absolute/path/to/mac-production-<version> --from <live-version>
   ```

   Replace the placeholders before running the commands. Use `--from none` only for the initial publication. If the public feed and origin disagree, or the publisher reports an unexpected previous version, check the live state before retrying. Keep the exact notarized artifacts for retries. The publisher verifies the versioned DMG, update ZIP, and blockmap on the CDN and publishes the updater manifest last.
4. After the release is publicly downloadable, update `version` and `sha256` in `Casks/retainer-companion.rb` using the production `retainer-companion-<version>-arm64.dmg`. Test `brew install --cask tamloot-cc/retainer/retainer-companion` into an isolated app directory if a copy is already installed, and verify the installed version and Gatekeeper acceptance. Verify an in-app update from a prior release when an isolated older installation is available. Report a fresh-install check and an in-app upgrade check separately. Verify the cask on the tap's default branch after publishing.

## windows

Report that the Windows release workflow is deferred. End the Windows path before opening a release or changing any distribution state.
