# npm package changelog

The public Retainer npm packages share one version independent of the server.
For releases through 5.0.0, see [CHANGELOG.md](CHANGELOG.md).

## 7.0.0

Needs server 7.0.0 for pages and jobs. The hosted service has it. On an older
server, the new commands and methods answer with that server's error.

### Breaking changes

- **Pages are folders with live data.** A page has at most one record type and a
  list of its fields, in place of parameters and inputs.

  | 6.0.0 command | 7.0.0 command |
  | --- | --- |
  | `page get` | `page show`, or `page pull` for the source |
  | `page create`, `page update` | `page push [dir]` |
  | `page preview` | `page push`, or `page show --record <record>` |
  | `page link` | `page share [--record <record>]` |
  | `page get-link` | `page share`, which returns the same address again |
  | `page revoke-link` | `page stop-link` |
  | `page submissions` | `page answers` |
  | `page submission` | `page answer` |
  | `page delete-submission`, `page restore-submission` | `page answer --delete`, `--restore` |

- **SDK page methods.** `createPageLink` is now `sharePage`, `revokePageLink` is
  now `stopPageLink`, and `pageLink` is removed. `createPage`, `updatePage` and
  `previewPage` take the new page shape. The types `CreatePageLinkInput`,
  `PageLinkDetail` and `PageParameter` are removed.
- **No `stuck` jobs.** The state is removed from `jobState`. A live job that
  failed has an `error`. Filter with `jobs({ failing: true })` or
  `retainer jobs --failing`.
- **More values to handle.** `CustomerAction.channels` can be absent, a reply's
  status can be `no_answer`, and `createPeople` in an extension manifest can be
  `known_only`.
- Configuring an extension's destinations in the SDK no longer takes
  `createPeople`. It is a setting of the extension.

### Added

- **Page files.** `retainer page push` uploads the images, fonts, CSS and scripts
  beside `index.html`, and `page pull` brings them back. `pageFile` reads one in
  the SDK.
- `retainer page use-version` and `makePageVersionLive` go back to an earlier
  version. `retainer page push --publish` publishes at once.
- **Automations.** `automationOverview`, `automationConversations` and
  `retainer automation conversations` show an automation's emails, WhatsApp and
  calls in one list.
- **WhatsApp chats.** `whatsAppChats`, `whatsAppChat`, `whatsAppPage` and
  `setWhatsAppPage`, with `retainer whatsapp chats`, `chat` and `page`.
- `retainer records aggregate` lists an event type's sources with
  `{"groupBy":"channel"}`.
- **Extensions.** A number setting can declare a `range`. A synced event can name
  people by phone and wait for people who are added later, which
  `awaitedSourceItems` lists.

### Changed

- Logging in again on the same computer replaces its earlier connection.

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
