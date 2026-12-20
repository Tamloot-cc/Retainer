# English and Hebrew in the Retainer web app

**Proposed · 20 December 2026.** Use Lingui for all product-owned copy in
`packages/web`. Each person chooses their interface language once, across
workspaces. English is the source language. Hebrew reads right to left.

**Implementing a screen?** Find your files in [§2](#2-divide-the-work-by-source-file),
follow the [recipe](#3-recipe-for-every-screen), use the [glossary](#4-hebrew-writing-guide)
and submit the [evidence](#6-hand-off-a-migrated-area). The foundation PR (§1) must land first. Its
production example is the Recordings list in
[panel.tsx](../../packages/web/src/routes/recordings/panel.tsx) and its
[status and error helpers](../../packages/web/src/routes/recordings/parts.ts).
The commands and helpers below are contracts for that PR. They do not all
exist on main yet.

Two people can open the same workspace and see **Recordings** and **הקלטות**.
Both see the same recording title, transcript, object labels and saved views.
Switching languages changes presentation only. Leave schema translation,
template labels, stored values, prompts, agent output, email, CLI, MCP and
desktop UI out of this project. Keep existing authorization and behavior.

## 1. Build the foundation once

One owner ships the following together, then records the §3 workflow and a
link here in the repo's agent instructions. Start from the Lingui spike's
production changes. Leave out the demo entry point, mock API, browser storage
for signed-in accounts and fixture-only Vite configuration.

### Preference and startup

- Add **Language / שפה** to [Your account](../../packages/web/src/accounts/your-account.tsx)
  at `/app/account`. Show **English** and **עברית** in their own languages.
  Default to Hebrew when the browser's primary language has base tag `he`,
  otherwise English. An explicit choice always wins, including English on a
  Hebrew browser. Keep an unset preference unset until the person chooses.
- In accounts mode add nullable `users.uiLanguage` (`en` or `he`). Read
  [ARCHITECTURE.md](../../ARCHITECTURE.md) before changing the model. Generate
  the migration with `pnpm db:generate --name user_ui_language`. Extend
  `GET /account` with `user.uiLanguage`. Add session-only
  `PATCH /account/preferences` accepting only `{ "uiLanguage": "he" }` or
  its English equivalent and returning the saved preference. Derive the user
  from the session. Use existing account CSRF protections. Update
  [account routes](accounts-and-access.md) and the web account client.
  No workspace role is needed. Never update the person a staff member is viewing.
- Apply the saved choice only after a successful write. On failure keep the
  previous language and show a translated retryable error. Activate in place
  through the root provider so recordings, drafts and navigation survive.
  Keep the router, query client and recorder mounted. Never key the app by locale.
  A second device picks up the choice on its next account load. No live sync.
- Signed-out and public call pages use the browser default. Key mode has no
  account. Offer the same selector in the key-mode UI and store only the locale
  in browser storage for that mode. Fall back safely if storage is unavailable.
  Clear account-derived locale on sign-out. Never use the workspace time zone,
  recording language or previous user's preference to choose the UI language.
- During migration gate **both** Hebrew activation and the selector behind
  `VITE_HEBREW_UI=1` for dev and test builds. Keep existing production behavior
  until release, including the existing Automations language choice until its
  replacement is ready (§2). Remove the gate in the release PR.

### Runtime, tooling and proof

1. Use the spike's matched Lingui 6.13.0 core, React, CLI and Vite plugin.
   Enable `lingui({ macroTransform: true })` in Vite and Vitest. Keep the
   production missing-message check. Declare PO imports. Load both languages
   up front via `setupI18n` and one `I18nProvider` around the whole root in
   [main.tsx](../../packages/web/src/main.tsx), including maintenance, errors
   and public routes. Resolve the account preference from existing boot data
   before showing signed-in content. No extra preference fetch.
2. Update `<html lang="he" dir="rtl">` or `lang="en" dir="ltr"` and the Radix
   direction provider together. Cover portals. Export `useUiFormat()` and
   `isolate(text)` from `src/locales/format.ts`. Provide date, time, number,
   money and relative-time helpers backed by Intl with the active locale
   (`en-US`, `he-IL`). Allow an explicit time zone and currency. Preserve
   date-only semantics, scheduling rules and business week boundaries.
3. Configure `packages/web/lingui.config.ts` once for the disjoint source
   groups in §2. Commit English and Hebrew PO files at
   `src/locales/<group>/{en,he}/messages.po`. Include production TS and TSX,
   excluding tests, fixtures and generated files. Merge compiled messages
   per language on startup. The same generated ID in two catalogs must have
   the same translation. Fail CI on conflicts. Use context for different meanings.
   Avoid source line number churn. Keep generated JS out of git.
4. Provide these package scripts, runnable from the repo root as shown in §3.

   | Script | Required behavior |
   | --- | --- |
   | `i18n:extract` | Run `lingui extract --clean` for all groups. Two runs without source edits leave identical catalogs. |
   | `i18n:check` | Run `lingui check sync --clean`, `lingui check missing --locale he --mode catalog`, then `lingui compile --strict` and the duplicate-ID check. No fallback may hide a missing translation. |
   | `i18n:lint` | Check migrated files for unmarked visible literals, including JSX text, title, placeholder, alt and ARIA labels. Include a failing test for each category. |

   Use the repo's existing lint/build workflow to run these checks in CI.
   For incremental linting, start with the migrated Recordings list and turn
   on each group as it lands. Allow narrow, explained exceptions for technical
   literals. Review helper returns, toasts and dynamic copy manually too.
   A green catalog check says nothing about an unmarked string.
5. Supply a shared test renderer with a fresh Lingui instance per test and
   an English default. Provide a Playwright helper for choosing the language
   through the real UI. Run a Hebrew-enabled built app in the web test job.
   Test two users in one workspace, one user across two workspaces, explicit
   English overriding a Hebrew browser, sign-out, failed save, key mode and
   storage denial. Test authorization and persistence against real Postgres.
6. Migrate the actual Recordings list, its actions, counts, states and errors.
   Verify the list in both directions, including an open or busy recording.
   Prove that deliberate missing Hebrew, stale extraction and unmarked ARIA
   labels each fail the intended check. Test the multi-catalog setup with at
   least two groups before handing it off. The spike used a single catalog.

## 2. Divide the work by source file

Paths are relative to `packages/web/src`. Each row owns its PO pair, tests
and the copy defined in its files. A shared component translates its own
defaults. The caller translates any labels it passes in. Never copy a shared
component into a route to avoid a dependency.

| Group | Owned files and directories |
| --- | --- |
| `shell` | `main.tsx`, `accounts/`, `auth/`, `routes/` files directly under that directory, `routes/briefing/` |
| `records` | `fields/`, `provenance/`, `routes/{records,schema,review}/` |
| `views` | `routes/{views,calendars,dashboards}/` |
| `workflows` | `routes/{automations,jobs,extensions,builds}/` |
| `conversations` | `routes/{agent,events,recordings,voice-agents}/` |
| `shared` | `ui/`, `api/`, shared styles and remaining product copy outside the groups above |

Foundation owns runtime, configuration and CI. After it merges, each group
starts a fresh worktree from the merged base. Coordinate shared component
changes with the shared owner. Report missing API data with the exact endpoint,
example and needed code. Keep cross-group changes in one owner's PR. Rebase
and rerun extraction before merge. Never discard another group's translations.

When a group is too large for one PR, migrate one complete flow at a time
under the same owner. Keep each PR usable in English. Include new UI added
during the migration in the owning group's audit.

**Automations requires a transition.** Reuse the reviewed Hebrew in
`routes/automations/copy.ts` and Jobs helpers. Remove the independent browser
detection and forced English in simple mode when the global preference takes
over. If that would regress existing Hebrew while the gate is off, land that
switch in the release PR. Test simple and advanced navigation in both languages.

## 3. Recipe for every screen

Start the web app with `VITE_HEBREW_UI=1 pnpm dev:web` alongside the usual
`pnpm dev` server. For Playwright build with `VITE_HEBREW_UI=1 pnpm build`
before running the tests. Use the selector to exercise both languages.

### A. Inventory the surface

Open it with realistic synthetic data. List every state the user can reach,
including loading, empty, permission denied, validation, failure, menus,
dialogs, destructive confirmations and success feedback. Check the browser
title, icon names, tooltips, shortcuts, image alternatives and screen-reader
announcements. Trace text coming from helpers and the API.

Classify each string before editing it.

| Example | Treatment |
| --- | --- |
| Heading, action, empty state, tooltip, validation | Mark the whole message with Lingui. |
| API status `failed`, permission enum, error code | Keep the value and map it to a message at display time. |
| Object or field label, option, customer name, transcript, agent answer | Render verbatim with direction isolation. |
| Route, field key, query key, analytics event, prompt, machine value | Leave unchanged. Never use translated copy as an identifier. |

### B. Mark English where it is used

Use generated IDs. Keep the English readable. No hand-maintained string keys,
language branches or parallel copy dictionaries.

```tsx
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { isolate } from '../../locales/format.js';

function RecordingActions({ title, count, retry }: {
  title: string;
  count: number;
  retry: () => void;
}) {
  const { t } = useLingui();
  const name = isolate(title);
  return (
    <>
      <Plural value={count} _0="No recordings" one="# recording"
        two="# recordings" other="# recordings" />
      <button aria-label={t`Retry: ${name}`} onClick={retry}>
        <Trans>Retry</Trans>
      </button>
    </>
  );
}
```

- Use `<Trans>` for JSX, including links and emphasis inside a sentence.
  Use `t` from the macro hook for strings such as placeholders, titles and
  toasts. Keep existing UI components and interaction semantics.
- Translate whole sentences. Never concatenate a translated verb, a dynamic
  noun and a plural suffix. For unknown noun gender, rephrase around the
  label, for example **Delete “Acme”?** → **למחוק את ״Acme״?**
- For maps and pure TS helpers, define descriptors at module scope and resolve
  during render. Never cache translated strings in module constants, query
  data or state. Include locale in memo dependencies where formatting is cached.

```tsx
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';

const labels = { pending: msg`Waiting`, failed: msg`Failed` };

function Status({ state }: { state: keyof typeof labels }) {
  const { i18n } = useLingui();
  return <span>{i18n._(labels[state])}</span>;
}
```

Use a translator comment for unclear placeholders. Use explicit context when
the same English has different meanings, e.g. **Record** as a noun versus a
verb. For API errors map stable codes to useful localized recovery actions.
For unknown failures give a localized summary and preserve safe diagnostic
details behind disclosure. Never parse English error text to decide behavior.
See [Automations structured data](automation-structured-data.md). Missing
structured data that prevents a useful message is a tracked release blocker.

### C. Translate and check the catalog

From the repo root run:

```sh
pnpm --filter @retainer/web i18n:extract
# Edit the Hebrew msgstr entries in your group's PO file.
pnpm --filter @retainer/web i18n:check
pnpm --filter @retainer/web i18n:lint
```

Review the diff for unexpectedly removed translations, technical strings and
unrelated catalogs. Preserve placeholders, tags and ICU syntax. For example,
the Hebrew count above reads **אין הקלטות**, **הקלטה אחת**, **שתי הקלטות**,
**3 הקלטות**. Test 0, 1, 2 and 3. Treat a changed English sentence as a new
translation to review. Never fill missing entries with English to pass CI.

### D. Format and mirror

- Use the shared format helpers with the UI locale. Keep existing currency,
  precision and time zone. Localize visible calendar headings and weekday
  names. Never translate serialized values or change the instant being saved.
- Use logical Tailwind utilities (`ms`, `me`, `ps`, `pe`, `start`, `end`,
  `text-start`). Let inherited direction lay out normal rows. Avoid a second
  reversal with `flex-row-reverse`. Mirror back/forward arrows and sheet entry
  edges. Keep play, phone, brand and other non-directional icons unchanged.
- Use `<bdi dir="auto">` for mixed names in sentences, `dir="auto"` for free
  text and explicit LTR isolation for phone numbers, email, URLs, IDs and code.
  For plain strings such as ARIA labels, `isolate` wraps each dynamic value in
  Unicode FSI/PDI. Never persist those display controls.
- Mirror tables, board columns and calendar day columns in reading order.
  Keep chronological axes, audio timelines and graph coordinates stable.
  Verify sticky edges, drag targets, horizontal scrolling, sheet gestures,
  keyboard navigation, focus order and portaled menus on the actual surface.
  Avoid global CSS that flips every SVG or changes the order of stored data.

## 4. Hebrew writing guide

Write concise, natural Israeli Hebrew. Prefer neutral actions such as **שמירה**
and **ניסיון נוסף**, and questions such as **למחוק את ההקלטה?**. Avoid
gendered instructions, slash forms and word-for-word English. Keep Retainer,
provider names and keyboard shortcuts recognizable. Use the same term in
navigation, headings, dialogs and accessible names.

| Product term | Hebrew | Meaning |
| --- | --- | --- |
| Workspace | סביבת עבודה | The shared CRM space |
| Account | חשבון | The signed-in person's account |
| Record / records | רשומה / רשומות | CRM entries |
| Object / field | אובייקט / שדה | Schema concepts, never the stored labels |
| View | תצוגה | Saved or current presentation |
| Source | מקור | Where information came from |
| Assertion | טענה | A claim about a field, distinct from a verified fact |
| Review | בדיקה | Work awaiting a person's attention |
| Agent | סוכן | AI agent |
| Job / run | משימה / הרצה | Definition versus one execution |
| Automation | אוטומציה | A configured automated process |
| Recording / transcript | הקלטה / תמלול | Audio versus text |
| Save / cancel / delete | שמירה / ביטול / מחיקה | Actions |

This is the starting glossary. Check the actual screen for meaning. When a
new shared term is needed, agree on it with the foundation owner and update
this table once. A customer-defined object called “Job” stays “Job”.

## 5. What the trial established

The local Recordings spike on `78b60745` exercised 40 marked messages, Hebrew
and English, mixed titles, plural counts, actions, errors and keyboard access
in Chromium on desktop and at 375 and 320 CSS pixels. The web unit suite passed
807 tests. Two Vite builds had identical output. Missing Hebrew and stale
catalog probes failed as intended. Unmarked JSX and ARIA text escaped extraction.

The trial used synthetic data and a local preference. It did not validate
account persistence, multiple catalogs, the rest of the UI or live recording
continuity. These need their own checks. Do not ship the trial harness.

## 6. Hand off a migrated area

Every migration PR includes the following short report. An independent reviewer
should be able to reproduce the result without reading the implementation.

```text
Group and routes:
How to reach the populated screen with synthetic data:
States checked, including errors and permission differences:
English and Hebrew screenshots, desktop and phone:
Checks run and results:
Remaining English, reason, owner and blocking status:
```

- Add tests for translated states and accessible names. Keep existing English
  assertions meaningful. Check locale changes with the same screen mounted.
  Run §3C, the web typecheck, affected unit tests, lint and the built app.
- Add or extend representative Playwright coverage under
  `packages/server/e2e`. Use real Postgres and the normal per-test database
  setup. Run the relevant files with `pnpm test:web` and a file filter. Show
  the same populated screen in both languages on desktop and a narrow phone.
  Check at 320px for clipping and unintended page overflow. Include an open
  menu or dialog and a mixed value such as **דנה Levi · Acme Q4**.
- Verify actions still send identical IDs and values. Confirm translated
  accessible names, keyboard and touch use, focus return and error recovery.
  Explicitly identify any remaining English product text. A user's English
  record title is expected. An English retry button is unfinished work.

### Release

After the groups integrate, an independent reviewer walks all routes in both
languages, including simple and advanced navigation, sign-in, account and key
mode, public calls and failure screens. Review the Hebrew in context and
resolve terminology drift. Check every production TS/TSX file belongs to a
catalog group and the lint checks cover all groups. Verify a fresh extraction
leaves the tree clean. Run the full web unit and Playwright suites and the
normal build with the release configuration.

Remove the temporary gate and legacy language detection together. Confirm
first visit, account switch, workspace switch and a second login all resolve
the expected language. Release only when no unexplained English product copy
or blocking RTL issue remains. Keep the same recipe and checks for future UI.
