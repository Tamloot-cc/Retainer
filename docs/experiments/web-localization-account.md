# Web localization handoff — Your account

Second shell flow following the [localization spec](../specs/web-localization.md#6-hand-off-a-migrated-area) and [shell entry](web-localization-shell-entry.md).

## Group and route

Shell owns `/app/account`: identity, language, passkeys, personal Connected Apps,
active CLI windows, workspace and organization access, the platform staff link,
and sign-out everywhere. `accounts/connections.tsx` is also used by workspace
Settings. Its workspace query, permissions, disconnect endpoint and table remain
in use. Its copy is localized as part of the same component. The preview-off
screen keeps the legacy English layout and browser date formatting.

The shell and shared catalogs retain their existing entries. Shared UI changes
are the logical leading edge in the static table and the opt-in localized Close
label on the existing Radix dialog. The shared owner can reuse the Close
message when migrating that component's remaining callers.

## Reproduce

Use the built web app and the normal test database fixture:

```sh
pnpm build
pnpm test:web localization-your-account.spec.ts localization-account.spec.ts
```

The new cases sign in synthetic people, seed mixed-name organizations,
workspaces, OAuth consents, a recorder connection with schedule and LinkedIn
permissions, and a CLI login with an active elevation. The browser creates a
real passkey using Chromium's virtual authenticator. They use a real PostgreSQL
database and the real language selector, verifying that the account main element
stays mounted. The tests capture English and Hebrew at 1440 and 320 CSS pixels,
including the rename dialog, disconnect confirmation, lost disconnect response,
sign-out confirmation and stale-session recovery. At 320px the browser uses a
mobile touch context. All screenshots are synthetic.

For manual exploration use a test account, enable `retainer:preview:he` in
session storage before navigation, then switch through Language / שפה on the
same page. The Playwright captures appear under
`packages/server/test-results/localization-your-account-*`. The PR carries the
actual PNGs. Connected Apps use a wrapping list in personal preview so scope
and workspace information and Disconnect remain reachable at 320px. Workspace
settings retain their table, with logical sticky edges.

## States and data

- Empty and populated access, single and multiple organizations, viewer and
  owner/admin access. Names, emails, links, role enums and IDs are preserved.
- Passkey loading, empty and read failure, device wait, recent sign-in,
  registration, cancellation before a write, rename, validation, removal and
  uncertain rename outcome.
  Device and passkey names are kept as stored. Existing multi-key proof and
  request body formats are unchanged.
- OAuth and CLI connections, scope descriptions, recorder permissions,
  disconnect dialog, permission and uncertain-disconnect recovery. The server
  may continue to return the original `app.name` for CLI connections; a new
  `cliMachineName` field enables translating its product-owned prefix without
  parsing the name. Existing IDs, scopes and name strings are untouched.
- Active CLI windows use the browser's clock format. Created/connected dates
  use `useUiFormat` in preview. The browser test region is `en-GB` for both UI
  languages. The window-ending request retains the approval ID. Disconnecting
  a CLI login also removes its ended elevations from the mounted screen.
- Sign out everywhere is protected from repeated submissions and reports an
  uncertain revoke/sign-out result with a reload step. The test verifies both
  sessions cease to work after a successful action. Account language still
  belongs to the person and the preview gate still defaults off.
- An unknown write error prompts a read of the current state before another
  write. Known session, authorization, missing item, device verification and
  cancellation codes map to localized guidance. Canceling the device prompt
  before a write leaves the actions available. A diagnostic disclosure contains
  only the numeric HTTP status, when present. No raw server or authenticator
  exception text is exposed in preview. The existing English error detail
  remains outside preview.

## Remaining work and ownership

| Owner | Remaining product copy or API gap |
| --- | --- |
| Shell | Organization/workspace settings outside the shared Connected Apps component, member and invitation management, keys, WhatsApp, memory, time zone, simple sidebar, platform directory, OAuth consent, CLI approval, command palette, developer controls, root route-state strings and Briefing. OAuth consent still consumes the legacy English scope map and can reuse `localizedAppScope` during its migration. |
| Shell / account API | `POST /account/passkeys/change-options` and `/account/passkeys/:id/remove` can return `forbidden` for an expired or mismatched proof, no enrolled passkey, or verification failure. The stable status supports checking current access and starting again after a reload. Stable reasons such as `passkey_proof_expired`, `passkey_proof_mismatch` and `passkey_verification_failed` would allow tailored instructions. No recovery depends on English parsing. Better Auth and browser-native device prompts are owned by their platforms. |
| Shared | Unmigrated callers of Dialog and Notice still have English Close and Dismiss, account/navigation menus, mobile drawer, breadcrumbs and maintenance. The shared owner must migrate these defaults at release. |
| Records, views, workflows, conversations | Remaining groups and dependencies from the foundation and shell-entry handoffs. Legacy Automations retains its own language behavior while the preview gate is off. |

Remaining product English in the other flows is release-blocking under §6.
Provider brands, CLI names, customer/app names, stored passkey names and IDs
are expected to stay in their own language.

## Verification

- Two consecutive extractions after rebase and simplification left every PO file unchanged. Catalog sync, missing, strict compilation, duplicate-ID and additive AST coverage checks passed (15 tooling tests).
- Web unit tests passed (831 tests in 104 files), as did repo typecheck, lint and the production build.
- All 52 targeted browser tests passed using isolated PostgreSQL on port 55473. Five cases cover Your account, including the staff link, and the remaining cases cover account, CLI, OAuth, recording, workspace permission, shell entry, onboarding and legacy Automations regressions.
- Local Claude review found a canceled-device recovery issue, focus gaps, ambiguous CLI window names and missing connection API assertions. All were addressed. Claude `/simplify` then consolidated error rendering, focus and short-date formatting; the checks above ran after those changes.
