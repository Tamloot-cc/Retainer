# Web localization foundation handoff

The [web localization spec](../specs/web-localization.md) defines the
foundation and the six subsequent migration groups. The foundation
implements the runtime and account preference, the preview gate, the
catalogs and checks, the Recordings panel and list, and the error and
formatting helpers. The gate stays off by default in the normal build.

## Try the migrated surfaces

With a local server and web app running, open the application, run
`sessionStorage.setItem('retainer:preview:he', '1')` in the browser console
and reload. Choose English or עברית in **Your account** in accounts mode,
or in the account menu in key mode. Open **Record** in the workspace
sidebar with Recording enabled. Use a synthetic recording titled
**דנה Levi · Acme Q4**.

The normal built-app Playwright tests create this recording via the API and
use a fake microphone for a real capture. They cover a populated list,
an active capture while switching language, translated accessible names
with isolates, a transient read error and retry, discard with the same
recording ID, and focus return after closing the panel on a 320 CSS-pixel
touch viewport. The unit tests cover failed recordings and the Hebrew
plural forms for 0, 1, 2 and 3. The account tests use independent browser
contexts and real Postgres for preference persistence across users,
workspaces and devices, explicit English on a Hebrew browser, failed
saves, sign-out and the public call page. The default path and denied
storage run against the same build.

Run from the repo root with the normal test database configured.

```sh
pnpm build
pnpm --filter @retainer/web i18n:extract
pnpm --filter @retainer/web i18n:check
pnpm --filter @retainer/web i18n:lint
pnpm --filter @retainer/web test
pnpm --filter @retainer/server test test/api/account-routes.test.ts test/api/sign-in.test.ts
pnpm test:web localization-account.spec.ts localization-recordings.spec.ts recordings.spec.ts
```

The browser tests save the four English/Hebrew desktop and phone PNGs in
`packages/server/test-results/localization-recordings-*/` and attach them
to the test output. The local handoff copies are in
`/tmp/retainer-localization-evidence/`. Reviewed the mixed title, Hebrew
font weight, baselines, button wrapping and both reading directions.
The phone test exposed a duplicate popover instance and an inaccessible
portal outside the navigation drawer. The panel now opens inside the
drawer and positions vertically on narrow screens, with a scrollable
body, touch targets and focus return.

## Checks

- Extraction twice produced identical PO hashes for all 12 catalogs.
- Deliberately removing Hebrew failed `lingui check missing`; adding a
  marked message without extraction failed `lingui check sync`; adding
  `aria-label="Unmarked probe"` to the covered list failed the AST lint.
  A conflicting Hebrew translation of Language in shell and shared
  failed the actual Vite build and named the locale, generated ID, source,
  both paths and translations. All probes were reverted.
- Catalog sync, missing, strict compilation, duplicate check and the 15
  tooling tests pass. Lint coverage now includes the Recordings list and
  panel and both preference controls. The release-wide lint can run
  `pnpm --filter @retainer/web exec node scripts/i18n-lint.mjs --all`.
- Web unit suite (822 tests), real account API tests (47 tests), recording API tests (17 tests), built app
  and affected Playwright tests (9 tests) passed. The migration was generated with Drizzle, and tests
  verified the database constraint, session boundary, CSRF protection
  and Better Auth generic-update protection. The design-system package also
  built locally and all 95 exports loaded through its plain esbuild pipeline.

## Initial compressed JavaScript

Compare the same Vite production build from base `78b60745` (the spec-only
commit above it changes no shipped code) with the foundation. Build using
`pnpm --filter @retainer/web exec vite build --manifest --outDir <directory>`.
For each screen, sum the output entry, the first screen dynamic chunk and
their transitive static imports once, using the server's precompressed
`.br` and `.gz` files (raw size for files below its compression threshold).
These are initial route JS bytes, excluding CSS, runtime API responses and
interaction-triggered chunks.

| Initial screen | Base Brotli | Foundation Brotli | Base gzip | Foundation gzip |
| --- | ---: | ---: | ---: | ---: |
| Signed-in Activity | 341,399 | 349,949 | 407,805 | 418,504 |
| Simple Home | 402,143 | 410,728 | 475,194 | 485,874 |
| Public call | 325,365 | 334,024 | 390,110 | 400,896 |

The current overhead is about 8 KB Brotli per initial route. Remeasure
with the complete catalogs before release and split by language if the
growth warrants it.

## Visible API and validation error inventory

