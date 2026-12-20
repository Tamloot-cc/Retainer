# Independent extension compatibility and npm releases

Implements [Retainer #276](https://github.com/Tamloot-cc/Retainer/issues/276).
This updates the compatibility rules in [Extensions §13](extensions.md) and
the [release procedure](../releasing.md).

## Decision

Give the extension runtime a contract number. Keep the five public npm
packages on one version, separate from the server distribution. Neither number
determines which HTTP endpoints are live.

For example, a breaking SDK rename can take npm from 5.0.0 to 6.0.0 while
the server stays at 5.0.0. Later, a server release can move to 6.0.0 while an
installation stays on the same contract 1 artifact. Neither change requires
an admin to move that installation. Today even the 5.0.0 bump needed a
[bridge build](https://github.com/Tamloot-cc/Retainer/pull/450) and a
[wait for upgrades](https://github.com/Tamloot-cc/Retainer/pull/451).

## Extension contract

Contract 1 guarantees the current runner invocation and result formats,
errors and retry semantics, broker methods and payloads, delivery of settings,
bindings and credentials, actor and permission enforcement, and lifecycle
hooks including cleanup. Inventory the concrete methods and fixtures alongside
the contract tests. Keep existing wire protocol versions and manifest format
versions. Neither alone describes all these behaviors.

A host may add optional behavior while continuing to serve contract 1.
Removing or changing a guarantee, or building an extension that requires an
operation absent from contract 1 hosts, requires a new contract. The number
is an exact identifier. Support for 2 never implies support for 1. Do not
build a second implementation until a real change requires it.

New first-party manifests declare `runtimeContract: 1`. Exactly one of
`runtimeContract`, `serverRange` and `serverVersions` is required. Reject
ambiguous declarations and invalid numbers. Keep absent fields absent when
parsing legacy manifests so their canonical bytes and digests stay stable.
The contract participates in the normal manifest hash. Keep the existing
extension artifact version and immutable executable identity rules.

Ship the following additional metadata in `packages/server/package.json`.
The digest below stands for a full lowercase SHA-256 digest.

```json
{
  "extensionRuntimeContracts": [1],
  "extensionRetainedContracts": { "<reviewed legacy manifest digest>": 1 }
}
```

The first array lists implemented contracts. The map certifies a legacy
artifact once against a contract. Each entry needs review evidence from the
exact artifact, including its runner and a real Postgres dispatch. Never
infer membership from a registration, a similar release or a past exception.
Keep `extensionServerCompatibility` for exact server exceptions.

### Admission

Apply the first matching row. Selection means eligible for the existing
install and upgrade rules, including automatic upgrades.

| Manifest and candidate | Run existing references | Select |
| --- | --- | --- |
| Declared contract is supported | Yes | Yes |
| Declared contract is unsupported | No | No |
| Legacy range or exact list matches the server | Yes | Yes |
| Other legacy manifest with a supported reviewed mapping or matching exact exception | Yes | No |
| Anything else | No | No |

Invalid metadata fails validation. Missing contract metadata on an old
package means no contract support. A digest exception cannot override an
explicit contract. Compatibility never substitutes for a valid executable,
matching hashes, authorization, or the stricter manifest checks for new
installs. Only selectable releases compete for newest. A retained-only
release can still run cleanup.

Use this decision for cloud retention, candidate inspection, runtime catalog
lookup, dispatch and selection. Cloud inspects data without executing candidate
code. Test both evaluators against the same input and expected outcomes.
Compare runnable digests with the existing owner inventory, including disabled
installations, in-flight transitions and live cleanup references. For a
blocked reference report the registration, release, digest, reference kind
and reason (missing artifact, unsupported contract, or unmatched legacy
declaration). Distinguish missing executable proof from incompatibility.
The current operator returns only digest and count per reference. PR 1
joins those to available descriptors and reports unknown details explicitly.
PR 2 adds optional registration, version and counts by reference kind to
the operator response, preserving the existing fields. Return no workspace
identities, settings or secrets.

Compatibility evaluation writes nothing to installations. Preserve the
artifact, grants, actor, settings, bindings and holds. An actual upgrade still
uses [the current access model](extensions-simple-access.md). Automatic
adoption continues where allowed, missing inputs and conflicts can hold a
release, explicit rollback stays held, and new destinations on other objects
still require an admin decision.

### Rollout and retirement

1. Deploy the cloud reader first. Verify an existing package produces the
   same runnable inventory. Before switching builders, inventory the live
   digests and test the legacy artifacts that need continued coverage.
   Leave unproven releases under their existing rules. Keep the server
   version unchanged during this transition.
2. Package the new reader and new manifests together. Inspect the actual
   candidate archive and its retained executables before activation. Never
   attach contract-only manifests to an old reader. Exercise a held legacy
   installation and a new install, then repeat with only the server version
   changed. No bridge publication or new approval is required for that bump.
3. Before adoption, rollback can restore the previous matched server and
   catalog after checking references. Once a contract-only digest is in use,
   roll back only to a build that understands and carries every live digest.
   Otherwise roll forward with the compatible reader. Keep the cloud reader
   while any such build remains deployable.
4. Support a contract while any dispatch or cleanup reference requires it.
   Proposed minimum notice is 90 days after a replacement and migration
   instructions are available. Publish an end date, list affected releases
   and owners, provide a tested upgrade or adapter, and repeat inventory
   before removal. Extend support if references remain. Never clear a hold
   or discard cleanup to pass preflight.

## npm and server releases

Keep `.github/workflows/release.yml` and its trusted publisher identity.
Use two explicit tag paths. Manual dispatch remains a non-publishing dry run.

| Tag | Version source | Outputs |
| --- | --- | --- |
| `npm-vX.Y.Z` | All five public packages | npm only |
| `vX.Y.Z` | Server and private distribution packages | Docker image and GitHub release only |

Keep shared, extension, SDK, MCP and CLI together. Validate the exact public
package set, MIT license, repository and matching versions. Keep
`workspace:*` links and dependency-first publication. Check packed dependencies
resolve to the intended public versions. A breaking change to any public
package bumps the group major. Use `CHANGELOG.md` for server releases and
`CHANGELOG.npm.md` for public packages starting at the split. Preserve old
entries and tags. A coordinated release uses both tags on the same commit.

Tagging never triggers hosted deployment. Merging product changes to main
still follows the existing hosted CI and deployment path, including changes
to shared code. A client-only tag can publish against an already deployed API
without waiting for a new server version. Verify compatibility against the
actual deployed revision, not the candidate's workspace server.

For new endpoint dependencies, ship the endpoint first. Use an existing
feature signal such as job or automation capabilities where applicable.
Otherwise add a narrow feature probe before the dependent operation. A known
absence yields a typed SDK unsupported-feature error and an actionable CLI
message with a nonzero exit. Preserve permission, missing resource, network
and server errors. Never infer feature support from matching version numbers
or turn arbitrary 404s into capability failures. Test the previous supported
server and the first supporting server. No global negotiation service.

## Implementation plan · two PRs

### PR 1 — retainer-cloud · accept contract-aware candidate metadata

- Extend `infra/aws/package-preflight.mjs` and its shared `runnableBy` path
  used by `publish-release.mjs`. Validate metadata from both the checkout and
  packaged server. Preserve the archive, descriptor and executable checks.
  Carry rejection reasons through the inventory comparison.
- Add table-driven fixtures covering every admission row, malformed inputs,
  missing metadata, changed digests, disabled installs and cleanup-only pins.
  Exercise retention and inspection of a built archive. Verify old archives
  and an unsupported candidate with a live reference.
- Merge first. Rehearse against the current product and a synthetic contract
  archive. Require identical legacy results and a named blocker for the
  unsupported fixture before enabling product changes.

### PR 2 — Retainer · enable contract 1 and split release tags

Two independently testable commits in one product PR keep the rollout to
two repositories and two PRs.

1. Update `packages/extension`, runner manifest builders, artifact scripts,
   server version metadata, `ExtensionCatalog` and operator diagnostics.
   Replace the reviewed first-party server range with contract 1. Keep legacy
   parsing. Extend the read-only inventory in
   `packages/server/src/operator/extension-releases.ts` as described above. Include reviewed mappings and the contract inventory. Mirror PR 1's
   fixtures and run both evaluators against the same generated catalog in
   the cross-repo rehearsal. Public CI must run without private repo access.
2. Split `scripts/check-release.mjs` and workflow job conditions by tag.
   Remove npm from the server release job's dependencies. Keep OIDC on the
   GitHub-hosted npm job, prereleases on `next` and safe retries after partial
   publication. Check all five trust settings before the first tag. Update
   release instructions, changelogs, extension spec and dry-run examples.

**Merge checks**

- Run a real runner and Postgres before and after a server-only version bump.
  Verify the same held digest dispatches with unchanged settings, bindings
  and permissions, including a denied operation. Verify cleanup, automatic
  upgrade eligibility, retained-only exclusion and rejection of unsupported
  dispatch. Run the Docker suite and rehearse the candidate with PR 1.
- Test both tags, invalid and mismatched tags, manual dry runs, prereleases
  and partial retries. Pack all five even when their versions already exist.
  Install tarballs outside the workspace with no local links, import the SDK
  and smoke-test both binaries. Exercise supported and missing capabilities
  against real server builds. Verify each tag skips the other publisher.
- After merge, verify hosted preflight and representative dispatch. At the
  next authorized releases, verify npm provenance and clean registry install,
  and separately verify the image and GitHub release. Neither PR requires
  publishing a throwaway version.

## Contract 1 inventory and review evidence

The wire protocol is defined by `packages/extension/src/protocol.ts`:

- Invocation: protocol 1, immutable release and function IDs, installation and
  run IDs, attempt, input, deadline, API origin, run token, binding plan,
  optional tool key, model token and resumed agent result. The webhook
  verification envelope and result use their existing version.
- Result: succeeded, retry or failed, stable error codes, bounded retry delay
  and output, optional provider cleanup incidents and agent wait. The
  executor checks the output against the function's schema and fences results
  by generation and lease. Transient failures retry under the existing queue
  limits and idempotency keys.
- Lifecycle: install/upgrade/re-enable, configure, connect, disconnect,
  uninstall, scheduled and change-triggered jobs, tools, record buttons,
  verifier, source scans and recovery. Setup, transitions, cleanup deadlines,
  and release pins are admitted under the same catalog resolution.
- Approved configuration: `extension` (redacted settings), `extensionBindings`
  and the invocation binding plan, `extensionSecret`, `setExtensionSecret`,
  `extensionOAuthClient`, `saveExtensionSuggestions`. Run credentials bind the
  reviewed actor, granted scopes, uses, function, installation, generation,
  connection and lease. Secret admission also checks the function declaration.
- Host data and broker methods exercised by first-party runners (SDK method
  names identify the HTTP request and payload definitions in
  `packages/sdk/src/index.ts`):
  - Core reads/writes: `me`, `schema`, `record`, `queryRecords`, `createRecord`,
    `change`, `extensionMappedWrite`, `extensionKv`, `extensionCheckpoint`.
  - Source lifecycle: `sourceConnection`, `verifySource`, `sourceItem`,
    `reserveSourceItems`, `prepareSourceItem`, `beginSourceScan`,
    `sourceSyncStatus`, `sourceRecoveryItems`, `syncSourceEvent`,
    `syncSourceTasks`, `markSourceUnavailable`.
  - Webhooks/files: `prepareExtensionWebhook`, `bindExtensionWebhook`,
    `extensionWebhooks`, `retireExtensionWebhook`, `createFileIntent`,
    `finalizeFile`.
  - Gmail: `prepareGmailMessage`, `appendGmailMessage`, `gmailImportWindow`,
    `gmailTarget`, `composeGmail`, `releaseGmailConnection`.
  - Calendar: `registerMemberCalendar`, `reportCalendarSources`,
    `calendarSources`, `beginCalendarObservation`, `completeCalendarObservation`,
    `syncCalendarCopies`, `calendarGuestEmails`, `ownCalendarCopy`.
  - Model proxy, agent task staging and resumption, and job runtime/check
    envelopes retain their own existing protocol and authorization.
- Contract fixtures: `scripts/fixtures/extension-compatibility-vectors.json`
  mirrors the cloud reader's admission vectors. The real Postgres
  `extension-contract.test.ts` exercises pinned and declared releases,
  approvals, denied administration, dispatch, cleanup and selection before and
  after changing the candidate server version. The Docker extension suite
  runs the reviewed first-party artifact through an isolated Node 24 runner.
  Existing provider integration tests exercise the concrete host payloads,
  settings, credentials, lifecycle and failure behavior.

The first reviewed retained mapping is Treg 1.0.776, manifest digest
`697e0da411552da1f75997ce1d3b25eaafbc024aefc22fb015ded0623ac14dba`.
The deployed catalog's exact manifest is in
`scripts/fixtures/retained-treg-manifest.json`. The qualified hosted runner
version 52 has AWS CodeSha256
`I365A9CEnDe6NL2uECbCLJHgM9l7UmOivBjCyzxdEzg=`. The archived ZIP was
downloaded, verified against that checksum and run locally using Node 24.
Its embedded release digest matches the manifest. The integration test invoked
the actual retained executable against real Postgres through the executor on
5.0.0 and a 6.0.0 candidate (only the server compatibility version changed),
including setup and the offline tool catalog, with identical output and release
identity. The generic fixture verifies non-empty settings and bindings, a
denied operation and cleanup. To repeat the exact Treg dispatch, extract the
verified artifact preserving symlinks and set `RETAINER_RETAINED_TREG_RUNNER`
to its `dist/index.js` and `RETAINER_CONTRACT_NODE` to a Node 24 binary
when running the test.

The remaining live legacy manifests match 5.0.0. Their ranges and existing
exact exceptions remain in force until reviewed against the contract. A
future server bump outside those ranges must satisfy preflight for whichever
references are still live.
