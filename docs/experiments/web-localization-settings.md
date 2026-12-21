# Web localization handoff — workspace and organization Settings

Third shell flow following the [localization spec](../specs/web-localization.md#6-hand-off-a-migrated-area), [shell entry](web-localization-shell-entry.md) and [Your account](web-localization-account.md). The preview switch stays off by default in the same build. Busy submission guards and clearing one-time invitation links and API keys when the dialog closes also apply to the English path.

## Group and routes

Shell owns `/app/w/<slug>/settings` and its Workspace, Memory, Connections,
Recording and Organization navigation labels, including the former `members`,
`agents` and `whatsapp` addresses. The same Settings frame is used by Schema
and Extensions. Their content belongs to their catalog owners. Workspace and
organization roles, API key access levels and setting values resolve to words
at render time. The New Workspace dialog is also reachable from the workspace
switcher on Organization Settings.

The same settings components serve key mode and staff access while keeping the
existing permissions and level-dependent visibility. The recording panel is
still the conversations group's component. The memory tab uses the existing
records group's facts panel, with localized profile-specific copy supplied by
shell. TimeZoneLine is shared with Jobs. Workspace and personal Connected Apps
continue to use one component.

## Reproduce with synthetic data

Use the built web app and normal per-test database fixture. For local manual
exploration, enable `retainer:preview:he` in session storage and reload. Change
language in Your account, then return to Settings. The choice in the key-mode
account menu changes the language while the Settings form stays mounted.

```sh
pnpm build
DATABASE_URL=postgres://retainer:retainer@localhost:55474/retainer pnpm test:web localization-settings.spec.ts localization-key-settings.spec.ts
```

The tests create a synthetic organization, two workspaces, a person named
**דנה Levi · Acme Q4**, an owner, a member with no assigned workspace, and a
workspace viewer. The fixture adds an app consent, a real Jobs time zone and a
real WhatsApp link flow with only Meta's outbound message transport faked. The
owner and viewer run against the same workspace and database, with independent
browser contexts. The owner uses the real account selector in English and
Hebrew. In key mode the same mounted sidebar form and unsaved draft survive the
real selector's change. A web unit test changes locale with the Create Key
dialog mounted and verifies its draft and failure message in both languages.

The tests capture English and Hebrew Settings at 1440 and 320 CSS pixels,
including the Workspace, Organization, Memory, Connections and key-mode sidebar
surfaces, invitation and API-key dialogs, an uncertain key creation, WhatsApp
connection, and workspace creation/deletion confirmations. PNGs are written to
`packages/server/test-results/localization-*` and included in the PR's evidence.
The test contexts use `en-GB` and Hebrew UI, checking names, dates, picker and
form text, touch actions and no document-level overflow. The original compact
static table squeezed names into a few characters at 320px despite passing the
page-overflow assertion. In preview the settings tables use a named container query to stack a row's
identity, labeled data and actions at narrow widths. Desktop tables retain the
logical leading edge. Dialogs retain the app's Radix behavior and restore focus
when their trigger disappears. Technical values and user content use direction
isolation.

## States and data

- Workspace member loading, access loss, member and organization role options,
  management through the organization, add/remove, invite, pending invitations
  and revoke. The server decides effective roles. An organization admin cannot
  edit the owner's role or rename the organization. A viewer has the member
  list without admin controls, and an unassigned member cannot open the workspace.
- Organization name, workspace name, workspace list and member counts, new
  workspace and typed delete confirmation, with unchanged names, slugs, role
  values and raw request IDs. The permission and write recovery paths use
  existing authorization and error codes; the API client now retains the
  server's structured error details so workspace and member quota errors can
  be distinguished.
- API-key loading, empty and populated states, access level and personal-memory
  checkbox, creation, one-time secret and technical connection instructions,
  revocation. The test deliberately loses the response after a real key is
  committed, confirms duplicate submission is blocked, reloads the list and
  revokes the committed key. Invitation creation likewise directs the user to
  verify pending invitations and revoke any created link before issuing another.
- Connected Apps lists and disconnect use the localized component from #472.
  The workspace-consent test checks its exact app and person accessible name
  and the DELETE consent ID. Unknown read and write guidance uses safe numeric
  HTTP status disclosure rather than raw exception detail in preview.
- WhatsApp unavailable, connect, validation and verification, selected workspace,
  replaced/disconnected, disabled member, loading/empty member links, switching,
  disconnect and admin enable/disable. Stable `invalid_phone`, `invalid_code`,
  `delivery_failed` and `rate_limited` codes preserve the corrective action.
  An uncertain connection write requires reading its status before another write.
  A transient status refresh failure leaves the verification form and its draft
  mounted, disables writes, and allows retrying the status read. The browser
  test injects a transient response after a code has been requested in both
  viewport sizes and verifies the same input and draft survive recovery.
- Time zone and sidebar settings retain their IANA zones, tool enums and object
  IDs. Time zone uses the existing workspace schedule rules. Regional dates use
  the earlier short-date helper, and WhatsApp's numeric date uses browser-region
  formatting. The test checks the `Asia/Jerusalem` and `calendar` write values.
  Legacy Automations keeps its existing behavior while preview is off.

## Remaining product copy and owner dependencies

All unfinished product copy blocks the overall preview release under §6.
These are explicit owner dependencies for this staged migration.

| Owner | Remaining product copy or API gap |
| --- | --- |
| Conversations | `routes/recordings/settings.tsx`, the embedded Recording settings panel, including its form values, control defaults, loading and failure states. The shell tab is localized; the owner migrates the panel. |
| Records | `routes/records/record-memory.tsx` FactsPanel defaults and fact-row/provenance UI. Settings supplies localized profile headings, empty/retract/confirm/done words; generic loading, failure, pagination and attribution remain records-owner work. |
| Records and workflows | Schema and Extensions content under their respective routes, and Jobs surface outside the shared shell-owned time-zone control. |
| Shared | Common picker, table, copy button and hint support opt-in localized labels and narrow touch layouts. The locale context and read-error helpers provide opt-in behavior to callers. Other callers, shell navigation, account/workspace switcher, breadcrumbs, shortcut dialog, Notice dismissal and shared defaults remain the shared owner's work. The added shared PO entries and existing duplicate-ID check are retained. |
| Shell | OAuth consent, CLI approvals, platform directory, Briefing, command palette and other shell navigation flows remain subsequent migrations. |
| Shell / account API | Account workspace/organization PATCH, `/account/organizations/:id/invitations`, `/account/workspaces/:id/keys` and workspace DELETE may return `invalid_request` without a reason specific to the field. Local form constraints and the action identify the correction. Generic 403/404 and unknown write outcomes ask the person to check access or the actual state before another write. Stable field/reason codes would allow more specific guidance. No error handling parses English. |

Browser-native form validation follows the browser's language; stored names,
labels, provider brands, API commands, URLs and zone identifiers keep their
original values and direction. Neither is a missing shell translation.

## Verification

The exact tested revision and final CI results are recorded in the PR. The final
local checks after review and simplification passed:

- Two consecutive extractions produced identical PO files. Catalog sync,
  missing, strict compilation, duplicate-ID and additive AST coverage checks
  passed, including 15 tooling tests.
- The web unit suite passed all 836 tests in 105 files, as did repo typecheck,
  lint and production build.
- All 62 targeted real-Postgres Playwright cases passed on Compose project
  `retainer-localization-settings` (port 55474). The three account-mode Settings
  cases then passed again with the additional Memory screenshots and assertions.
  The workspace quota case verifies that structured details reach the form and
  the draft survives a definite refusal. The key-mode tests use the real selector
  on the same mounted form. The earlier preview-off Automations alignment case
  passed in the final full targeted run after restoring legacy picker alignment.
- Local Claude review led to navigation submission locks, actionable known
  rejections, preview-only touch changes and clearing stale dialog errors.
  Claude `/simplify` consolidated name isolation, opt-in localized shared
  controls, repeated load errors and preview stale-read handling without changing
  translation IDs. Final tests ran after these changes and the responsive table
  and form-accessibility review.
