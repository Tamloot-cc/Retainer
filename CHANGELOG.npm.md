# npm package changelog

The public Retainer npm packages share one version independent of the server.
For releases through 5.0.0, see [CHANGELOG.md](CHANGELOG.md).

## 6.0.0

Needs a server with the matching features. The hosted service has them. On
an older server, the new commands and methods answer with that server's error.

### Breaking changes

- **One undo for everything.** `retainer automation undo` and
  `undoAutomationChange` in the SDK are replaced by `retainer undo <undo-id>`
  and `undo(id)`, which also take back changes to views and dashboards. Pass
  the `undo.id` of the change's result. The `AutomationUndoResult` type is
  replaced by `Undone`.
- **Elevation covers several workspaces.** `startElevation` takes
  `workspaceIds` instead of `workspaceId`, and answers with the open window
  when there is nothing to approve. `retainer elevate` takes `--minutes` only
  with `--dangerously-skip-permissions`. Other windows end after an hour
  without use, and after 8 hours at most.
- `deleteDashboard` returns what was deleted and its `undo` instead of nothing.

### Added

- **Pages.** `retainer page` and the SDK's page methods create, preview,
  publish and share an HTML page and read what visitors answer.
  `retainer guide pages` explains how to write one. A server without a Pages
  address answers `pages_not_configured`.
- **A login that acts for you.** With **Can act for me** on, a connected CLI
  makes the changes you ask for without a separate approval.
- **Views and dashboards.** Create, update and delete them with
  `retainer view` and `retainer dashboard`.
- **People in records.** `members`, `memberAssignments` and `assigned`, with
  `retainer members search`, `retainer members former` and `retainer assigned`.
- **Phone lines.** `retainer voice-agent numbers` and `retainer voice-agent line`
  show and choose who answers each number.
- `retainer calendar`, `retainer templates`, `retainer template apply`,
  `retainer schema-changes propose`, `retainer automation changes`,
  `retainer extension address` and `retainer extension settings`.
- Extension manifests can declare the versioned extension runtime contract
  with `runtimeContract`.
- Preparing an automation on a server without automation authoring throws
  `RetainerUnsupportedFeatureError`, which says what to upgrade.

### Changed

- The five public packages are released together, independently of the server,
  with an `npm-v<version>` tag.

## 5.0.0

See [the original 5.0.0 changelog](CHANGELOG.md#500) for the last coordinated
release before the split.
