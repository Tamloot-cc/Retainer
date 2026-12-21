# Web localization handoff — workspace navigation

Group: shared workspace shell, with shell-owned staff directory and developer
facts. This continues the [command and briefing handoff](web-localization-command-briefing.md)
and follows the [localization spec](../specs/web-localization.md#6-hand-off-a-migrated-area).
The temporary preview switch is still off by default.

## Group and routes

The workspace shell appears on the authenticated workspace and key-mode routes.
The desktop sidebar, collapsed rail, mobile drawer, workspace switcher,
account menu, View and Theme controls, global shortcuts, Home navigation,
shared Page header and view badge, default Close/Dismiss and Sections names,
maintenance banner, and staff directory are covered here. Developer facts
translate their presentation and copy feedback while retaining actual API
names, object class, record ID and write paths. Stored object, app, workspace
and person labels remain verbatim.

## Reproduce and verify

Use the normal built app with the isolated Postgres fixture:

```sh
pnpm build
DATABASE_URL=postgres://retainer:retainer@localhost:55476/retainer pnpm test:web localization-navigation.spec.ts localization-staff-directory.spec.ts
```

The navigation tests enable the preview before opening a synthetic workspace.
The account menu's real language selector changes the mounted shell between
English and Hebrew. The populated fixture includes **דנה Levi · Acme Q4**.
Use the Standard, Simple and Agent View levels, open the account menu and
global shortcut reference, verify their accessible names, close them with
the keyboard, and use the header's exit from Agent view. The tests check the
existing stored preference value and pass through the actual Automations
route in both Simple and Standard. The staff directory test signs in a real
test account with an explicitly granted staff role, searches a mixed-name
workspace, checks its unchanged path, tests empty and failed reads and retries
the actual directory endpoint. The existing account test checks workspace
switching and a second account/device.

The tests capture desktop at 1440 CSS pixels and mobile at 320 CSS pixels, in
both directions, with the drawer, account menu, shortcut reference and staff
directory. The PR includes the current PNGs. All captures use synthetic data.
The viewport checks guard document overflow. The rail unit test changes locale
with an object popover open, verifying it stays mounted with the same stored
object link. The review count tests cover one, two and three, with browser-region
number formatting. Developer facts test the original ID sent to the clipboard.
The maintenance test exercises a real 503 response and localized recovery
announcement. Existing preview-off regression tests cover the Simple English
Automations label and Advanced legacy browser detection.

## Ownership of remaining product copy

The shell nav uses the interface locale during preview. Until the workflows
migration, the Automations route itself still uses its independent browser
language and forced English Simple logic. Its heading and the navigation
label can differ in preview. Preview-off behavior is preserved. The workflows
owner will complete the transition under §2, including removing legacy
detection at release.

| Owner | Remaining product copy or dependency |
| --- | --- |
| Records | Record detail and editing, schema, provenance, review and Simple Home contents; page-supplied titles, breadcrumbs and route-specific shortcut descriptions on those screens. |
| Views | Saved views, tables, boards, calendars and dashboards, including titles, breadcrumb labels, contextual shortcut entries and view/filter formatting. |
| Workflows | Automations, Jobs, Extensions and Builds, including their route-supplied navigation and shortcuts, access requests, the provider callback, and the legacy language transition. |
| Conversations | Activity/Home feed, chat, events, recordings outside the already migrated list/panel, and voice agents/public calls, including their headings, dates, shortcut entries and failure states. |
| Shared | Other defaults in shared tooltips, fields, lists, pickers, dialogs, status/actor displays, validation and UI components. Localize route-provided values at their owning source while reusing shared components. |
| Shell / CLI API | Structured history event types and arguments remain the API gap documented in the [authorization handoff](web-localization-authorization.md). |
| Shell / release | Full walkthrough, terminology/RTL checks, complete lint coverage, dependency integration, and removal of the preview switch after every group is complete. |

The English visible in unconverted route content, including route-specific
entries inside the shortcut reference and caller-provided titles, is still
release-blocking. The global shell labels and shared navigation controls in
this PR resolve on render. The remaining routes retain their existing copy
until their owners migrate them.

## Local checks

The initial real-Postgres regression run passed all 21 pre-existing cases,
including both reading directions of the earlier account, Settings, command,
entry and recording migrations, the preview-off staff workflow, and the
legacy Automations behavior. The new navigation tests initially selected the
menu by its label alone; Radix exposes the trigger's full isolated account
name. The corrected tests use that accessible name. The initial staff
directory tests passed at both sizes. Local Claude review identified the review
count grammar, the temporary Automations title discrepancy, and missing
translated state coverage. The count now uses an ICU plural and browser-region
formatted number. The temporary transition is explicitly owned above. The
final checks and current-head CI are recorded in the PR.

After Claude simplification, the staff directory uses the existing localized
query-error component, count formatting runs only in preview, and the View
and Theme maps use the same descriptor type as other groups. The final build,
repository typecheck and lint passed, as did two unchanged catalog extractions,
all 15 i18n tooling tests, all 846 web unit tests in 106 files, and all 29
focused browser tests on the isolated Postgres project. The final captures
include the View badge at both widths and the staff directory's mixed-name
search results in both languages.