The group in the first column owns the display and any API gap identified
while migrating that flow. Translate known status/code/path combinations,
use a localized actionable summary for unknown failures, and retain
recoverable editor state. Do not infer behavior from a message string.

| Group | Surface and current guidance | Gap to resolve during migration |
| --- | --- | --- |
| shell | `accounts/whatsapp.tsx` renders mutation errors directly. `POST /v1/agent/whatsapp/code` and `/verify` already return `invalid_phone`, `invalid_code`, `rate_limited` and permission status. Account onboarding, CLI approvals, sign-in and simple sidebar settings also expose raw messages. | Map the existing WhatsApp codes to input correction and wait instructions. Audit account endpoints for field paths and use the session action or a localized summary for unknown failures. |
| records | `routes/records/create-record.tsx` already distinguishes `unique_conflict` and `idempotency_key_reused`. `record-actions.tsx` reports direct delete errors and per-record bulk failures from `DELETE /v1/records/:id`. Schema and review forms expose field or proposal errors. | Preserve conflict holder IDs and the uncertain-create recovery instruction. For field validation, use stable field paths and validation reasons. If only a message identifies which value to change, request a structured reason. |
| views | `routes/views/objects.tsx` renders raw errors from `PATCH /v1/views/:id` and draft checks. `view_changed`, `view_group_changed` and `invalid_view` cover stale and invalid definitions. Some invalid-view errors have a path, e.g. `hiddenGroups`; others have only a message, e.g. duplicate columns or missing grouping. Dashboard save/delete errors in `dashboards/pages.tsx` are also raw. | Map stale codes to the current view/review action. Add a path/reason for invalid-view cases where a person cannot identify the correction. Dashboard query tools parse `dashboardRecordsSchema` and `dashboardAggregateSchema` in `dashboards/tools.ts`; duplicate aggregate aliases throw a custom Zod issue and OpenUI messages flow to the details disclosure in `dashboard-view.tsx`. Keep diagnostics in disclosure and translate actionable data states. |
| workflows | `routes/jobs/start-card.tsx`, `record-start.tsx`, `plan-controls.tsx` show direct prepare/start failures. `POST /v1/job-plans/:id/jobs/prepare` and `/jobs` use `jobStartAt` from `shared/src/job-start-time.ts`. Precision and time-zone/offset refinements can both fail at `startAt.at` under `invalid_request`. Extensions already distinguish codes such as `calendar_scope_missing`, `source_account_changed` and `revision_conflict`. | The shared Zod HTTP adapter emits path and English message only. A stable precision/offset reason is needed if the UI cannot derive the correction from its input. Include source and provider codes in the existing Automations structured-data transition. For Jobs use the start receipt before offering another start after an uncertain write. |
| conversations | The Recordings list maps status and error enums and known write codes (e.g. `recording_not_open`, `recording_logged`, `audio_erased`). `routes/events/event-details.tsx` uses `POST /v1/events/:id/correction` with `sourceEventCorrectionSchema` in `shared/src/sources.ts`; its raw validation error may contain title/summary paths or the object-level “Supply a title or summary correction”. The UI avoids an empty patch. Other recording notes/settings, events, voice and agent routes still contain raw messages. | Map field length and empty-patch cases with path and local input state. `sourceScanSchema` scan bounds are integration-only (the API consumer is `POST /v1/extensions/:id/source-sync`, not a visible web form); surface any sync failure with a localized status and safe next step. |
| shared | `api/read-errors.ts` has status 401/403/404/410 and `record_deleted`, plus raw fallback. The migrated Recordings caller uses the localized equivalent and an actionable retry for recoverable reads. Shared `QueryError` and direct notices throughout other groups still use legacy copy. | Migrate shared defaults and callers in coordination with group owners. Validation issues from `http/request.ts` currently carry only path and English message; add a stable reason where a recovery instruction cannot be produced from those fields and the local input. |

The shared validation examples above are assigned to the group that
presents the error. Review each actual route with synthetic data before
release. An unexplained English-only recovery instruction or ambiguous
write outcome blocks release.

## Remaining migration

The foundation ships with the preview gate. The rest of shell, records,
views, workflows, conversations (including recordings settings and event
details), and shared UI require their assigned group migrations and tests.
Public-call and sign-in product copy, account-frame labels, and most
navigation copy still await their owners. The legacy Automations language
behavior stays available while the gate is off. Stored object names and
recording titles remain in their stored languages. Release follows §6
after the group work lands and independent review passes.
